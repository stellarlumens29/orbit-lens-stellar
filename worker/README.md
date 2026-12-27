# Orbit Lens public paid endpoint (Cloudflare Worker)

Live: https://orbit-lens-paid.shocking-axolotl.workers.dev/api/paid/orbit-snapshot

x402 exact scheme on Stellar mainnet (`stellar:pubnet`), price 0.01 USDC
(Circle issuer `GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN`,
SEP-41 SAC `CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75`),
payTo merchant `GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL`.

- GET without payment -> `402` + `PAYMENT-REQUIRED` header (pubnet terms)
- GET with valid `PAYMENT-SIGNATURE` -> facilitator verify + settle on
  mainnet (fees sponsored) -> `200` + `PAYMENT-RESPONSE`
- Forged payload -> rejected; replayed payload -> `409` (fingerprint of
  the signed auth material only, reserved before verify, burned before
  settle)
- Per-IP rate limit and a daily settle cap bound facilitator fee exposure
  (the facilitator account holds a small XLM balance by design)
- Replay/cap/rate claims are atomic via the `ORBIT_GUARD` Durable Object
  (`worker/src/guard.js`, unit-tested; binding + sqlite migration in
  `scripts/deploy-paid-worker.py`, deployed live 27 Dec 2026). The DO
  binding is **required**: KV get-check-put is not atomic, so without
  the binding the worker fails closed as `503` instead of downgrading
  to racy KV checks. The on-chain Soroban auth nonce is the backstop
  against a second settlement. Guard storage failures fail closed
  as `503`.

Proven end to end 26 Dec 2026: settle tx
`c1b923143c76b0f9a09bb13c5aded43781b442130513cb070dbe633f412e7bc8`,
proof `../public/paid-endpoint-proof.json`, reproduce with
`node scripts/pay-public-endpoint.mjs` (hard budget guard).

## Build + deploy

```bash
npx esbuild worker/src/index.js --bundle --minify --format=esm \
  --platform=node --target=node22 --outfile=worker/dist/index.js
python3 scripts/deploy-paid-worker.py
```

`platform=node` + the Worker's `nodejs_compat` flag is required: the
neutral/browser bundle fails facilitator verify inside Workers.
`FACILITATOR_SECRET` lives only in the Cloudflare secret store (uploaded
by the deploy script straight from the gitignored local keys file, never
printed or committed). Replay/rate-limit state lives only in the
`ORBIT_GUARD` Durable Object; there is no KV fallback.
