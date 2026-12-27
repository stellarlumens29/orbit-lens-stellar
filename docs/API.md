# Orbit Lens API — what is live, what is local

Two surfaces. Do not confuse them: the **public Worker** is live on
Stellar mainnet today; the **operator server** (`npm start`,
`127.0.0.1:4177`) is local code, including the newest upgrade
surfaces, which are pushed in this repo and self-hosted — the public
Worker/Pages site do not serve them.

## Public Worker (live, mainnet)

Base: `https://orbit-lens-paid.shocking-axolotl.workers.dev`

| Route | Behaviour |
| --- | --- |
| `GET /api/paid/orbit-snapshot` | Unpaid: `402` + `stellar:pubnet` USDC terms (0.01 USDC). Valid `PAYMENT-SIGNATURE`: verified + settled on mainnet, then `200`. Forged: rejected. Replay: `409`. |
| `GET /.well-known/x402` | x402 discovery manifest (price, asset, payTo, facilitator, honest scope). Live since 27 Dec 2026 worker redeploy (verified 200); re-check with `node scripts/judge-smoke.mjs`. |
| `GET /openapi.json` | Same discovery in OpenAPI 3.1 shape, live since 27 Dec 2026 redeploy (verified 200). |

Replay / daily-cap / rate-limit state is atomic in a Durable Object;
without the binding the worker fails closed `503`.

## Operator server (local, `npm start`)

Public reads (observatory): `/api/health`, `/api/proof`,
`/api/catalog`, `/api/scan`, `/api/evidence`, `/api/analytics`,
`/api/eval`, `/api/indexer`, `/api/history`, `/api/export`,
`/api/bundle`, `/api/verify`, `/api/account`, `/api/wallet`,
`/api/horizon`, `/api/rpc/events`, `/api/route`,
`/api/policy/simulate`, `/api/docs`, `/api/pricing`, `/api/mcp`,
`/api/security`.

Operator-gated when `ORBIT_TOKEN` is set (Bearer or `X-Orbit-Token`):
`POST /api/policy`, `POST /api/agent/run`, `POST /api/approve`,
`POST /api/indexer/sync`, `POST /api/control/agents`,
`POST /api/control/evaluate`, `POST /api/intent`,
`GET /api/state`, `GET /api/control`, `GET /api/alerts/preview`,
`GET /api/sdk`, `GET /api/backtest`.

Paid locally (testnet terms by design, so a laptop never silently
spends real funds): `GET /api/paid/weather` and siblings under
`/api/paid/` — 402 terms, own facilitator verifies + settles.

### Upgrade surfaces (pushed, self-hosted; not on the public Worker/site)

- `POST /api/intent` — payment-intent attestation: hash-bound intent
  (agent, payee, amount, asset, network, host, resource, category,
  nonce, evidence score, expiry), explainable risk factors,
  counterfactual policy replay with the smallest flipping change,
  one-shot nonce (replay `409`), audit-chain link. Simulation only:
  moves no funds, hash binding is not a signature.
- `GET /api/pricing?callsPerDay=1000&expectedMonthlyLossUsdc=100` —
  transparent unit-economics model at the live 0.01 USDC/call price;
  proposed tiers labelled proposed; external users claimed: none yet.
- `GET /api/mcp` — MCP-shaped decision/read tool manifest (no
  signing, no custody). JS client: `src/client.js`, runnable example:
  `examples/agent-integration.mjs`.
- `GET /api/security` — declared key-separation posture + audit-chain
  verification head. Undeclared roles are unknown, not proven
  separate; live key rotation still needs the owner (see
  `SECURITY.md`).

Offline, no keys, nothing spent: `npm run demo:intent`,
`npm run eval` (classifier golden fixtures + Wilson intervals),
`npm test`.
