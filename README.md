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

- Settlement tx: [`de19125c7ce2ef596c5fe833790ed6a2a4515f4d0bf53a247bba1c1e276733bf`](https://stellar.expert/explorer/testnet/tx/de19125c7ce2ef596c5fe833790ed6a2a4515f4d0bf53a247bba1c1e276733bf)
  — successful, ledger 6311726, memo `orbitlens:33329be4` (the Orbit Guard receipt hash).
  Earlier anchor: [`4cc4946f11910ce9057a68836ad930eb17764941eba0f05f556b267ac0d898b1`](https://stellar.expert/explorer/testnet/tx/4cc4946f11910ce9057a68836ad930eb17764941eba0f05f556b267ac0d898b1), ledger 6311715, memo `orbitlens:7159240a`
- Agent account: `GAWKHZ5EFZB2FLVW5K3B4B2TCFMPTTBFKEIBVXQGU5B6SNYA453EPYK6`
- Merchant account: `GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL`
- Machine-readable proof: [`public/proof.json`](public/proof.json), also served at `/api/proof`

## How to run (one command)

```bash
npm install   # only dependency: @stellar/stellar-sdk (settlement signing)
npm start     # open http://localhost:4177
npm test      # policy + classifier unit tests
npm run settle  # real testnet settlement: creates a fresh hackathon-only
                # keypair in .keys/ (gitignored, chmod 600), funds it via
                # friendbot, pays the merchant, anchors the receipt memo
```

No environment variables, no secrets in this repo. The testnet secret key is
generated locally by `npm run settle` and never leaves your machine.

## What is live vs simulated (honest)

- **Live:** Horizon mainnet operation scan (`/api/scan`, latest 500 ops),
  Horizon testnet ledger + account lookup, and — when a local testnet key
  exists — real testnet settlement of every ALLOW/APPROVED decision, with the
  tx hash and explorer link on the receipt.
- **Live x402 shape:** `GET /api/paid/weather` answers `402 Payment Required`
  with x402-style payment requirements (scheme, network, amount, payTo).
- **Heuristic:** Horizon does not label x402/MPP settlements. Orbit Lens scores
  signals (Soroban invoke shape, stablecoin balance change, micropayment size)
  and shows score + reasons per row. It never claims certainty.
- **Demo pricing:** catalog list prices are denominated in USDC (what an x402
  seller would charge); the on-chain testnet settlement asset is native XLM
  (0.05 XLM per allowed call) so judges can verify it without a trustline.
  The static GitHub Pages demo runs the scan + policy gate client-side and
  shows the anchored proof; live settlement needs the local server + key.
- **Not yet:** facilitator-mediated x402 settlement with a real USDC trustline,
  persistent indexer with history/charts, facilitator allowlist learned from
  observed settlements.

## Architecture

- `server.mjs` — Node server + JSON API (`/api/state`, `/api/scan`,
  `/api/agent/run`, `/api/approve`, `/api/paid/:id`, `/api/proof`)
- `src/classify.js` — agent-payment heuristic classifier + aggregation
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
