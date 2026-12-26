# Orbit Guard Policy (Soroban)

Custom Soroban enforcement contract for Orbit Lens: per-agent per-call cap,
daily cap, approval threshold, payee allowlist, pause + kill switch, nonce
replay guard, typed errors, events. Cap 0 = deny-all. `authorize` records
spend only at/below the approval threshold; above it, `authorize` errors
`NeedsApproval` and records nothing, and only `authorize_approved`
(admin + agent auth) records the spend. Every DENY errors before state
changes.

**Honest status:** a previous revision is deployed on testnet
(`public/soroban-proof.json`: allow + over-cap/stranger denials). The
26 Dec audit revision in this repo (approval path records nothing until
human-approved, TTL extension, allowlist cap/dedupe, self-payment deny)
has **not** been redeployed yet — redeploy + re-init before relying on
the approval semantics on-chain. The classic multisig threshold proof
(`public/enforcement-proof.json`, agent-only payment rejected `op_bad_auth`
on testnet, guard co-sign settles) remains the live enforcement proof.
Build/deploy on any machine with Rust + Stellar CLI, or copy `ci.yml` to
`.github/workflows/soroban.yml` in the GitHub web UI for free CI.
Deploy and `init` in immediate succession and verify the admin: until
`init` runs, anyone could initialise a fresh deployment as themselves.

```bash
rustup target add wasm32v1-none
cargo test
stellar contract build
stellar contract deploy --wasm target/wasm32v1-none/release/orbit_guard_policy.wasm --network testnet --source <funded-testnet-key>
```
