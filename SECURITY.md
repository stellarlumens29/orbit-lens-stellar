# Security — Orbit Lens

Honest scope first: Orbit Lens is a hackathon project with real
mainnet proof and known limitations. This file names both, so nobody
has to reverse-engineer which claims are enforced and which are not.

## What is enforced today

- **Repo guardrails** (GitHub, 28 Dec 2026): `main` is a protected
  branch — force pushes and branch deletion are blocked and the CI
  `test` check is required before merging (admins can still push
  directly during the hackathon, so this is a guardrail, not a
  review gate). Dependabot alerts + security updates are on, secret
  scanning with push protection is on, unused wiki/projects are off.
  Honest open item: enabling Dependabot surfaced 4 alerts (2 medium
  `stellar-xdr`, 2 low `soroban-env-host`, both contracts) in the
  contract build/test dependency tree. `soroban-sdk =25.3.2` pins
  `stellar-xdr =25.0.0` exactly, so no patch update resolves them;
  the fix is the major SDK bump in Dependabot PRs #1/#2
  (soroban-sdk 30.1.0), deliberately not merged until `cargo test`
  and a wasm rebuild are proven on it. The live v2 contract is
  already deployed on mainnet and is unchanged by repo dependencies.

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
   co-signer only. **In-control fix, not live:** both contract
   sources now implement `authorize_bound` + `get_bound` (exact
   payee+amount+asset+expiry-ledger+intent-hash recorded, expired /
   zero-hash / agent-as-asset / >~58d window rejected before any
   state change, Rust tests 5/5 per contract). The live mainnet
   v2 contract (`CBFOJAVP…RUSQ`, 28 Dec 2026) is a fresh instance
   of the already-uploaded wasm, so binding is not live yet: the
   payment-bound wasm (10,413 B) simulates a 16.8737853 XLM upload
   fee on mainnet RPC, exceeding held balances. Re-verified live
   28 Dec 2026 evening: all five demo accounts hold 8.8071784 XLM
   total (admin 1.4746617, facilitator 1.9987896, legacy 1.8654470,
   agent 1.8681901, merchant 1.6000900), so pooling every demo
   wallet still cannot fund the upload without breaking reserves
   and key separation. A micro variant (tuple bound record, two
   getters dropped, Rust tests 5/5) measured 9,477 B / 16.2759447
   XLM simulated — only ~0.6 XLM cheaper for a worse API, rejected.
   soroban-sdk 30.1.0 passes `cargo test` 5/5 on that variant but
   its wasm build requires stellar-cli v30 tooling, so the live
   25.3.2 build path stays. Exact unblock: transfer 16 XLM to the
   cold admin `GBSXF7SLBVNIRKGEE5GCKGMPMQVMGJA62JP74R6JLHHPCVWSFPEQ6ZSP`
   (admin then holds ~17.47 XLM, covering the 16.87 XLM simulated
   upload plus create/init/set_policy/authorize_bound invokes),
   then upload + fresh instance + proof + docs in one run. Until
   then this limitation stands, honestly.
2. **Facilitator key = contract admin key (fixed live 28 Dec 2026).** Everything
   inside our control is now maximal and fail-closed: the guard
   covers facilitator/contractAdmin/deployer/merchant/agent,
   `npm run check:keys` dry-runs the declared separation (public
   keys only, secret-shaped values refused un-echoed),
   `GET /api/security` exposes the rotation plan + blockers, the
   Worker deploy script refuses a facilitator equal to any declared
   role (and an unproven declaration under
   `ORBIT_REQUIRE_KEY_SEPARATION=1`), the mainnet deploy script
   refuses to reuse the facilitator as admin, and the contract
   source now has `get_admin`/`transfer_admin` (current + incoming
   admin must both authenticate, same-address rejected, Rust tests).
   Owner ACC 28 Dec 2026 executed the runbook: fresh cold admin
   `GBSXF7SLBVNIRKGEE5GCKGMPMQVMGJA62JP74R6JLHHPCVWSFPEQ6ZSP`,
   fresh hot facilitator
   `GBLIFPUXIGNVJUELQ544VQAR5XEUKGBZ53KL5IHMFIRISQWS4C7IJV7I`
   (2 XLM, fees only), v2 contract instance
   `CBFOJAVPJ4NZCBSLOHRQE475JMCEK25TY7BKF7XP7ANVMXGIEDCKRUSQ`
   initialised by the distinct admin, Worker secret rotated under
   `ORBIT_REQUIRE_KEY_SEPARATION=1`, 402 terms + discovery verified,
   one 0.01 USDC settle through the new facilitator
   (tx `25c521fc42e1e1ee3c157a33b8273230ad4f85ed47ff9320c28ead2c05eae700`,
   forged rejected, replay 409). The legacy shared key
   `GBGEGVP3…7446` no longer serves either live role. Remaining:
   `transfer_admin` itself is source-only until the payment-bound
   wasm upload is funded (limitation 1).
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
6. **Worker guard hardening is live.** The audit fixes to
   `worker/src/` (corrupt-state normalisation, rate-key bound,
   strict base64, signer derive-check) were redeployed with the
   28 Dec 2026 facilitator rotation and verified live (402 pubnet
   terms, discovery facilitator = rotated key, judge-smoke pass).

## Reporting

Open a GitHub issue on the repo (no secrets, no private keys, ever —
nobody on this project will ask for them). State is reproducible
offline: `npm test`, `npm run eval`, `npm run demo:intent`.
