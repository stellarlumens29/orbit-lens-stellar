# Integrate Orbit Lens in 5 minutes

Orbit Lens is the evidence-and-policy layer for agent payments on Stellar.
Two integration surfaces exist today; the paid endpoint is callable now,
operator surfaces are self-hosted (`npm start`), and worker discovery
(`/.well-known/x402` + `/openapi.json`) is live since the 27 Dec 2026
worker redeploy (verified 200).

## 1. Buy evidence as an agent (x402, mainnet)

```bash
curl -i https://orbit-lens-paid.shocking-axolotl.workers.dev/api/paid/orbit-snapshot
# 402 + PAYMENT-REQUIRED: exact scheme, stellar:pubnet, 0.01 USDC,
# fees sponsored. Pay with any x402 exact client; replay -> 409,
# rate limit -> 429, daily settle cap -> 503 (fail-closed, never silent).
# discovery (live since 27 Dec 2026 redeploy):
curl https://orbit-lens-paid.shocking-axolotl.workers.dev/.well-known/x402
# check live status without spending: node scripts/judge-smoke.mjs
```

Price today: **0.01 USDC/call**, facilitator-sponsored fees, 25 settles/day
cap on the public demo endpoint (fee-exposure bound, not a paywall trick).
Proposed post-hackathon tiers (not live, not claimed): free evidence
grading for builders, per-call facilitator fee for sellers, policy-guard
subscription for agent fleets. External users claimed: none yet.

## 2. Gate your agent's spend (Orbit Guard)

- Mainnet payment-bound policy contract v3 (29 Dec 2026, distinct cold admin + hot facilitator) `CCFXBVBFVSDC7F56SNNH574JNYM2HCLLU52XUZSJ2QZ3G46GZS3P4LZ7`:
  allowlist, per-call cap, daily cap, approval threshold, pause,
  `authorize_bound`/`get_bound` exact payee+amount+asset+expiry+intent-hash.
  Honest scope: bound terms are recorded on-chain; the contract does
  not itself move USDC and settlement is not yet forced through them.
- Enforcement proof is testnet multisig co-signer: agent-only payment
  rejected `op_bad_auth`, guard co-signature settles.
- Local dry-run before signing: `POST /api/control/evaluate`,
  what-if caps: `GET /api/policy/simulate`, SDK snippet: `GET /api/sdk`
  (operator-token gated when `ORBIT_TOKEN` is set).

## 3. Verify everything read-only

```bash
npm ci && npm test
node scripts/verify-mainnet.mjs   # v3 bound ALLOW/APPROVED + settle tx on Horizon, 402 terms
node scripts/judge-smoke.mjs      # unpaid 402 + discovery status, no spend
```


## 4. Intent attestation, SDK, MCP, pricing (pushed; self-hosted operator surfaces)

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
ORBIT_GUARD_URL=http://127.0.0.1:4177 node src/mcp-server.mjs  # stdio MCP server, JSON-RPC tools/list + tools/call
curl localhost:4177/api/security   # declared key separation + audit head
```

JS client: `src/client.js` (`OrbitLensClient`, fetch-injectable, never
holds user keys or signs). Install as a git dependency
(`npm i github:stellarlumens29/orbit-lens-stellar`) or clone-and-import;
the npm package is not published and there is no hosted MCP endpoint (stdio server runs locally)
(the manifest is for your framework to register). Honest scope:
operator surfaces are self-hosted, worker discovery is live since the 27 Dec 2026 redeploy;
external users claimed: none yet.
