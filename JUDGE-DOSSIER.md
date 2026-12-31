# Orbit Lens — Judge Dossier (Stellar Hacks: Full Orbit)

> **Orbit Lens is the evidence-and-policy layer for agent payments on Stellar: it grades live x402/MPP-shaped payments check by check, gates an agent's spend behind allowlists, caps and human approval, and settles exact-scheme USDC payments on mainnet through its own facilitator — with a receipt for every local guard decision (mainnet contract records ALLOW/APPROVED only).**

Live: https://stellarlumens29.github.io/orbit-lens-stellar/ ·
Video: https://youtu.be/9x4sND7yZzg ·
Repo: https://github.com/stellarlumens29/orbit-lens-stellar

## Verify in 60 seconds (read-only, no keys, nothing spent)
```bash
node scripts/verify-mainnet.mjs   # v3 bound ALLOW/APPROVED + settle txs on Horizon mainnet, 402 terms live
curl -i https://orbit-lens-paid.shocking-axolotl.workers.dev/api/paid/orbit-snapshot  # 402 pubnet USDC terms
```
Then open the live demo and run the 30-second judge tour, or eyeball the
mainnet contract:
https://stellar.expert/explorer/public/contract/CCFXBVBFVSDC7F56SNNH574JNYM2HCLLU52XUZSJ2QZ3G46GZS3P4LZ7 (v3 payment-bound, 29 Dec 2026: distinct cold admin, hot facilitator; v2 CBFOJAVP…CRUSQ and v1 CCK5PKUX…FWTC4I are history)
Honest scope up front: mainnet `authorize_bound` records the exact
payee+amount+asset+expiry+intent-hash terms on-chain (`get_bound`
verified); it does not itself move USDC and settlement is not yet
forced through the bound record — payment enforcement (denied cannot
settle, `op_bad_auth`) is proven on testnet via the multisig
co-signer, and mainnet USDC settlement is proven via the facilitator.

## Traction, honestly
No external users or customers are claimed. The public paid endpoint is
live and callable by anyone (402 unpaid); its settled payments were
our own agent (latest 28 Dec 2026 via rotated facilitator, tx 25c521fc…) — self-traffic proving the rail, not adoption. The
indexer measured the market instead of inflating it: 233,154 mainnet
operations seen cumulative, tier counts over 12,478 retained rows —
211 envelopes graded (0 verified, 1 strong $20.00 92/100, 210
counter-evidence demotions) + 46 triage counter-evidence, 2,267
possible, 1 catalog payee (snapshot 26 Dec 2026 02:35 UTC). Rare
agent-payment traffic is the wedge: evidence grading first, then the
policy gate and facilitator on the same loop. Full table in README.

## Verify deeper in 5 minutes (local)
```bash
npm ci && npm test        # full suite incl. classifier F1 gate + audit regressions
npm start                      # http://localhost:4177
curl localhost:4177/api/analytics
curl "localhost:4177/api/policy/simulate?perCallCapUsdc=0.5&approvalAboveUsdc=0.25"
curl localhost:4177/api/eval   # classifier precision/recall/F1 on 34 golden fixtures (incl. adversarial issuer/network/boundary cases)
npm run enforcement            # multisig: agent-only payment rejected on-chain, co-sign settles
npm run x402-selftest          # own facilitator: forged signature rejected, real payment settles
npm run demo:intent            # OFFLINE: intent attestation + counterfactual + audit + pricing, no keys
```

## Proof index (all machine-readable in public/)
- enforcement-proof.json — guard co-signer required; DENY cannot settle (op_bad_auth), ALLOW settles, receipt in memo
- facilitator-proof.json — self-hosted x402 facilitator verify+settle, forged rejected
- x402-proof.json — paid Stellar official x402 demo endpoint, exact scheme USDC
- indexer-proof.json — persistent mainnet Horizon indexer snapshot 26 Dec 2026 02:35 UTC (233,154 ops seen cumulative; 12,478 retained; 211 envelopes graded = 0 verified / 1 strong / 210 counter-evidence demotions, +46 triage counter-evidence, 2,267 possible, 1 catalog payee; denominators in file)
- soroban-proof-mainnet-v3.json — Orbit Guard v3 PAYMENT-BOUND MAINNET CCFXBVBFVSDC7F56SNNH574JNYM2HCLLU52XUZSJ2QZ3G46GZS3P4LZ7, wasm 10,413 B sha256 41b0defb…, upload 7deb35ff, authorize_bound ALLOW 7ca8eec1 exact terms + get_bound verified, APPROVED 7ae978e4, deny #14/#15/#5/#6/#10/#11 simulations, decision_count 2, distinct cold admin + hot facilitator (facilitator pooling refunded)
- soroban-proof-mainnet-v2.json — Orbit Guard v2 (history) MAINNET CBFOJAVPJ4NZCBSLOHRQE475JMCEK25TY7BKF7XP7ANVMXGIEDCKRUSQ, ALLOW 5109263c, APPROVED 56dbac12
- paid-endpoint-proof.json — public mainnet paid endpoint (Cloudflare Worker, Durable Object atomic replay/cap/rate guard live 27 Dec 2026, fails closed 503 without the DO binding): 402 unpaid, latest 0.01 USDC settle tx 25c521fc42e1e1ee3c157a33b8273230ad4f85ed47ff9320c28ead2c05eae700 via rotated facilitator (28 Dec 2026), forged rejected, replay 409; first settle c1b92314 is history
- proof.json / usdc-proof.json — anchored-receipt settlement + USDC trustline/DEX buy
- /api/bundle?tx= — indexer row + catalog + independent Horizon verification + retention checkpoint + eval in one bundle
- /api/analytics — concentration (HHI/top shares), payer-payee graph, amount distribution, evidence funnel, temporal + anomaly signals, all derived from indexed rows
- usdc-mainnet-proof.json — x402 exact-scheme USDC settlement on Stellar MAINNET: agent DEX-bought 0.10 Circle USDC (0.8628128 XLM, tx 0be48c2d), paid merchant 0.05 USDC twice via Orbit's own facilitator (settle txs af762e7d + 4f17c372, fee 0.0012104 XLM each), forged PAYMENT-SIGNATURE rejected, replay rejected, merchant holds 0.10 mainnet USDC, total outlay 2.4651736 XLM
- soroban-proof-mainnet.json — Orbit Guard v1 (history) optimized variant DEPLOYED + INVOKED Stellar MAINNET CCK5PKUXLMPMWMKNBODSLXVBW7TWJMTUOY743B2LJNAHJGGRKMFWTC4I (https://stellar.expert/explorer/public/contract/CCK5PKUXLMPMWMKNBODSLXVBW7TWJMTUOY743B2LJNAHJGGRKMFWTC4I), allow tx 55be1c69, needs-approval #11 records nothing, authorize_approved tx 24c796bd, deny over-cap Error(Contract,#6), deny stranger Error(Contract,#5), upload fee charged 11.1018135 XLM
- contracts/orbit-guard-policy — custom Soroban policy contract DEPLOYED testnet CDIIQLJSNKMGSH4ZH2F33NRL3QAJF7MYFHUEZZXHHAYPFDB6ESZAWXZK, fixed revision, allow tx ba6c4354, needs-approval #11 records nothing, authorize_approved tx d66b280e, deny over-cap Error(Contract,#6), deny stranger Error(Contract,#5), proof public/soroban-proof.json

## Why this is deep, not a demo shell
Observe: persistent indexer with paging cursor, dedupe, evidence-graded
envelope decoding, verifiable prune hash-chain, IndexedDB static mode.
Guard: per-agent velocity caps, allow/deny lists, active hours, expiry,
evidence floor (fail-closed), kill switch, backtest against real indexed
payments, what-if policy simulation over observed catalog prices.
Facilitate: own x402 facilitator with simulation, auth-entry validation,
canonical replay fingerprint, serial settle queue.
Receipt: SHA-256 canonical receipt hash anchored in tx memo, independent
settlement verification against Horizon (issuer-verified leg, exact payee/amount).

## Upgrade surfaces (pushed; worker discovery live, operator surfaces self-hosted)
Payment Intent Attestation + counterfactual policy replay
(`POST /api/intent`: hash-bound agent/payee/amount/resource/expiry/
nonce, explainable risk, smallest flipping policy change, one-shot
nonce + persisted audit chain — simulation, not a signature, moves
no USDC), key-separation guard + tamper-evident audit chain
(`GET /api/security`, `ORBIT_REQUIRE_KEY_SEPARATION=1` fails startup
on role-key reuse), zero-dependency SDK + MCP decision/read manifest
+ transparent pricing model (`src/client.js`, `GET /api/mcp`,
`GET /api/pricing`, `examples/agent-integration.mjs`). Full map:
`docs/API.md`; threat model + known limitations: `SECURITY.md`.
Worker discovery (`/.well-known/x402`) and `/openapi.json` are live since the
27 Dec 2026 redeploy (verified 200); intent/SDK/MCP/pricing operator
surfaces are pushed and self-hosted (`npm start`), not hosted. External
users claimed remain: none yet.

## Honest limitations
Classifier grades protocol shape, not agent intent. No external users
or customers yet (see Traction); every settled payment so far is our
own agent proving the rails. The Orbit Guard v2 policy
contract (distinct cold admin ≠ hot facilitator) and x402/USDC settlement are both deployed/proven on Stellar
mainnet (soroban-proof-mainnet-v2.json + usdc-mainnet-proof.json), and the paid endpoint is public on mainnet at
https://orbit-lens-paid.shocking-axolotl.workers.dev/api/paid/orbit-snapshot (402 pubnet terms, 0.01 USDC payment verified+settled by Orbit's
facilitator, latest settle tx 25c521fc42e1e1ee3c157a33b8273230ad4f85ed47ff9320c28ead2c05eae700 (28 Dec 2026, rotated facilitator), forged rejected, replay rejected 409,
proof paid-endpoint-proof.json). Competitors with mainnet wallets (Veil) and deeper dossiers
(Stellar Policy Pay) remain ahead on those axes; Orbit Lens leads on the
combined observe+guard+facilitate+receipt loop with measured evidence.

Worker parity 31 Dec 2026: live endpoint redeployed from current source (build `bound-enforcement-v1`, `/health` reports `boundEnforcement: opt-in-header`), judge smoke + link check 40/40 pass read-only.
