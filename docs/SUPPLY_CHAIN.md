# Supply chain — Orbit Lens

Honest status as of 28 Dec 2026: the contract below is enforced
locally by `scripts/check-supply-chain.mjs` (wired into `npm test`)
**and GitHub CI is active and green** (`.github/workflows/ci.yml`,
activated 28 Dec 2026 via the GitHub web UI because the automation
token has no `workflow` scope; first green run ci #5 on commit
`1467442`, 39s). Runs:
https://github.com/stellarlumens29/orbit-lens-stellar/actions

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

1. **`npm audit` could not run in the local build environment** (registry
   policy returned 403 on the audit endpoint, 27 Dec 2026). That is
   *unverified*, not zero vulnerabilities. The prepared CI runs the
   audit gate on GitHub's runners, where the endpoint is reachable.
2. **No signed provenance attestation** for the Worker bundle or
   the site build (the SBOM above is an unsigned inventory). The
   deploy script already refuses stale bundles and requires
   canonical-fingerprint/discovery markers; signed provenance is
   future work.
3. **Cargo audit / contract tests are not in CI** (no
   `cargo audit` gate; the workflow only reports cargo presence).
   Contract deps are checker- and Dependabot-covered, but a RustSec
   advisory would not fail CI today.

## CI activation (done 28 Dec 2026)

The workflow was created at `.github/workflows/ci.yml` via the
GitHub web UI (the automation token has no `workflow` scope, so
workflow-file changes still need the web UI or a scoped token) and
its first green run is recorded above. If the audit gate flags a
real high advisory, fix the pin — do not lower the gate.
