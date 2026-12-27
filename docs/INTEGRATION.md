# Integrate Orbit Lens in 5 minutes

Orbit Lens is the evidence-and-policy layer for agent payments on Stellar.
Two integration surfaces exist today; everything below is callable now,
with honest scope stated inline.

## 1. Buy evidence as an agent (x402, mainnet)

```bash
curl -i https://orbit-lens-paid.shocking-axolotl.workers.dev/api/paid/orbit-snapshot
# 402 + PAYMENT-REQUIRED: exact scheme, stellar:pubnet, 0.01 USDC,
# fees sponsored. Pay with any x402 exact client; replay -> 409,
# rate limit -> 429, daily settle cap -> 503 (fail-closed, never silent).
curl https://orbit-lens-paid.shocking-axolotl.workers.dev/.well-known/x402
# machine discovery: price, asset, payTo, facilitator, honest scope.
```

Price today: **0.01 USDC/call**, facilitator-sponsored fees, 25 settles/day
cap on the public demo endpoint (fee-exposure bound, not a paywall trick).
Proposed post-hackathon tiers (not live, not claimed): free evidence
grading for builders, per-call facilitator fee for sellers, policy-guard
subscription for agent fleets. External users claimed: none yet.

## 2. Gate your agent's spend (Orbit Guard)

- Mainnet policy contract `CCK5PKUXLMPMWMKNBODSLXVBW7TWJMTUOY743B2LJNAHJGGRKMFWTC4I`:
  allowlist, per-call cap, daily cap, approval threshold, pause.
  Honest scope: `authorize` records the decision and burns the nonce;
  it does not itself move USDC or bind a transfer.
- Enforcement proof is testnet multisig co-signer: agent-only payment
  rejected `op_bad_auth`, guard co-signature settles.
- Local dry-run before signing: `POST /api/control/evaluate`,
  what-if caps: `GET /api/policy/simulate`, SDK snippet: `GET /api/sdk`
  (operator-token gated when `ORBIT_TOKEN` is set).

## 3. Verify everything read-only

```bash
npm ci && npm test
node scripts/verify-mainnet.mjs   # ALLOW + settle tx on Horizon, 402 terms
node scripts/judge-smoke.mjs      # unpaid 402 + discovery status, no spend
```


## 4. Intent attestation, SDK, MCP, pricing (local upgrade, not deployed)

```bash
# Operator server (npm start), token-gated when ORBIT_TOKEN is set:
curl -X POST localhost:4177/api/intent -H 'content-type: application/json' -d '{
  "intent": {"agent":"G...","payee":"G...","amountUsdc":0.05,
             "host":"api.weather.example","resource":"/api/paid/weather",
             "nonce":"unique-0001","evidenceScore":92}}'
# -> intentId binding + decision + explainable risk + counterfactual
#    policy replay + audit-chain link. Replay of the nonce -> 409.
curl 'localhost:4177/api/pricing?callsPerDay=1000&expectedMonthlyLossUsdc=100'
curl localhost:4177/api/mcp        # MCP tool manifest, read/decision only
curl localhost:4177/api/security   # declared key separation + audit head
```

JS client: `src/client.js` (`OrbitLensClient`, fetch-injectable, never
holds keys or signs). Honest scope: these surfaces are local until the
owner approves push/deploy; external users claimed: none yet.
