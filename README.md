# Orbit Lens — Agent Payments Observatory for Stellar

Built for **Stellar Hacks: Full Orbit** by [@stellarlumens29](https://github.com/stellarlumens29).

Public trackers don't cover x402 and MPP agent payments on Stellar yet — the
hackathon's own Ideas page says so. Orbit Lens indexes live Stellar operations
from Horizon, scores likely agent payments with transparent heuristics, and
pairs the observatory with **Orbit Guard**, a policy firewall for agent
spending (allowlist, per-call cap, daily cap, human approval threshold,
receipts for every decision). Allowed payments **settle for real on Stellar
testnet**, with the receipt hash anchored in the transaction memo.

**Live demo:** https://stellarlumens29.github.io/orbit-lens-stellar/

## Proof it runs on Stellar (testnet)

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
- **Testnet USDC setup:** agent + merchant USDC trustlines and a 1 USDC
  path-payment buy (XLM → USDC on the testnet DEX) —
  [`public/usdc-proof.json`](public/usdc-proof.json)

## How to run (one command)

```bash
npm install   # only dependency: @stellar/stellar-sdk (settlement signing)
npm start     # open http://localhost:4177
npm test      # policy + classifier unit tests
npm run usdc    # USDC trustlines + buy 1 testnet USDC via path payment
npm run x402-pay # pay Stellar's official x402 demo (0.01 testnet USDC, capped)
npm run settle  # real testnet settlement: creates a fresh hackathon-only
                # keypair in .keys/ (gitignored, chmod 600), funds it via
                # friendbot, pays the merchant, anchors the receipt memo
```

No environment variables, no secrets in this repo. The testnet secret key is
generated locally by `npm run settle` and never leaves your machine.

## What is live vs simulated (honest)

- **Live:** Horizon mainnet operation scan (`/api/scan`, latest 500 ops),
  Horizon testnet ledger + account lookup, Soroban RPC `getLatestLedger` +
  `getEvents` on the testnet USDC SEP-41 contract (`/api/rpc/events`, decoded
  with the official SDK), and — when a local testnet key exists — real
  testnet settlement of every ALLOW/APPROVED decision, with the tx hash and
  explorer link on the receipt.
- **Live x402:** `GET /api/paid/weather` answers `402` with x402 v2 terms
  base64-encoded in the `PAYMENT-REQUIRED` header (exact scheme,
  `stellar:testnet`, SEP-41 USDC contract, base-unit amount), per the
  official Stellar x402 docs. `npm run x402-pay` pays Stellar's official
  demo endpoint for real (proof above). This demo server does **not**
  facilitator-verify incoming `PAYMENT-SIGNATURE` retries — that needs a
  Built on Stellar facilitator API key and is not claimed.
- **Heuristic:** Horizon does not label x402/MPP settlements. Orbit Lens scores
  signals (Soroban invoke shape, stablecoin balance change, micropayment size)
  and shows score + reasons per row. It never claims certainty.
- **Demo pricing:** catalog list prices are denominated in USDC (what an x402
  seller would charge); Orbit Guard's anchored receipt settlement is native
  XLM (0.05 XLM per allowed call), while the x402 proof above settled real
  testnet USDC through a facilitator. The static GitHub Pages demo runs the
  scan + policy gate + RPC read client-side and shows the anchored proofs;
  live settlement needs the local server + key.
- **Not yet:** facilitator verification of payments *to* this server,
  persistent indexer with history/charts, facilitator allowlist learned from
  observed settlements.

## Architecture

- `server.mjs` — Node server + JSON API (`/api/state`, `/api/scan`,
  `/api/agent/run`, `/api/approve`, `/api/paid/:id`, `/api/proof`)
- `src/classify.js` — agent-payment heuristic classifier (official operation
  shapes: payment, path payment, claimable balance, Soroban invoke)
- `src/stellar.js` — official constants, docs links, x402 v2 terms builder
- `src/rpc.js` — Soroban RPC getLatestLedger/getEvents + SDK XDR decoding
- `src/policy.js` — Orbit Guard policy engine + receipt hashing
- `src/settle.js` — testnet keypair handling + real settlement + memo anchor
- `scripts/settle.mjs` — one-command settlement proof
- `public/` — dashboard UI (also mirrored to `docs/` for GitHub Pages)
- `test/run.mjs` — unit tests

## Who it is for

Agent builders who need to see what agents actually pay on Stellar, API sellers
pricing x402 endpoints, and anyone giving an agent a wallet who wants limits
and receipts before the first stroop moves.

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
