# Enforcement matrix — what is enforced, where, and what is not

| Mode | Trigger | Behaviour | Who it protects |
| --- | --- | --- | --- |
| Unbound (default public) | no bound headers, `ORBIT_REQUIRE_BOUND` unset | x402 exact USDC settle; forged rejected; replay 409; daily cap + rate limit atomic in Durable Object | existing external payers keep working |
| Bound opt-in | `x-orbit-bound-nonce` header sent | server re-reads `get_bound(agent, nonce)` on mainnet pre-settle; missing / payee / amount / asset / expiry / intent-hash mismatch refuses settle and does **not** burn the payload, so the agent can `authorize_bound` then retry | agents who bound exact terms on-chain |
| Bound required | `ORBIT_REQUIRE_BOUND=1` | same check mandatory for every settle; fail-closed | operators who want no unbound settle at all |

Health parity: `GET /health` reports `build` + `boundEnforcement`
(`opt-in-header` or `required`); `node scripts/judge-smoke.mjs`
fails if either drifts. Unit proof: `node test/bound-enforcement.mjs`
(missing/mismatch/agent-mismatch/RPC-down → settle never called,
payload unburned; exact record settles; unbound unchanged).

## Threat model, honestly

- Enforced: a bound payment cannot settle on different terms through
  this facilitator; the check runs after verify (payer known, must
  equal bound agent) and before replay-burn/settle.
- Not enforced: settlement is **not** one atomic contract+transfer
  transaction. The Guard v3 contract records exact terms and does
  not itself move USDC; a different facilitator with its own key
  could ignore `get_bound`. Closing that needs a contract that
  moves funds itself (mainnet redeploy + audit), deliberately not
  rushed before the deadline.
- Testnet multisig co-signer remains the on-chain denied-cannot-settle
  proof (`op_bad_auth`); it is labelled testnet everywhere.
