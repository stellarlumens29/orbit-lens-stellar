# Orbit Guard wasm size optimization (26 Dec 2026)

Original contract in `../orbit-guard-policy` untouched. This folder is the
optimized variant. The no-events wasm was deployed and invoked on Stellar
mainnet 26 Dec 2026 at contract
CCK5PKUXLMPMWMKNBODSLXVBW7TWJMTUOY743B2LJNAHJGGRKMFWTC4I
(upload fee charged 11.1018135 XLM; proof
`../../public/soroban-proof-mainnet.json`, deploy script
`../../scripts/soroban-deploy-mainnet.mjs`). Upload fees in the table below
are the earlier `simulateTransaction` estimates against mainnet RPC
`https://mainnet.sorobanrpc.com`.

## Results (simulated upload minResourceFee, mainnet, 26 Dec 2026)

| variant | wasm bytes | upload fee |
|---|---|---|
| original | 21,800 | 33.9547879 XLM |
| original + wasm-opt -Oz only | 12,528 | 19.5034631 XLM |
| optimized, no events | 7,193 | 12.7672946 XLM |
| optimized, events preserved | 8,481 | 15.0841105 XLM |

Upload fee is dominated by wasm instruction/function count metering
(19.4M metered instructions for the original), not just byte rent:
padding +10KB custom section only added 1.94 XLM.

## What changed vs original (src/lib.rs = no-events variant)

- Doc comments removed (they are embedded in contractspecv0).
- Events removed in no-events variant (`lib-micro-events.rs` keeps all
  four: policy_set, paused, agent_killed, authorized; +2.32 XLM upload).
- Storage keys: DataKey enum replaced by int keys `(u32, Address, u64)`
  persistent / `u32` instance. Storage layout differs from original:
  fresh deploy only, not an in-place upgrade of the testnet instance.
- Storage values unified to i128 (paused, decision count, nonce marker).
- Shared #[inline(never)] storage helpers, Policy Clone derive removed,
  redundant checks removed (per_call_cap==0 subsumed by amount>cap since
  amount>0; daily cap check rewritten amount > daily_cap - spent).
- Cargo: opt-level "s", overflow-checks = false.
- Build: `-Z build-std=core,alloc` + panic=immediate-abort +
  location-detail=none (RUSTC_BOOTSTRAP=1 on stable), target-feature
  +bulk-memory (accepted by mainnet simulation validation).
- Post: wasm-opt -Oz (binaryen 134, in ./tools) with bulk-memory,
  sign-ext, mutable-globals enabled. contractspecv0 preserved.

External interface unchanged: same 9 functions, Policy struct fields,
Error codes 1-12, same check order in authorize_inner. Spec no longer
contains DataKey type or doc strings.

## Reproduce

```sh
export PATH="$HOME/.cargo/bin:$PATH"
rustup component add rust-src   # once
npm install --no-save --prefix ./tools binaryen@134.0.0   # once, wasm-opt
CARGO_PROFILE_RELEASE_OPT_LEVEL=s RUSTC_BOOTSTRAP=1 \
RUSTFLAGS="-Zunstable-options -Cpanic=immediate-abort -Zlocation-detail=none -Ctarget-feature=+bulk-memory" \
cargo build --release --target wasm32v1-none -Z build-std=core,alloc
tools/node_modules/.bin/wasm-opt -Oz --enable-bulk-memory \
  --enable-sign-ext --enable-mutable-globals \
  target/wasm32v1-none/release/orbit_guard_policy.wasm \
  -o orbit-guard-policy-opt-noevents.wasm
cargo test   # 3 original tests, both variants pass
node simulate-upload.cjs orbit-guard-policy-opt-noevents.wasm
```

Final wasms:
- `orbit-guard-policy-opt-noevents.wasm` 7,193 B
  sha256 cd8e4f7772f37a57e6ce99aa79268bbd596b7dccc1ebdabb7faf276a7163a2f9
- `orbit-guard-policy-opt-events.wasm` 8,481 B
  sha256 71ff927e57dade4064ae15e16abb2693fb09afd614b9b2efa0ec8a976683f291

## Dead ends measured (do not retry)

- Allowlist as per-payee map entries + split Caps struct: 10,256 B /
  18.00 XLM (worse; extra DataKey variants + struct conversions).
- Policy stored as tuple: 9,025 B / 15.74 XLM (worse; third conversion).
- experimental_spec_shaking_v2: 9,419 B / 16.09 XLM (worse).
- Symbol tuple keys: 8,344 B / 14.68 XLM (int keys better).
- Extra target features (multivalue/reference-types/tail-call) with
  opt-level s: simulation InvalidAction. Bulk-memory alone is safe.
