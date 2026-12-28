#!/usr/bin/env python3
"""Deploy Orbit Lens public paid endpoint Worker via custom.cloudflare.

PUTs FACILITATOR_SECRET into the
Cloudflare secret store (value read from .keys/testnet.json at runtime,
never printed), deploys worker/dist/index.js with nodejs_compat, enables
the workers.dev subdomain and prints the public URL.
"""
import json
import os
import sys
import urllib.error
import urllib.request
import re
import uuid
from pathlib import Path

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

API = "https://api.cloudflare.com/client/v4"
CONNECTION = "custom.cloudflare"
HOSTS = ["api.cloudflare.com"]
SCRIPT = "orbit-lens-paid"
ROOT = Path(__file__).resolve().parent.parent
# Rotation-ready: pin the facilitator via env after rotating keys
# apart; default is the current live facilitator. Deploy refuses a
# facilitator that equals any other declared role, and refuses an
# unproven declaration when ORBIT_REQUIRE_KEY_SEPARATION=1.
EXPECTED_FACILITATOR = os.environ.get("ORBIT_FACILITATOR_PUBKEY", "").strip() or "GBGEGVP3YMCJJZLYG4AT6VZPJWC52TWULR637HMS7SQP3DZQ6IDU7446"
if not re.fullmatch(r"G[A-Z2-7]{55}", EXPECTED_FACILITATOR):
    raise SystemExit("ORBIT_FACILITATOR_PUBKEY shape invalid, refusing deploy")
_ROLE_ENV = {"contractAdmin": "ORBIT_CONTRACT_ADMIN_PUBKEY", "merchant": "ORBIT_MERCHANT_PUBKEY",
             "agent": "ORBIT_AGENT_PUBKEY", "deployer": "ORBIT_DEPLOYER_PUBKEY"}
_declared = {r: os.environ.get(n, "").strip() for r, n in _ROLE_ENV.items()}
for _role, _val in _declared.items():
    if _val and not re.fullmatch(r"[GC][A-Z2-7]{55}", _val):
        raise SystemExit(f"{_ROLE_ENV[_role]} shape invalid, refusing deploy")
    if _val and _val == EXPECTED_FACILITATOR:
        raise SystemExit(f"facilitator key equals {_role} key, refusing deploy (rotate keys apart first)")
_vals = [v for v in _declared.values() if v]
if len(_vals) != len(set(_vals)):
    raise SystemExit("declared role keys are not pairwise distinct, refusing deploy")
if os.environ.get("ORBIT_REQUIRE_KEY_SEPARATION") == "1" and not (_declared["contractAdmin"] and _declared["merchant"]):
    raise SystemExit("ORBIT_REQUIRE_KEY_SEPARATION=1 but contractAdmin/merchant undeclared, refusing deploy")
ACCT_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _b32decode(text):
    alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
    bits = 0
    value = 0
    out = bytearray()
    for ch in text:
        idx = alphabet.find(ch)
        if idx < 0:
            raise ValueError("invalid base32")
        value = (value << 5) | idx
        bits += 5
        if bits >= 8:
            out.append((value >> (bits - 8)) & 0xFF)
            bits -= 8
    return bytes(out)


def _b32encode(data):
    alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
    bits = 0
    value = 0
    out = []
    for b in data:
        value = (value << 8) | b
        bits += 8
        while bits >= 5:
            out.append(alphabet[(value >> (bits - 5)) & 31])
            bits -= 5
    if bits:
        out.append(alphabet[(value << (5 - bits)) & 31])
    return "".join(out)


def _crc16(data):
    crc = 0
    for b in data:
        crc ^= b << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) if (crc & 0x8000) else (crc << 1)
            crc &= 0xFFFF
    return crc


def derive_public_key(secret):
    """Derive G address from S secret; raise on any mismatch shape."""
    if not isinstance(secret, str) or not re.fullmatch(r"S[A-Z2-7]{55}", secret):
        raise ValueError("facilitator secret shape invalid")
    raw = _b32decode(secret)
    if len(raw) != 35 or raw[0] != 144:
        raise ValueError("facilitator secret version invalid")
    crc = _crc16(raw[:33])
    if raw[33] != (crc & 0xFF) or raw[34] != ((crc >> 8) & 0xFF):
        raise ValueError("facilitator secret checksum invalid")
    seed = raw[1:33]
    # Ed25519 public key via cryptography if available, else hashlib-only
    # fallback is impossible: fail closed rather than skip derivation.
    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
        from cryptography.hazmat.primitives import serialization
    except Exception as exc:
        raise SystemExit("cryptography package required to derive facilitator key; refusing deploy") from exc
    pub = Ed25519PrivateKey.from_private_bytes(seed).public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    body = bytes([48]) + pub
    crc = _crc16(body)
    return _b32encode(body + bytes([crc & 0xFF, (crc >> 8) & 0xFF]))


def load_facilitator_secret():
    keys_path = ROOT / ".keys/testnet.json"
    if keys_path.stat().st_size > 65536:
        raise SystemExit("keys file too large, refusing deploy")
    keys = json.loads(keys_path.read_text())
    fac = keys.get("facilitator") if isinstance(keys, dict) else None
    if not isinstance(fac, dict):
        raise SystemExit("facilitator key missing, refusing deploy")
    if fac.get("publicKey") != EXPECTED_FACILITATOR:
        raise SystemExit("facilitator public key mismatch, refusing deploy")
    secret = fac.get("secret")
    if derive_public_key(secret) != EXPECTED_FACILITATOR:
        raise SystemExit("facilitator secret does not derive expected public key, refusing deploy")
    return secret


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused")


def call(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(API + path, data=data, method=method)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    add_surrogate_to_request(req, CONNECTION, allowed_hosts=HOSTS)
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=60) as resp:
            return read_json_response(resp)
    except urllib.error.HTTPError as e:
        print(f"HTTP {e.code} {method} {path}: {e.read().decode(errors='replace')[:500]}", file=sys.stderr)
        raise


def deploy_multipart(acct, metadata, script_bytes):
    boundary = uuid.uuid4().hex
    head = (
        f"--{boundary}\r\n"
        'Content-Disposition: form-data; name="metadata"\r\n'
        "Content-Type: application/json\r\n\r\n"
        + json.dumps(metadata)
        + f"\r\n--{boundary}\r\n"
        'Content-Disposition: form-data; name="index.js"; filename="index.js"\r\n'
        "Content-Type: application/javascript+module\r\n\r\n"
    ).encode()
    body = head + script_bytes + f"\r\n--{boundary}--\r\n".encode()
    req = urllib.request.Request(
        f"{API}/accounts/{acct}/workers/scripts/{SCRIPT}", data=body, method="PUT")
    req.add_header("Content-Type", f"multipart/form-data; boundary={boundary}")
    add_surrogate_to_request(req, CONNECTION, allowed_hosts=HOSTS)
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=180) as resp:
            return read_json_response(resp)
    except urllib.error.HTTPError as e:
        print(f"HTTP {e.code} deploy: {e.read().decode(errors='replace')[:800]}", file=sys.stderr)
        raise


def main():
    accounts_resp = call("GET", "/accounts")
    accounts = accounts_resp.get("result") if isinstance(accounts_resp, dict) else None
    if not isinstance(accounts, list) or not all(isinstance(a, dict) for a in accounts):
        raise SystemExit("cloudflare accounts response malformed, refusing deploy")
    # Pin the account: accounts[0] on a multi-account token would
    # deploy the mainnet paid worker (and upload its secret) to
    # whichever account happens to list first.
    expected = os.environ.get("ORBIT_CF_ACCOUNT_ID", "").strip()
    if not expected:
        raise SystemExit("ORBIT_CF_ACCOUNT_ID must be set (refusing accounts[0] guess)")
    if not ACCT_RE.fullmatch(expected):
        raise SystemExit("ORBIT_CF_ACCOUNT_ID shape invalid, refusing deploy")
    acct = next((a["id"] for a in accounts if a.get("id") == expected), None)
    if not acct:
        raise SystemExit("ORBIT_CF_ACCOUNT_ID not in token accounts, refusing deploy")
    print("account", acct)

    # Refuse a stale bundle: worker/dist is gitignored and a bundle
    # built before a security fix would silently redeploy the old
    # code to mainnet. Rebuild from worker/src first (see
    # worker/README.md), then deploy.
    dist = ROOT / "worker/dist/index.js"
    srcs = list((ROOT / "worker/src").glob("*.js"))
    if not dist.exists():
        raise SystemExit("worker/dist/index.js missing: build the worker bundle first")
    newest_src = max(p.stat().st_mtime for p in srcs)
    if dist.stat().st_mtime < newest_src:
        raise SystemExit(
            "worker/dist/index.js is older than worker/src: rebuild the "
            "bundle before deploying (stale-bundle guard)")
    bundle = dist.read_bytes()
    for marker in (b"canonicalTransaction", b"/.well-known/x402", b"OrbitGuard", b"normalizeGuardState"):
        if marker not in bundle:
            raise SystemExit(f"worker bundle missing {marker!r}: rebuild before deploying")
    script = bundle
    # Preflight + secret upload BEFORE deploying new code: a mismatched
    # secret must never leave a fresh worker running with an old or
    # missing facilitator secret.
    secret = load_facilitator_secret()
    out = call("PUT", f"/accounts/{acct}/workers/scripts/{SCRIPT}/secrets",
               {"name": "FACILITATOR_SECRET", "text": secret, "type": "secret_text"})
    print("secret success", out.get("success") if isinstance(out, dict) else None)
    if not isinstance(out, dict) or not out.get("success"):
        return 1
    # ORBIT_GUARD Durable Object (sqlite-backed, free-tier eligible)
    # serialises replay/cap/rate claims atomically and is REQUIRED by
    # the worker (no KV fallback: get-check-put races under
    # concurrency, so a missing DO binding fails closed 503). The
    # migration tag is applied once; re-deploys are a no-op.
    metadata = {
        "main_module": "index.js",
        "compatibility_date": "2026-11-15",
        "compatibility_flags": ["nodejs_compat"],
        "bindings": [
            {"type": "durable_object_namespace", "name": "ORBIT_GUARD",
             "class_name": "OrbitGuard"},
        ],
        "migrations": {"new_tag": "v1", "new_sqlite_classes": ["OrbitGuard"]},
    }
    try:
        out = deploy_multipart(acct, metadata, script)
    except urllib.error.HTTPError as e:
        if e.code != 412:
            raise
        # Migration already applied on a previous deploy: Cloudflare
        # rejects re-sending new_tag v1 with an empty old tag (412
        # code 10079). Redeploy without the migrations block; the
        # ORBIT_GUARD binding + sqlite class already exist.
        print("migration already applied, redeploying without migrations")
        metadata.pop("migrations", None)
        out = deploy_multipart(acct, metadata, script)
    print("deploy success", out.get("success"))
    if not out.get("success"):
        print(json.dumps(out)[:800])
        return 1

    # Enable workers.dev subdomain for this script
    out = call("POST", f"/accounts/{acct}/workers/scripts/{SCRIPT}/subdomain",
               {"enabled": True})
    print("subdomain enable", out.get("success"), json.dumps(out.get("result"))[:200])
    sub_resp = call("GET", f"/accounts/{acct}/workers/subdomain")
    sub = sub_resp.get("result") if isinstance(sub_resp, dict) else None
    if not isinstance(sub, dict) or not re.fullmatch(r"[A-Za-z0-9-]{1,63}", str(sub.get("subdomain") or "")):
        raise SystemExit("cloudflare subdomain response malformed")
    print("workers_subdomain", sub.get("subdomain"))
    print("PUBLIC_URL", f"https://{SCRIPT}.{sub.get('subdomain')}.workers.dev")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
