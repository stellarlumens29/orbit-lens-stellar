# Orbit Lens — Judge Dossier (Stellar Hacks: Full Orbit)

One screen that observes, guards, facilitates and receipts x402/MPP agent
payments on Stellar. Live: https://stellarlumens29.github.io/orbit-lens-stellar/
Repo: https://github.com/stellarlumens29/orbit-lens-stellar

## Verify in 5 minutes
```bash
npm install && npm test        # full suite incl. classifier F1 gate + audit regressions
npm start                      # http://localhost:4177
curl localhost:4177/api/analytics
curl "localhost:4177/api/policy/simulate?perCallCapUsdc=0.5&approvalAboveUsdc=0.25"
curl localhost:4177/api/eval   # classifier precision/recall/F1 on 22 golden fixtures
npm run enforcement            # multisig: agent-only payment rejected on-chain, co-sign settles
npm run x402-selftest          # own facilitator: forged signature rejected, real payment settles
```

## Proof index (all machine-readable in public/)
- enforcement-proof.json — guard co-signer required; DENY cannot settle (op_bad_auth), ALLOW settles, receipt in memo
- facilitator-proof.json — self-hosted x402 facilitator verify+settle, forged rejected
- x402-proof.json — paid Stellar official x402 demo endpoint, exact scheme USDC
- indexer-proof.json — persistent mainnet Horizon indexer (200k+ ops, 169 payees at last sync)
- proof.json / usdc-proof.json — anchored-receipt settlement + USDC trustline/DEX buy
- /api/bundle?tx= — indexer row + catalog + independent Horizon verification + retention checkpoint + eval in one bundle
- /api/analytics — concentration (HHI/top shares), payer-payee graph, amount distribution, evidence funnel, temporal + anomaly signals, all derived from indexed rows
- usdc-mainnet-proof.json — x402 exact-scheme USDC settlement on Stellar MAINNET: agent DEX-bought 0.10 Circle USDC (0.8628128 XLM, tx 0be48c2d), paid merchant 0.05 USDC twice via Orbit's own facilitator (settle txs af762e7d + 4f17c372, fee 0.0012104 XLM each), forged PAYMENT-SIGNATURE rejected, replay rejected, merchant holds 0.10 mainnet USDC, total outlay 2.4651736 XLM
- soroban-proof-mainnet.json — Orbit Guard optimized variant DEPLOYED + INVOKED Stellar MAINNET CCK5PKUXLMPMWMKNBODSLXVBW7TWJMTUOY743B2LJNAHJGGRKMFWTC4I (https://stellar.expert/explorer/public/contract/CCK5PKUXLMPMWMKNBODSLXVBW7TWJMTUOY743B2LJNAHJGGRKMFWTC4I), allow tx 55be1c69, needs-approval #11 records nothing, authorize_approved tx 24c796bd, deny over-cap Error(Contract,#6), deny stranger Error(Contract,#5), upload fee charged 11.1018135 XLM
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

## Honest limitations
Classifier grades protocol shape, not agent intent. The Orbit Guard policy
contract and x402/USDC settlement are both deployed/proven on Stellar
mainnet (soroban-proof-mainnet.json + usdc-mainnet-proof.json, optimized
no-events contract variant), and the paid endpoint is public on mainnet at
https://orbit-lens-paid.shocking-axolotl.workers.dev/api/paid/orbit-snapshot (402 pubnet terms, 0.01 USDC payment verified+settled by Orbit's
facilitator, settle tx c1b923143c76b0f9a09bb13c5aded43781b442130513cb070dbe633f412e7bc8, forged rejected, replay rejected 409,
proof paid-endpoint-proof.json). Competitors with mainnet wallets (Veil) and deeper dossiers
(Stellar Policy Pay) remain ahead on those axes; Orbit Lens leads on the
combined observe+guard+facilitate+receipt loop with measured evidence.
