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
import uuid
from pathlib import Path

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

API = "https://api.cloudflare.com/client/v4"
CONNECTION = "custom.cloudflare"
HOSTS = ["api.cloudflare.com"]
SCRIPT = "orbit-lens-paid"
ROOT = Path(__file__).resolve().parent.parent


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
    accounts = call("GET", "/accounts")["result"]
    # Pin the account: accounts[0] on a multi-account token would
    # deploy the mainnet paid worker (and upload its secret) to
    # whichever account happens to list first.
    expected = os.environ.get("ORBIT_CF_ACCOUNT_ID", "").strip()
    if not expected:
        raise SystemExit("ORBIT_CF_ACCOUNT_ID must be set (refusing accounts[0] guess)")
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

    # Secret: facilitator key straight from local gitignored keys file
    keys = json.loads((ROOT / ".keys/testnet.json").read_text())
    secret = keys["facilitator"]["secret"]
    if keys["facilitator"].get("publicKey") != "GBGEGVP3YMCJJZLYG4AT6VZPJWC52TWULR637HMS7SQP3DZQ6IDU7446":
        raise SystemExit("facilitator public key mismatch, refusing secret upload")
    out = call("PUT", f"/accounts/{acct}/workers/scripts/{SCRIPT}/secrets",
               {"name": "FACILITATOR_SECRET", "text": secret, "type": "secret_text"})
    print("secret success", out.get("success"))
    if not out.get("success"):
        return 1

    # Enable workers.dev subdomain for this script
    out = call("POST", f"/accounts/{acct}/workers/scripts/{SCRIPT}/subdomain",
               {"enabled": True})
    print("subdomain enable", out.get("success"), json.dumps(out.get("result"))[:200])
    sub = call("GET", f"/accounts/{acct}/workers/subdomain")["result"]
    print("workers_subdomain", sub.get("subdomain"))
    print("PUBLIC_URL", f"https://{SCRIPT}.{sub.get('subdomain')}.workers.dev")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
