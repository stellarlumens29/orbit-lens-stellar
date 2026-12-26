# Orbit Guard Policy (Soroban)

Custom Soroban enforcement contract for Orbit Lens: per-agent per-call cap,
daily cap, approval threshold, payee allowlist, pause + kill switch, nonce
replay guard, typed errors, events. Cap 0 = deny-all. `authorize` records
spend only on ALLOW; every DENY panics before state changes.

**Honest status:** source + unit tests in this repo. The live hackathon
enforcement proof remains the classic multisig threshold proof
(`public/enforcement-proof.json`, agent-only payment rejected `op_bad_auth`
on testnet, guard co-sign settles) because the build VM has no Rust
toolchain and the repo token cannot push workflow files. Build/deploy on
any machine with Rust + Stellar CLI, or copy `ci.yml` to
`.github/workflows/soroban.yml` in the GitHub web UI for free CI:

```bash
rustup target add wasm32v1-none
cargo test
stellar contract build
stellar contract deploy --wasm target/wasm32v1-none/release/orbit_guard_policy.wasm --network testnet --source <funded-testnet-key>
```
