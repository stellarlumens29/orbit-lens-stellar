# Security — Orbit Lens

Honest scope first: Orbit Lens is a hackathon project with real
mainnet proof and known limitations. This file names both, so nobody
has to reverse-engineer which claims are enforced and which are not.

## What is enforced today

- **Public paid endpoint** (Cloudflare Worker, mainnet): x402 exact
  USDC terms on unpaid `GET` (402), forged payloads rejected, replay
  rejected 409. Replay, daily-cap and rate-limit state is atomic in a
  Durable Object; without the DO binding the worker fails closed 503.
  Security headers on every response; facilitator secret only in the
  Cloudflare secret store, never in this repo.
- **Operator server** (local): token-gated operator POSTs/reads when
  `ORBIT_TOKEN` is set (timing-safe compare), loopback-only by
  default, rate limits, security headers, persisted state with atomic
  writes + corrupt-file quarantine, fail-closed persistence for
  mutations (a save failure refuses the operation instead of
  resurrecting spent caps after restart).
- **Intent attestation** (`src/intent.js`): payment intent fields are
  hash-bound with expiry and one-shot nonces; field drift, expiry and
  nonce replay fail closed. Nonce burns and the audit chain persist
  across restarts. This is tamper-evidence between decision and
  settlement — a hash binding is **not a signature**.
- **Audit chain** (`src/audit.js`): every intent decision hash-links
  to the previous one; edits and mid-chain deletions break
  verification at that link, a tampered persisted chain is reported
  (never silently reset), secret-shaped keys and values are stripped/
  redacted at every depth, and a full chain (5,000) fails closed
  instead of evicting history. Tail truncation is only detectable
  against a pinned head/length (`auditVerify(chain, {expectedHead})`,
  head exposed on `GET /api/security`) — hash links alone cannot
  prove nothing was cut from the end.
- **Key separation guard**: declared facilitator / contractAdmin /
  deployer / merchant public keys must not be reused across roles;
  `ORBIT_REQUIRE_KEY_SEPARATION=1` fails startup closed on reuse.
- **Evidence grading**: issuer verification is network-specific (the
  testnet USDC issuer on mainnet is a spoof), amounts parse strictly,
  classifier candidates require distinct named payer and payee.

## Known limitations (not enforced — read before trusting)

1. **Mainnet `authorize` is a policy-decision ledger, not payment
   enforcement.** It records spend + nonce after caps/allowlist/pause
   checks; it does not move USDC and is not bound to a
   transfer/asset/expiry. No code path requires `authorize` in the
   same transaction as a payment. Payment enforcement (denied cannot
   settle, `op_bad_auth`) is proven on **testnet** via the multisig
   co-signer only.
2. **Facilitator key = contract admin key (live).** The guard above
   detects declared reuse and can refuse to start, but rotating the
   live keys apart needs the owner and funds; code cannot do it
   alone. Until rotated, compromise of that one hot key is
   compromise of both roles. Rotation runbook: create fresh
   facilitator + admin accounts, fund minimally, set the four
   `ORBIT_*_PUBKEY` env vars + `ORBIT_REQUIRE_KEY_SEPARATION=1`,
   update the Worker secret, transfer contract admin, then retire
   the shared key.
3. **No external users yet.** Every settled payment so far is our own
   agent proving the rails. Self-traffic is never presented as
   adoption anywhere in this repo.
4. **Classifier grades protocol shape, not agent intent.** On-chain
   data cannot prove intent; golden-fixture F1 is same-author
   synthetic evidence with Wilson intervals, not field accuracy.
5. **Operator upgrade surfaces** (`/api/intent`, `/api/pricing`,
   `/api/mcp`, `/api/security`, SDK/stdio MCP server) are pushed in
   this repo and run self-hosted (`npm start`); the public Worker
   (paid endpoint + discovery + OpenAPI) and Pages site do not serve
   them.
6. **Worker guard hardening is repo-side until redeploy.** The
   27 Dec 2026 audit fixes to `worker/src/` (corrupt-state
   normalisation, rate-key bound, strict base64, signer derive-check)
   are tested in this repo; the live Worker still runs the
   27 Dec discovery redeploy until the owner redeploys
   (`scripts/deploy-paid-worker.py`, now requiring
   `ORBIT_CF_ACCOUNT_ID`). Discovery/OpenAPI/402 terms live today are
   unaffected either way.

## Reporting

Open a GitHub issue on the repo (no secrets, no private keys, ever —
nobody on this project will ask for them). State is reproducible
offline: `npm test`, `npm run eval`, `npm run demo:intent`.
