# Orbit Lens — Agent Payments Observatory for Stellar

Built for **Stellar Hacks: Full Orbit** by [@stellarlumens29](https://github.com/stellarlumens29).

> **Orbit Lens is the evidence-and-policy layer for agent payments on Stellar: it grades live x402/MPP-shaped payments check by check, gates an agent's spend behind allowlists, caps and human approval, and settles exact-scheme USDC payments on mainnet through its own facilitator — with a receipt for every local guard decision (mainnet contract records ALLOW/APPROVED only).**

Public trackers don't cover x402 and MPP agent payments on Stellar yet — the
hackathon's own Ideas page says so. Orbit Lens indexes live Stellar operations
from Horizon, triages candidate agent payments and then decodes their
transaction envelopes to grade the x402/MPP protocol shape check by check, and
pairs the observatory with **Orbit Guard**, a policy firewall for agent
spending (allowlist, per-call cap, daily cap, human approval threshold,
receipts for every decision). Allowed payments **settle for real on Stellar
mainnet** (x402 exact-scheme USDC, self-hosted facilitator) and on testnet;
the receipt-hash-in-memo anchor is the testnet receipt settlement path.

**Live demo:** https://stellarlumens29.github.io/orbit-lens-stellar/ · **Demo video:** https://youtu.be/9x4sND7yZzg · **Launch post:** https://x.com/stellarlumens29/status/2136880679199940973

![Orbit Lens — live on Stellar mainnet, judge rail ALLOW → SETTLE → RECEIPT → EXPLORER → 402](public/assets/orbit-thumbnail-v5.png)

**Judge in one breath:** 1 ALLOW (Guard policy gate) → 2 SETTLE (0.01 USDC mainnet) → 3 RECEIPT (decision ledger) → 4 EXPLORER (public tx) → 5 ENDPOINT (402 → pay → 200, replay 409). Paste-ready video/DoraHacks wording + thumbnail: [`docs/YOUTUBE-DORAHACKS-PACK.md`](docs/YOUTUBE-DORAHACKS-PACK.md) (v16 demo public on YouTube).

## Evidence on one screen

| Claim | Proof (mainnet unless labelled) | Check it |
| --- | --- | --- |
| Guard v3 payment-bound contract live | [`CCFXBVBF…P4LZ7`](https://stellar.expert/explorer/public/contract/CCFXBVBFVSDC7F56SNNH574JNYM2HCLLU52XUZSJ2QZ3G46GZS3P4LZ7), wasm 10,413 B sha256 `41b0defb…` | `public/soroban-proof-mainnet-v3.json` |
| ALLOW bound record exact terms | tx [`7ca8eec1…`](https://stellar.expert/explorer/public/tx/7ca8eec1aaefa8d2ff8b2985a4dedc9585dd33b48f9471c5be7120a19ffb3228) payee+amount 1_000_000+asset+expiry+intent-hash, `get_bound` read back | `node scripts/verify-mainnet.mjs` |
| Human APPROVED recorded | tx [`7ae978e4…`](https://stellar.expert/explorer/public/tx/7ae978e47f62bb23110b762982439c4e4bf732ac322e07f3ea02ffaa7545af92) | proof JSON above |
| Rejects fail closed | expired #14, zero-hash #15, stranger #5, over-cap #6, replay #10, needs-approval #11 (simulation) | proof JSON `deny_simulations` |
| Bound enforcement in paid endpoint | server re-reads `get_bound` pre-settle when bound headers sent or `ORBIT_REQUIRE_BOUND=1`; missing/mismatch/expired refuses settle, payload not burned | `node test/bound-enforcement.mjs` · [matrix](docs/ENFORCEMENT.md) |
| 0.01 USDC settle via public endpoint | tx [`25c521fc…700`](https://stellar.expert/explorer/public/tx/25c521fc42e1e1ee3c157a33b8273230ad4f85ed47ff9320c28ead2c05eae700), forged rejected, replay `409` | `curl -i https://orbit-lens-paid.shocking-axolotl.workers.dev/api/paid/orbit-snapshot` → `402` unpaid |
| Demo + live site | [demo video v16](https://youtu.be/9x4sND7yZzg) · [live demo](https://stellarlumens29.github.io/orbit-lens-stellar/) | `node scripts/check-links.mjs` |
| Machine-readable evidence | [`public/evidence.json`](public/evidence.json) — contract, tx hashes, enforcement mode, traction=0, verify commands | `node -e "JSON.parse(require('fs').readFileSync('public/evidence.json'))"` |
| Honest disclosure | settled payments so far are **self-traffic** proving the rail; **external payer = 0**, no external users claimed | Traction section below |

## Judge path (60 seconds, read-only, no keys)

1. **Mainnet contract (v3, payment-bound, admin-distinct):** Orbit Guard
   [`CCFXBVBFVSDC7F56SNNH574JNYM2HCLLU52XUZSJ2QZ3G46GZS3P4LZ7`](https://stellar.expert/explorer/public/contract/CCFXBVBFVSDC7F56SNNH574JNYM2HCLLU52XUZSJ2QZ3G46GZS3P4LZ7)
   on Stellar mainnet, deployed 29 Dec 2026 (wasm 10,413 B, sha256
   `41b0defb…`, upload tx
   [`7deb35ff…`](https://stellar.expert/explorer/public/tx/7deb35ffddc86f84f28922626c5583034d0c9836c397fe3671d574246cc519ba))
   with a distinct cold admin (`GBSXF7SL…Q6ZSP`) and hot facilitator
   (`GBLIFPUX…IJV7I`, settle-proven below). `authorize_bound` ALLOW tx
   [`7ca8eec1…`](https://stellar.expert/explorer/public/tx/7ca8eec1aaefa8d2ff8b2985a4dedc9585dd33b48f9471c5be7120a19ffb3228)
   records the exact payee+amount+asset+expiry-ledger+intent-hash
   on-chain (`get_bound` reads it back); human-APPROVED tx
   [`7ae978e4…`](https://stellar.expert/explorer/public/tx/7ae978e47f62bb23110b762982439c4e4bf732ac322e07f3ea02ffaa7545af92);
   expired/zero-hash/stranger/over-cap/replay/needs-approval rejected
   (#14/#15/#5/#6/#10/#11, simulation); proof
   [`public/soroban-proof-mainnet-v3.json`](public/soroban-proof-mainnet-v3.json).
   v2 `CBFOJAVP…CRUSQ` and v1 `CCK5PKUX…FWTC4I` remain on-chain as
   history. Honest scope: the bound record fixes the exact terms a
   facilitator may settle before expiry; the contract does not itself
   move USDC, and bound enforcement now runs server-side pre-settle
   (paid endpoint re-reads `get_bound`, missing/mismatch refuses
   settle; see Evidence table), but settlement itself is still a
   separate facilitator transaction, not one atomic contract+transfer tx. The enforcement proof is separate
   and testnet-only: the multisig co-signer setup below, where an
   agent-only payment is rejected on-chain (`op_bad_auth`) and only a
   guard co-signature settles.
2. **Mainnet USDC settle:** the public paid endpoint was paid 0.01 USDC
   end to end through the rotated facilitator (28 Dec 2026), settle tx
   [`25c521fc…700`](https://stellar.expert/explorer/public/tx/25c521fc42e1e1ee3c157a33b8273230ad4f85ed47ff9320c28ead2c05eae700)
   (forged rejected, replay 409; earlier v1 settle `c1b92314…bc8`).
3. **402 terms, unpaid:**
   `curl -i https://orbit-lens-paid.shocking-axolotl.workers.dev/api/paid/orbit-snapshot`
   answers `402` with `stellar:pubnet` USDC terms; forged payloads are
   rejected and replayed payloads get `409`. Replay, daily-cap and
   rate-limit claims are atomic in a Cloudflare Durable Object
   (`worker/src/guard.js`, live since 27 Dec 2026); without the DO
   binding the worker fails closed `503` instead of racing KV checks.
4. **One-command verify:** `node scripts/verify-mainnet.mjs` re-checks
   the ALLOW + settle transactions on Horizon mainnet and the 402 terms.
   Read-only: no keys, nothing signed, nothing spent.
5. **Integrate:** [`docs/INTEGRATION.md`](docs/INTEGRATION.md) — buy
   evidence as an agent (x402 discovery at `/.well-known/x402` + `/openapi.json`,
   live since 27 Dec 2026 redeploy, verified 200; re-check read-only with
   `node scripts/judge-smoke.mjs`), gate spend with Orbit Guard, verify read-only.
6. **Demo:** the live demo above is read-only in the browser (mainnet
   Horizon scan + policy gate, no wallet, no keys). `npm start` runs
   the full local server; its paid endpoint defaults to testnet terms
   by design so a laptop never silently spends real funds.


## Upgrade surfaces (pushed; operator surfaces self-hosted — honest status)

Surfaces added after the audit, all covered by `npm test`, pushed to
this public repo and reflected on the site. Operator surfaces run via
`npm start` (self-hosted, not hosted by us). Worker discovery (`/.well-known/x402`) and `/openapi.json` are **live
since the 27 Dec 2026 worker redeploy** (verified 200, security
headers present, paid resource still 402 pubnet USDC); check with
`node scripts/judge-smoke.mjs`.

- **Payment Intent Attestation + counterfactual policy replay**
  (`src/intent.js`, `POST /api/intent`, operator-gated): binds agent,
  payee, amount, asset, network, host, resource, category, nonce,
  evidence score and expiry into one sha256 `intentId`; explains risk
  factor by factor; replays the same intent under current/strict/
  balanced/permissive/custom policies and names the smallest change
  that flips the decision. Field drift after attestation, expiry and
  nonce replay all fail closed. Off-chain simulation: it does not move
  USDC and a hash binding is not a signature.
- **Key-separation guard + audit chain** (`src/audit.js`,
  `GET /api/security`, `npm run check:keys`): declared
  facilitator/contractAdmin/deployer/merchant/agent public keys must
  not be reused across roles; `ORBIT_REQUIRE_KEY_SEPARATION=1` fails
  startup closed on reuse or undeclared required roles, deploy
  scripts refuse facilitator=admin, and the contract source has
  `transfer_admin` (both admins authenticate). Every intent decision
  hash-links into a tamper-evident audit chain (secret-shaped fields
  stripped). Undeclared roles are unknown, not proven separate — the
  live v3 contract (29 Dec 2026) runs a distinct cold admin and hot
  facilitator, and `transfer_admin`/`authorize_bound`/`get_bound` are
  live in its mainnet wasm (proof
  `public/soroban-proof-mainnet-v3.json`).
- **SDK + stdio MCP server + pricing model** (`src/client.js`, `src/mcp-server.mjs`,
  `src/pricing.js`, `GET /api/mcp`, `GET /api/pricing`): zero-dependency
  client and MCP-shaped decision/read tools (no signing, no custody),
  plus a transparent unit-economics calculator at the live
  0.01 USDC/call price. Proposed tiers stay labelled proposed;
  external users claimed: none yet.
- **Persistence + classifier hardening (layer 2):** audit chain and
  claimed intent nonces persist across restarts (a reboot cannot
  resurrect a nonce or reset decision history; a tampered chain is
  reported, never silently reset; full chain fails closed), secret
  fields strip at every depth, classifier candidates now require
  distinct named payer and payee, and the golden eval grew 22 -> 34
  adversarial fixtures (issuer/network confusion, boundary amounts,
  parser junk) with Wilson intervals. Offline proof, no keys:
  `npm run demo:intent`. API map: [`docs/API.md`](docs/API.md),
  threat model: [`SECURITY.md`](SECURITY.md), runnable integration:
  [`examples/agent-integration.mjs`](examples/agent-integration.mjs).
- **Supply chain (offline-enforced + GitHub CI active):**
  exact-pinned npm deps + lockfile integrity/registry checks, no
  install scripts, exact-pinned `soroban-sdk` with crates.io +
  checksum verification for both contracts, Dependabot (npm +
  actions + cargo, weekly + cooldown), deterministic CycloneDX SBOM
  (`sbom.cdx.json`, 468 components, drift-checked), tracked-file
  secret-content scan — all inside `npm test`
  (`scripts/check-supply-chain.mjs`). GitHub CI is active and green
  (`.github/workflows/ci.yml`, activated 28 Dec 2026 via the web UI;
  runs: https://github.com/stellarlumens29/orbit-lens-stellar/actions).
  Honest gaps: `npm audit` is unverified in this local environment
  (registry 403; the CI audit gate runs on GitHub runners), and the
  SBOM is an unsigned inventory, not provenance. Detail:
  [`docs/SUPPLY_CHAIN.md`](docs/SUPPLY_CHAIN.md).

## Traction, honestly (no fake users)

What exists today, what it proves, and what it does not — so a judge
never has to guess which numbers are customers:

| Signal | Evidence | What it proves / does not prove |
| --- | --- | --- |
| Public paid endpoint, live on mainnet | `GET https://orbit-lens-paid.shocking-axolotl.workers.dev/api/paid/orbit-snapshot` answers `402` to anyone, no signup | The product is callable by third parties today. Settled payments through it (latest 0.01 USDC 28 Dec 2026 via rotated facilitator, tx `25c521fc…`; first `c1b92314…`) were **our own agent** — self-traffic that proves the rail, not a customer |
| Mainnet policy contract invoked | v3 `CCFXBVBF…P4LZ7` (29 Dec 2026, payment-bound wasm, distinct cold admin + hot facilitator): `authorize_bound` ALLOW + APPROVED recorded, `get_bound` exact terms, `decision_count` 2, `spent_today` 4_000_000 at proof time (day-scoped); v2/v1 are history | Real payment-bound policy decisions recorded on mainnet with separated keys. All were ours; no third-party agent is gated by it yet |
| Market evidence from the indexer | 233,154 mainnet operations seen cumulative; over 12,478 retained rows, 211 candidate envelopes graded (0 verified, 1 strong SAC transfer $20.00 92/100, 210 counter-evidence demotions) + 46 triage counter-evidence, 2,267 possible, 1 catalog payee (snapshot 26 Dec 2026 02:35 UTC, `public/indexer-proof.json`) | Agent-payment-shaped traffic on Stellar mainnet is real but rare in this window — which is exactly why an evidence layer, not another inflated tracker, is the wedge. These are observed payments, not Orbit Lens users |
| Public surface | Live demo, demo video and launch post linked at the top; MIT repo; full test suite (`npm test`) | Anyone can run, fork and verify it in minutes. No waitlist, stars or download counts are claimed |

**External users/customers claimed: none yet.** No third-party payer
has settled through the public endpoint that we can attribute, and we
will not dress self-traffic up as adoption. The first traction step
after the hackathon is one external API seller pricing an endpoint
through the facilitator and one agent builder gating spend with Orbit
Guard — both measurable on-chain, in the open, by the same evidence
grading this product ships.

## Proof it runs on Stellar

### Mainnet

- **Orbit Guard v3 payment-bound, deployed + invoked on Stellar MAINNET (29 Dec 2026):** wasm 10,413 B sha256 `41b0defb…` uploaded (tx `7deb35ff…`, simulated resource fee 16.8737853 XLM, admin charged down to 3.3133647 XLM after refund), fresh instance [`CCFXBVBFVSDC7F56SNNH574JNYM2HCLLU52XUZSJ2QZ3G46GZS3P4LZ7`](https://stellar.expert/explorer/public/contract/CCFXBVBFVSDC7F56SNNH574JNYM2HCLLU52XUZSJ2QZ3G46GZS3P4LZ7), distinct cold admin + hot facilitator. `authorize_bound` ALLOW tx `7ca8eec1…` records exact payee/amount 1_000_000/asset USDC SAC/expiry ledger/intent hash, `get_bound` verified exact, APPROVED tx `7ae978e4…`, deny simulations #14 expired / #15 zero-hash / #5 stranger / #6 over-cap / #10 replay / #11 needs-approval, proof [`public/soroban-proof-mainnet-v3.json`](public/soroban-proof-mainnet-v3.json). Funded by owner 15 XLM top-up + pooled legacy spendable 0.865437 + 0.65 facilitator (refunded after upload; legacy left at 1.0 reserve, no live role). Honest scope: bound terms are recorded on-chain for a facilitator to settle against; the contract does not itself move USDC.
- **Orbit Guard v2 (history), deployed + invoked on Stellar MAINNET (28 Dec 2026):** distinct cold admin + fresh hot facilitator (worker secret rotated), ALLOW tx `5109263c…b64`, APPROVED tx `56dbac12…25e`, settle through rotated facilitator tx `25c521fc…700`, proof [`public/soroban-proof-mainnet-v2.json`](public/soroban-proof-mainnet-v2.json).
- **Orbit Guard v1 (history), deployed + invoked on Stellar MAINNET
  (26 Dec 2026):** optimized no-events variant (7,193-byte wasm) live at
  contract [`CCK5PKUXLMPMWMKNBODSLXVBW7TWJMTUOY743B2LJNAHJGGRKMFWTC4I`](https://stellar.expert/explorer/public/contract/CCK5PKUXLMPMWMKNBODSLXVBW7TWJMTUOY743B2LJNAHJGGRKMFWTC4I).
  Same checks as testnet, with real funds: ALLOW `authorize(1_000_000)` recorded on-chain (spend + nonce; the contract records policy decisions, it does not itself settle USDC — see Judge path)
  (tx [`55be1c69e12a4c4f9897d913fb69d598482238197781bb7d1d2e2ee0609d8c7f`](https://horizon.stellar.org/transactions/55be1c69e12a4c4f9897d913fb69d598482238197781bb7d1d2e2ee0609d8c7f));
  above-threshold `authorize(3_000_000)` rejected `Error(Contract, #11)`
  NeedsApproval recording nothing, then `authorize_approved(3_000_000)` same
  nonce settled (tx `24c796bd…`); over-cap rejected `Error(Contract, #6)`;
  non-allowlisted payee rejected `Error(Contract, #5)`; final
  `spent_today` 4_000_000, `decision_count` 2. Upload fee charged
  11.1018135 XLM. Machine-readable proof:
  [`public/soroban-proof-mainnet.json`](public/soroban-proof-mainnet.json).
  Source variant: `contracts/orbit-guard-policy-opt`, deploy script:
  `scripts/soroban-deploy-mainnet.mjs`. Honest note: this variant emits no
  contract events (fee optimization).

- **x402 USDC settlement on Stellar MAINNET (26 Dec 2026):** agent bought
  0.10 Circle USDC on the mainnet DEX (path payment, 0.8628128 XLM, tx
  [`0be48c2d…`](https://horizon.stellar.org/transactions/0be48c2d1bf4cac4f4600c4aae4148cf805c259183c5e06cdc05b9246b6377df)),
  then paid the merchant 0.05 USDC twice through Orbit's own facilitator
  code (`src/facilitator.js`, `stellar:pubnet`, SEP-41 SAC
  `CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75`, issuer
  `GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN` verified
  against Circle + Stellar x402 docs): settle txs
  [`af762e7d…`](https://stellar.expert/explorer/public/tx/af762e7d9ce55eb9efbd6d8ecb25ef8aa11a9a323166b40d0b0a9f54eb709690)
  and [`4f17c372…`](https://stellar.expert/explorer/public/tx/4f17c372aa43b9c130dcbfd9992bb26fefc35d5313bb02bcfbfddd5ce55b6c28),
  fee 0.0012104 XLM each, facilitator-sponsored. Forged
  PAYMENT-SIGNATURE rejected, replay of the settled payload rejected,
  merchant ended holding 0.10 mainnet USDC. Total outlay from
  deployer+agent 2.4651736 XLM (incl. merchant reserve funding).
  Machine-readable proof:
  [`public/usdc-mainnet-proof.json`](public/usdc-mainnet-proof.json),
  reproduce with `node scripts/usdc-mainnet-settle.mjs` (hard budget guard).
- **Public paid endpoint (mainnet, live):** [https://orbit-lens-paid.shocking-axolotl.workers.dev/api/paid/orbit-snapshot](https://orbit-lens-paid.shocking-axolotl.workers.dev/api/paid/orbit-snapshot)
  on Cloudflare Workers free tier — GET without payment returns 402 with
  pubnet USDC terms (0.01 USDC), a valid PAYMENT-SIGNATURE is verified and
  settled on mainnet by Orbit's facilitator (secret in the Cloudflare
  secret store, daily settle cap, replay guard, per-IP rate limit), then 200. Proven end to end 26 Dec 2026: agent paid 0.01 USDC
  through the public endpoint, settle tx
  [`c1b92314…`](https://stellar.expert/explorer/public/tx/c1b923143c76b0f9a09bb13c5aded43781b442130513cb070dbe633f412e7bc8),
  forged payload rejected 402, replay of the same header rejected 409.
  Proof: [`public/paid-endpoint-proof.json`](public/paid-endpoint-proof.json),
  source `worker/src/index.js`, reproduce `node scripts/pay-public-endpoint.mjs`.
  The local server paid endpoint still defaults to testnet terms by design
  (a laptop server must never silently spend real funds); the public
  mainnet endpoint is the Worker above.


### Testnet (earlier proof, same code paths)

Proof links point to the official Horizon testnet API
(`horizon-testnet.stellar.org/transactions/<hash>`, JSON with
`successful: true` + ledger) because the stellar.expert testnet indexer
currently returns "Transaction not found" for these transactions.

- Settlement tx: [`de19125c7ce2ef596c5fe833790ed6a2a4515f4d0bf53a247bba1c1e276733bf`](https://horizon-testnet.stellar.org/transactions/de19125c7ce2ef596c5fe833790ed6a2a4515f4d0bf53a247bba1c1e276733bf)
  — successful, ledger 6311726, memo `orbitlens:33329be4` (the Orbit Guard receipt hash).
  Latest anchored receipt (in proof.json): [`68be4e95126f9552762da1904dc23afc6584eb93f78aaf6829a4fbc1af8f64f2`](https://horizon-testnet.stellar.org/transactions/68be4e95126f9552762da1904dc23afc6584eb93f78aaf6829a4fbc1af8f64f2), ledger 6313532. Earlier anchor: [`4cc4946f11910ce9057a68836ad930eb17764941eba0f05f556b267ac0d898b1`](https://horizon-testnet.stellar.org/transactions/4cc4946f11910ce9057a68836ad930eb17764941eba0f05f556b267ac0d898b1), ledger 6311715, memo `orbitlens:7159240a`
- Agent account: `GAWKHZ5EFZB2FLVW5K3B4B2TCFMPTTBFKEIBVXQGU5B6SNYA453EPYK6`
- Merchant account: `GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL`
- Machine-readable proof: [`public/proof.json`](public/proof.json), also served at `/api/proof`
- **x402 exact-scheme USDC proof:** paid 0.01 testnet USDC to Stellar's
  official x402 demo endpoint, facilitator-settled, tx
  [`631c28aedb70f0eaf3acc88226b15e398bc7f04c9c166998aa4ff02c73ff808d`](https://horizon-testnet.stellar.org/transactions/631c28aedb70f0eaf3acc88226b15e398bc7f04c9c166998aa4ff02c73ff808d)
  (ledger 6314071) — [`public/x402-proof.json`](public/x402-proof.json)

- **On-chain enforcement proof (multisig threshold):** Orbit Guard is a
  required co-signer on the agent account (master weight 1 + guard signer
  weight 1, medium threshold 2), so a payment the policy denies **cannot
  settle** — the network itself rejects an agent-only payment
  (`tx_failed / op_bad_auth`), proven live on testnet 26 Dec 2026. The
  co-signed ALLOW payment settled with the receipt hash in the memo:
  tx [`3638261e2fb427dfd1d2ac868a83f26cbdbabf475b2f3774f3f5472cc9684ce6`](https://horizon-testnet.stellar.org/transactions/3638261e2fb427dfd1d2ac868a83f26cbdbabf475b2f3774f3f5472cc9684ce6)
  (ledger 6446736), enforcement armed in tx `6d048219…` (ledger 6446735).
  Machine-readable: [`public/enforcement-proof.json`](public/enforcement-proof.json),
  reproduce with `npm run enforcement`.

- **Custom Soroban policy contract, deployed + invoked on testnet:**
  `orbit-guard-policy` (soroban-sdk 25, caps + payee allowlist +
  pause/kill + nonce replay guard, cap 0 = deny-all) is live at contract
  [`CDIIQLJSNKMGSH4ZH2F33NRL3QAJF7MYFHUEZZXHHAYPFDB6ESZAWXZK`](https://stellar.expert/explorer/testnet/contract/CDIIQLJSNKMGSH4ZH2F33NRL3QAJF7MYFHUEZZXHHAYPFDB6ESZAWXZK),
  redeployed 26 Dec 2026 fixed revision (tx `0f3cadd9…`). Live invoke proof: ALLOW
  `authorize(1_000_000)` settled (tx
  [`ba6c43545e1fe8f57a1404c4855b8026f664ef96f9df25dffedfcac0cd0017c2`](https://stellar.expert/explorer/testnet/tx/ba6c43545e1fe8f57a1404c4855b8026f664ef96f9df25dffedfcac0cd0017c2));
  above-threshold `authorize(3_000_000)` rejected `Error(Contract, #11)` NeedsApproval recording nothing (spent/count stayed 1_000_000/1, nonce not burned), then `authorize_approved(3_000_000)` same nonce settled (tx `d66b280e…`); over-cap `authorize(6_000_000)` rejected `Error(Contract, #6)`
  PerCallCapExceeded; non-allowlisted payee rejected
  `Error(Contract, #5)` PayeeNotAllowlisted — denials record nothing
  (final `spent_today` 4_000_000, `decision_count` 2). Source + unit
  tests in [`contracts/orbit-guard-policy`](contracts/orbit-guard-policy),
  machine-readable proof: [`public/soroban-proof.json`](public/soroban-proof.json).
  Redeploy script: `scripts/soroban-redeploy.mjs`.

- **Testnet USDC setup:** agent + merchant USDC trustlines and a 1 USDC
  path-payment buy (XLM → USDC on the testnet DEX) —
  [`public/usdc-proof.json`](public/usdc-proof.json)

## How to run (one command)

```bash
npm ci        # deps: @stellar/stellar-sdk + @x402/stellar + @x402/fetch
npm start     # open http://localhost:4177
npm test      # policy/classifier/facilitator/auth/rate-limit/state/queue/indexer unit + server integration tests
npm run usdc    # USDC trustlines + buy 1 testnet USDC via path payment
npm run x402-pay # pay Stellar's official x402 demo (0.01 testnet USDC, capped)
npm run x402-selftest # pay our own paid endpoint; self-hosted facilitator verifies + settles, forged signature rejected
npm run usdc-mainnet # MAINNET USDC settlement proof (real funds, hard 4 XLM budget guard)
npm run enforcement # multisig enforcement proof: agent-only payment rejected on-chain, guard co-sign settles
npm run settle  # real testnet settlement: creates a fresh hackathon-only
                # keypair in .keys/ (gitignored, chmod 600), funds it via
                # friendbot, pays the merchant, anchors the receipt memo
```

No environment variables required, no secrets in this repo. The testnet
secret key is generated locally by `npm run settle` and never leaves your
machine. Optional env: `HOST`/`PORT` (default `127.0.0.1:4177`),
`ORBIT_TOKEN`, `ORBIT_STATE_FILE`, `ORBIT_INDEXER`, `ORBIT_INDEX_FILE`,
`ORBIT_INDEX_NETWORK` — see below.

## What is live vs simulated (honest)

- **Live:** Horizon mainnet operation scan (`/api/scan`, latest 500 ops),
  Horizon testnet ledger + account lookup, Soroban RPC `getLatestLedger` +
  `getEvents` on the testnet USDC SEP-41 contract (`/api/rpc/events`, decoded
  with the official SDK), and — when a local testnet key exists — real
  testnet settlement of every ALLOW/APPROVED decision, with the tx hash and
  explorer link on the receipt.
- **Live x402 + self-hosted facilitator:** `GET /api/paid/weather` answers
  `402` with x402 v2 terms base64-encoded in the `PAYMENT-REQUIRED` header
  (exact scheme, `stellar:testnet`, SEP-41 USDC contract, base-unit amount),
  per the official Stellar x402 docs. A `PAYMENT-SIGNATURE` retry is verified
  **and settled by Orbit Lens's own facilitator** (official `@x402/stellar`
  `ExactStellarScheme`: Soroban simulation, auth-entry and transfer-event
  validation, terms-match and replay guards) before the result is delivered —
  a forged signature unlocks nothing. Proven end to end on 26 Dec 2026:
  forged payload rejected, real 0.05 testnet USDC payment settled, tx
  [`8bbe635e…`](https://horizon-testnet.stellar.org/transactions/8bbe635ecc272bc6e630195618cd6c9b2dd0ffcec43359c44864b8ffe4bc38f9)
  (ledger 6444574) — [`public/facilitator-proof.json`](public/facilitator-proof.json),
  reproduce with `npm run x402-selftest`. `npm run x402-pay` also pays
  Stellar's official demo endpoint for real (proof above).
- **Evidence-graded, not guessed:** Horizon does not label x402/MPP
  settlements, and a stablecoin movement alone proves little — auditing our
  own index showed most early "likely" rows were path-payment DEX
  conversions back to the sender. So Horizon rows are only **triage**:
  only a Soroban invoke moving issuer-verified stablecoin between distinct
  parties becomes a **candidate**. Candidates are then graded by decoding
  the transaction envelope (bounded pure-JS XDR parser, `src/evidence.js`):
  exactly one operation, known USDC SAC contract, exact
  `transfer(from,to,amount)`, distinct account parties, positive amount,
  payer-signed Soroban auth entry binding contract/function/parties/amount
  with short-lived expiry and a signature, third-party sponsorship, and
  Horizon balance legs matching the call. Tiers: **VERIFIED_PROTOCOL_SHAPE**
  (all hard checks + signed auth + sponsored), **STRONG_SAC_TRANSFER**,
  **CANDIDATE**, **POSSIBLE** (classic/path/claimable — real payments, wrong
  shape for x402 exact / MPP charge), **COUNTEREVIDENCE** (swap/trade/
  deposit functions, self-transfers, multi-op bundles, contract-party
  deposit shapes, spoofed stablecoin codes, treasury moves). On-chain data
  verifies the protocol *shape*; it cannot distinguish x402 exact from MPP
  sponsored charge, and the UI says so. Orbit's own facilitator settlement
  (tx `8bbe635e…`) grades VERIFIED at 100/100; grade any transaction via
  `GET /api/evidence?tx=<hash>&network=mainnet|testnet`.
- **Demo pricing:** Orbit Guard demo-endpoint list prices are denominated in USDC (what an x402
  seller would charge); Orbit Guard's anchored receipt settlement is native
  XLM (0.05 XLM per allowed call), while the x402 proof above settled real
  testnet USDC through a facilitator. The static GitHub Pages demo runs the
  scan + policy gate + RPC read client-side and shows the anchored proofs;
  live settlement needs the local server + key.
- **Persistent indexer + live catalog (free public Horizon, no API key):**
  the server pages Horizon operations behind a persisted paging-token cursor
  (`.orbit-index.json`, atomic writes, corrupt file quarantined), dedupes by
  operation id, triages every operation and envelope-grades candidates, auto-syncs (10 pages every 15s, keeping pace with mainnet; `ORBIT_INDEXER=off`
  disables, `ORBIT_INDEX_NETWORK=testnet` switches network) and derives the
  catalog from the index: payees with at least one candidate-or-better
  evidence-graded SAC transfer,
  payment counts, volume, median price hint, unique payers, avg score and a
  verifiable sample tx (`GET /api/indexer`, `GET /api/catalog`,
  `POST /api/indexer/sync` for forward/backfill). Possible-only payees never
  mint a catalog entry, counter-evidence rows are removed, and
  self-payments are excluded. Measured snapshot 26 Dec 2026 02:35 UTC
  ([`public/indexer-proof.json`](public/indexer-proof.json), denominators
  stated in the file): 233,154 mainnet operations seen cumulatively
  (including pruned rows); tier counts are over the 12,478 retained rows
  in the 01:22:53–02:11:24 UTC window only — 211 candidate envelopes
  envelope-graded (0 verified, 1 strong SAC transfer $20.00 evidence
  92/100, 210 demoted to counter-evidence: swaps, trades, deposits,
  self-conversions), plus 46 triage-level counter-evidence rows that
  were never envelope-graded (256 counter-evidence tier total),
  2,267 possible classic/path payments, 1 catalog payee.
  Agent-payment-shaped mainnet traffic is rare in the retained window,
  and Orbit Lens shows the evidence instead of inflating it —
  (refresh with `npm run index:sync`; numbers move as the index syncs,
  the dated snapshot is the citable one). Honest
  limit: retention is two-tier — scored rows (candidate/possible) are kept
  long-term (cap 10,000) while unscored operations roll in a 10,000-row
  recent window, because mainnet volume is mostly DEX offers; backfill
  walks older history on demand. Catalog median/volume are candidate-or-better only so
  a possible swap leg cannot skew the price hint. The static Pages demo runs the same indexer
  in the browser against public Horizon and persists it in IndexedDB
  (localStorage fallback + migration, export/import index JSON with
  dedupe-by-operation-id merge), so the hosted demo accumulates the same
  two-tier window instead of dying on the ~5MB localStorage quota.
  Retention pruning is verifiable, not silent: every pruned row is folded
  into a persisted SHA-256 hash chain (`prunedTotal` + `pruneChain` in
  indexer stats), so the checkpoint commits to exactly the rows that
  rolled out — tampering breaks recomputation.
- **History + evidence + export (all free):** the index derives a
  time-series history (adaptive 5m/1h/1d buckets, empty buckets shown as
  zeros, candidate-or-better/possible bars + volume line + median + tier
  breakdown per bucket, accessible data table), catalog search/sort/min
  filters, recent-payment tier/search filters, and CSV/JSON export
  (`GET /api/history`, `GET /api/export?type=catalog|history|recent&format=csv|json`,
  `GET /api/health`, `GET /api/catalog?q=&sort=&minLikely=`,
  `GET /api/evidence?tx=&network=`). Evidence score is a weighted check
  score out of 100, explicitly not a probability.
  Medians keep micro-USDC precision (6dp) and the UI formats sub-cent
  amounts adaptively, so a real $0.0004 median never renders as $0.00.
- **Control plane (non-custodial wallet answer):** multi-agent registry
  with per-agent velocity caps (per-call/hourly/daily/weekly, call-count
  limits), pause + kill switch, denylist, active-hours, expiry and a
  merchant evidence floor (`GET /api/control`, `POST /api/control/agents`,
  `POST /api/control/evaluate` — dry-run any payment before signing);
  watch-only live wallet inspection for any Stellar public key (Horizon
  balances, payments, signers, transparent activity-risk factors, policy
  backtest on its USDC outflows — `GET /api/wallet?address=&network=`);
  policy backtesting against real indexed payments (`GET /api/backtest`);
  CCTP-aware cross-chain USDC route planning with destination validation
  (`GET /api/route`, planning only, never bridges or custodies);
  Telegram/webhook alert payloads sent with your own bot token
  (`GET /api/alerts/preview`); copy-paste SDK guard snippet (`GET /api/sdk`);
  optional WebAuthn passkey gating human approvals on-device (honestly not
  an on-chain signer). Secret keys are refused by validation everywhere.
- **Mobile:** overflow-audited at 320/360/390/412/768/1280/1920px with the
  control plane exercised — 0 elements outside the viewport, body scroll
  width equals viewport width at every size (proof-grid memo wrap, chart
  and badge min-widths fixed after a user screenshot).
- **Security audit 26 Dec 2026:** a static audit found 10 bugs; all fixed
  with regression tests — evidence floor fail-closed on missing score, cap
  `0` = deny-all in every evaluator (never unlimited), ledger/approvals
  validated + whitelisted on state load (a non-numeric amount can no longer
  NaN-bypass caps), unknown agent fields never persisted, paused-agent
  backtest replays caps, receipt hash binds nested objects (recursive
  canonical JSON), replay fingerprint is over the canonical decoded payload
  (re-encoding cannot mint a fresh one), static serving uses realpath
  containment (symlinks cannot escape `public/`), `/api/account` maps
  upstream failure to 502, loopback host validation rejects bad octets.
- **Measured classifier + independent verification:** the triage
  classifier ships a golden-fixture evaluation harness (`npm run eval`,
  offline and deterministic, `GET /api/eval`) — 34 synthetic hand-labeled
  protocol-shape cases (9 candidate-positive, 25 negative), measured
  precision 1.000 / recall 1.000 / F1 1.000 (tp 9, fp 0, fn 0, tn 25;
  exact-label 34/34), F1 ≥ 0.95 gate asserted in tests. Small-n honesty:
  the Wilson 95% interval on 9/9 precision/recall is [0.701, 1.000] and
  on 34/34 exact-label [0.899, 1.000] — the harness proves the triage
  rules do what the labels say and catches regressions, it does not
  prove field accuracy on mainnet traffic. The eval JSON ships the
  full per-label confusion matrix, denominators and intervals so nobody
  has to take "F1 1.0" on faith. It already caught a real bug:
  self-transfer invokes were triaged as candidates because party
  extraction never returns payer == payee; raw self-legs are now
  counter-evidence. Scope is honest: fixtures measure shape triage,
  not agent intent. Settlement claims are independently
  re-verified against Horizon (`GET /api/verify?tx=&network=&payTo=&amountUsdc=`
  checks success, ledger and issuer-verified stablecoin legs — spoofed
  issuers never count; verified live on the facilitator tx `8bbe635e…`,
  exact 0.05 USDC leg), and `GET /api/bundle?tx=` joins indexer row,
  catalog entry, verification, retention checkpoint and classifier eval
  into one evidence bundle.
- **Security audit 26 Dec 2026 #2:** a second full audit (server, UI,
  indexer, facilitator, Soroban contract, scripts) fixed, with regression
  tests: CSRF/DNS-rebinding guards (loopback Host check, cross-origin POST
  rejection, JSON content-type required on state-changing POSTs), CSP with
  no inline handlers + https-only explorer hrefs (imported/state strings
  cannot break out), strict boolean approval (`"false"` never approves),
  spent-today aggregate that ledger eviction cannot reset, network-specific
  stablecoin issuer verification, evidence grading fails closed on missing
  success/balance legs, payer-bound auth signature + short-lived expiry
  enforced for VERIFIED, facilitator settle requires a real tx hash,
  unknown agentId is 404 (never another agent's caps), SDK reserve path so
  velocity caps bind, indexer rows whitelist-reconstructed on load, and
  the Soroban approval path above.
- **Learned allowlist (proposal-only):** `src/learned-allowlist.js`
  derives facilitator-allowlist *proposals* from observed settlements
  (>=5 successes, >=3 distinct external payers, >=0.9 success rate,
  fresh within 30d; self-traffic and declared own-payer rows never
  count, wash patterns never qualify). `autoApply` is always false —
  an operator must approve each proposal, because settlement history
  can be wash-manufactured. Regression-tested in
  `test/audit-regressions.mjs`.
  The Orbit Guard policy contract and x402/USDC settlement are both proven
  on mainnet (proofs above), and the paid endpoint is public on mainnet:
  https://orbit-lens-paid.shocking-axolotl.workers.dev/api/paid/orbit-snapshot (402 -> pay 0.01 USDC -> 200, replay/forged rejected).

## Security, rate limits & persistence

The state-changing POSTs (`/api/policy`, `/api/agent/run`, `/api/approve`)
can rewrite the firewall and trigger settlement, so exposure is fail-closed:

| Setup | Behaviour |
| --- | --- |
| `npm start` (loopback, no token) | Dashboard + POSTs open on this machine only — judge-friendly default |
| `ORBIT_TOKEN` set (≥16 chars) | Those POSTs require `Authorization: Bearer <token>` (or `X-Orbit-Token`), timing-safe compared, from every client including loopback. Operator GETs (`/api/state`, `/api/control`, `/api/alerts/preview`, `/api/sdk`, `/api/backtest`) also require the token; public observatory GETs stay open; `/api/paid/*` is gated by the x402 payment itself |
| `HOST=0.0.0.0` (or any non-loopback) without `ORBIT_TOKEN` | **Refuses to start** — never silently exposes unauthenticated spend endpoints |

```bash
ORBIT_TOKEN=$(openssl rand -hex 32) HOST=0.0.0.0 npm start
curl -X POST localhost:4177/api/agent/run -H "Authorization: Bearer $ORBIT_TOKEN" \
  -H 'content-type: application/json' -d '{"id":"weather"}'
```

No auto-generated token: the dashboard has no token prompt, so a generated
one would either break local clicks or have to be served to the browser,
defeating it. Token mode is for API clients / non-loopback exposure.
Loopback-open is still CSRF/rebinding-guarded: requests must carry a
loopback `Host`, cross-origin POSTs are rejected, and state-changing
POSTs require `application/json` (a visited page's simple request can
never set it).

- **Rate limits** (per-IP token bucket, all `/api/*`, `429` + `Retry-After`):
  reads burst 120 / 120-per-min, POSTs burst 30 / 30-per-min, `/api/paid/*`
  burst 20 / 20-per-min; expensive upstream reads (`/api/scan`,
  `/api/rpc/events`) cost extra tokens. Socket IP only —
  `X-Forwarded-For` is not trusted (no configured proxy to trust it from).
- **Persistent state:** policy, ledger, pending approvals and the
  facilitator replay guard live in `.orbit-state.json` (gitignored,
  `chmod 600`, atomic temp-file + fsync + rename writes). A corrupt file is
  quarantined to `.orbit-state.json.corrupt-*` and defaults load with a
  warning, never silently overwritten. `ORBIT_STATE_FILE=none` = in-memory.
- **Settle queue:** Orbit Guard receipt settlement and facilitator
  verify+settle share one serial queue — account sequence numbers never
  race, and replay-check → verify → mark-burned (persisted) → settle is
  atomic per payment. Decisions are reserved in the ledger (and persisted)
  before settlement is awaited, so concurrent runs cannot both pass the
  daily cap.

## Architecture

- `server.mjs` — Node server + JSON API (`/api/state`, `/api/scan`,
  `/api/agent/run`, `/api/approve`, `/api/paid/:id`, `/api/proof`)
- `src/classify.js` — agent-payment triage classifier v3 + `src/evidence.js`
  envelope evidence grader (bounded XDR parser; static bundle generated by
  `npm run build:public` so Pages grades identically) (official operation
  shapes: payment, path payment, claimable balance, Soroban invoke)
- `src/stellar.js` — official constants, docs links, x402 v2 terms builder
- `src/rpc.js` — Soroban RPC getLatestLedger/getEvents + SDK XDR decoding
- `src/policy.js` — Orbit Guard policy engine + receipt hashing
- `src/settle.js` — testnet keypair handling + real settlement + memo anchor
- `src/facilitator.js` — self-hosted x402 facilitator (verify + settle + replay guard)
- `src/auth.js` — ORBIT_TOKEN auth (timing-safe, loopback-open, fail-closed exposure)
- `src/ratelimit.js` — per-IP token buckets (read/write/paid)
- `src/state.js` — atomic persistent state (policy/ledger/approvals/replay)
- `src/queue.js` — serial settle queue shared by receipts + facilitator
- `src/control.js` — multi-agent control plane: velocity policy, kill switch, backtest, wallet risk, CCTP route planner, alerts, SDK snippet
- `scripts/settle.mjs` — one-command settlement proof
- `public/` — dashboard UI (also mirrored to `docs/` for GitHub Pages)
- `test/run.mjs` — unit tests

## Why this is not just another agent-payment demo

The field already has agent wallets that pay x402 endpoints and monitors that
watch agent payments. Orbit Lens is the missing middle: the **policy decision
and the settlement prove each other**. The same system that scores live
mainnet agent payments also gates an agent's spend (allowlist, caps, human
approval), verifies incoming exact-scheme payments with its own facilitator,
settles them on-chain, and anchors a SHA-256 receipt of every allow/deny
decision in the settlement memo. Observation, firewall and facilitator in one
auditable loop — every claim above links to a Horizon-verifiable transaction.

## Who it is for

**Primary:** agent builders self-hosting a spend gate + evidence check
before signing. **Secondary (proposed, not live):** API sellers pricing
x402 endpoints through the facilitator. **Not yet:** a hosted fleet
product. Success metric, measurable on-chain: 1 external agent gated
or 1 external payer settled — today both are zero, honestly.

Why not the alternatives: a wallet's built-in limits gate spend but
grade no counterparty evidence; a hosted facilitator settles but does
not policy-gate your agent; an explorer shows transfers but cannot
tell x402 exact shape from a DEX swap leg. Orbit Lens is the
evidence + policy layer between them — its honest limitation is
zero external traction and a mainnet contract that records policy
decisions rather than binding the payment itself.

## Known limitations

- Bound-record enforcement is server-side pre-settle, not one atomic
  contract+transfer transaction; the contract records exact terms and
  the endpoint re-reads and refuses settle on missing/mismatch when
  bound headers are sent or `ORBIT_REQUIRE_BOUND=1`. It is opt-in by
  default so external payers without a bound record are not broken.
- External payer/users = 0; settled payments are self-traffic proving
  the rail, not traction.
- Dependabot: 4 open alerts in contract Cargo.lock (stellar-xdr
  medium, soroban-env-host low, x2 crates) pinned by soroban-sdk
  25.3.2; fixing needs the soroban-sdk 26 toolchain upgrade, not a
  same-night contract change. The deployed mainnet contract is not
  rebuilt from these dev/test dependencies.

## License

MIT

## Built on official Stellar docs

| Feature | Official docs |
| --- | --- |
| Operation shapes in the classifier | https://developers.stellar.org/docs/learn/fundamentals/transactions/list-of-operations |
| Horizon scan + account lookup | https://developers.stellar.org/docs/data/apis/horizon |
| Claimable balances | https://developers.stellar.org/docs/data/apis/horizon/api-reference/resources/claimablebalances |
| Soroban RPC events | https://developers.stellar.org/docs/data/apis/rpc |
| x402 exact scheme + testnet USDC | https://developers.stellar.org/docs/build/agentic-payments/x402 |
| Built on Stellar facilitator | https://developers.stellar.org/docs/build/agentic-payments/x402/built-on-stellar |
| JavaScript SDK build/sign/submit | https://developers.stellar.org/docs/tools/sdks/client-sdks |
| Logo usage | https://stellar.org/brand-policy · https://stellar.org/brand-resources |

The Stellar logo in the UI is the official unaltered mark, shown with clear
space on white and never as the most prominent feature, per the Brand Policy
"Building on Stellar" permitted use.

"Stellar" is a trademark of the Stellar Development Foundation. All rights
reserved. This is independent software, not affiliated with, sponsored or
endorsed by the Stellar Development Foundation.

## Deep analytics, policy simulation, Soroban contract, judge dossier

- `GET /api/analytics` — derived from indexed rows only: payee concentration
  (HHI, top-1/5/10 share), payer→payee graph + repeat edges, amount
  distribution (p25/median/p75/p95/p99), evidence funnel, hour-of-day +
  burst, self-loop/round-amount anomaly signals. Pure + unit-tested
  (`src/analytics.js`), honest scope stated in the payload.
- `GET /api/policy/simulate?perCallCapUsdc=&approvalAboveUsdc=` — what-if
  over observed catalog median prices (allow / needs-approval / deny),
  fail-closed validation, cap 0 = deny-all, no payment made.
- `contracts/orbit-guard-policy/` — custom Soroban policy contract source +
  unit tests (per-agent caps, allowlist, pause/kill, nonce replay guard,
  typed errors, events), deployed on testnet
  (`CDIIQLJSNKMGSH4ZH2F33NRL3QAJF7MYFHUEZZXHHAYPFDB6ESZAWXZK`); the
  optimized no-events variant is deployed and invoked on mainnet
  (`CCK5PKUXLMPMWMKNBODSLXVBW7TWJMTUOY743B2LJNAHJGGRKMFWTC4I`, proofs
  above). Live payment enforcement (a denied payment cannot settle)
  remains the testnet multisig proof above; the mainnet contract is a
  policy-decision ledger, honestly scoped in the Judge path.
- `JUDGE-DOSSIER.md` — 5-minute verification, proof index, honest limitations.
