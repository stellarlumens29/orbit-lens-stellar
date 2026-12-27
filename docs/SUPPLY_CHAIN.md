# Supply chain — Orbit Lens

Honest status as of 27 Dec 2026: the contract below is enforced
locally by `scripts/check-supply-chain.mjs` (wired into `npm test`),
but **CI is not yet active on GitHub**. The automation token used to
push this repo has no `workflow` scope, so `.github/workflows/` files
cannot be pushed from here. The prepared workflow lives at
`docs/workflows/ci.yml`; activation is a one-time owner step (below).
Until then there is no green CI badge to claim, and none is claimed.

## What is enforced today (offline checker, in `npm test`)

- Every runtime dependency and override in `package.json` is
  exact-pinned (`@stellar/stellar-sdk`, `@x402/fetch`,
  `@x402/stellar`, axios override) — no `^`/`~` ranges.
- `package-lock.json` (lockfileVersion 3, 45 packages): every entry
  resolves to `https://registry.npmjs.org/` with a `sha512-`
  integrity hash; no git/file/link dependencies.
- `npm ci` installs exactly that tree; the package is `private`, so
  an accidental `npm publish` is refused.
- Prepared CI contract: checkout SHA-pinned
  (`11d5960a326750d5838078e36cf38b85af677262`, v4.4.0),
  `persist-credentials: false`, `permissions: contents: read` only,
  no `pull_request_target`, no secrets, no pipe-to-shell, job
  timeout, `npm ci` + checker + `npm test` +
  `npm audit --audit-level=high` gate.
- Dependabot (`.github/dependabot.yml`): npm + github-actions +
  cargo (both contracts), weekly, 7-day cooldown, grouped
  minor/patch for npm.
- Lockfile root mirrors `package.json` pins and resolves to them;
  no lock package has install scripts; the axios override is
  verified applied in the lock; no install/prepare scripts.
- Cargo: `soroban-sdk` exact-pinned (`=25.3.2`, matching the lock)
  in both contracts; every locked crate is crates.io-sourced with a
  sha256 checksum (212 per contract, checker-enforced).
- `sbom.cdx.json`: deterministic CycloneDX 1.5 inventory generated
  from both lockfiles (`npm run sbom`, 468 components); the checker
  fails if it drifts. Inventory only — not signed provenance.
- Tracked-file content scan (not just filenames): Stellar secret
  keys, PEM private keys, AWS/GitHub token shapes fail the checker.
- CODEOWNERS on the whole tree; `.gitignore` covers `.keys/`, env
  files, runtime state, `*.pem`/`*.key`; the checker fails if any
  secret/state file becomes tracked.

## Known gaps (not enforced — read before trusting)

1. **CI not active remotely** until the owner activates the prepared
   workflow (below). Local `npm test` green is the only test evidence
   until the first green run exists.
2. **`npm audit` could not run in the build environment** (registry
   policy returned 403 on the audit endpoint, 27 Dec 2026). That is
   *unverified*, not zero vulnerabilities. The prepared CI runs the
   audit gate on GitHub's runners, where the endpoint is reachable.
3. **No signed provenance attestation** for the Worker bundle or
   the site build (the SBOM above is an unsigned inventory). The
   deploy script already refuses stale bundles and requires
   canonical-fingerprint/discovery markers; signed provenance is
   future work.
4. **Cargo audit / contract tests are not in the prepared CI** (no
   `cargo audit` gate; the workflow only reports cargo presence).
   Contract deps are checker- and Dependabot-covered, but a RustSec
   advisory would not fail CI today.

## Activation (owner, one time, ~1 minute)

1. Open the repo on GitHub → **Add file → Create new file**.
2. Name it `.github/workflows/ci.yml`.
3. Paste the exact contents of `docs/workflows/ci.yml` from this
   repo and commit to `main`.
4. Confirm the first **ci** run goes green (tests + checker +
   `npm audit --audit-level=high`). If the audit gate flags a real
   high advisory, fix the pin — do not lower the gate.
