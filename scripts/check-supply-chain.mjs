// Offline supply-chain contract for Orbit Lens. No network, no secrets.
// Fails closed if: deps stop being exact-pinned, the lockfile loses
// integrity/registry pinning, the prepared CI workflow weakens, or
// secret/state files become tracked.
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(root, p), "utf8");
let failures = 0;
const check = (ok, label) => {
  if (!ok) { failures++; console.error("FAIL", label); }
  else console.log("ok  ", label);
};

import { buildSbom, parseCargoLock } from "./generate-sbom.mjs";

const pkg = JSON.parse(read("package.json"));
const exact = /^\d+\.\d+\.\d+([-.+][0-9A-Za-z.-]+)?$/;
for (const [name, v] of Object.entries(pkg.dependencies ?? {}))
  check(exact.test(v), `dependency exact-pinned ${name}@${v}`);
for (const [name, v] of Object.entries(pkg.devDependencies ?? {}))
  check(exact.test(v), `devDependency exact-pinned ${name}@${v}`);
// No install-time code execution from our own manifest, ever.
check(!Object.keys(pkg.scripts ?? {}).some((k) =>
  /^(pre|post)?install$|^prepare$/.test(k)), "no install/prepare scripts in package.json");
const checkOverrides = (obj, prefix = "") => {
  for (const [name, v] of Object.entries(obj ?? {})) {
    if (typeof v === "string") check(exact.test(v), `override exact-pinned ${prefix}${name}@${v}`);
    else if (v && typeof v === "object") checkOverrides(v, prefix + name + ">");
    else check(false, `override exact-pinned ${prefix}${name}`);
  }
};
checkOverrides(pkg.overrides);
for (const field of ["optionalDependencies", "peerDependencies"]) {
  for (const [name, v] of Object.entries(pkg[field] ?? {}))
    check(exact.test(v), `${field} exact-pinned ${name}@${v}`);
}
check(pkg.private === true, "package private (no accidental npm publish)");
check(Boolean(pkg.engines?.node), "engines.node declared");

const lock = JSON.parse(read("package-lock.json"));
check(lock.lockfileVersion === 3, "lockfileVersion 3");
const entries = Object.entries(lock.packages ?? {}).filter(([k]) => k);
check(entries.length > 0, `lockfile packages present (${entries.length})`);
for (const [name, v] of entries) {
  check(/^https:\/\/registry\.npmjs\.org\/[A-Za-z0-9@%._\/-]+$/.test(String(v.resolved ?? "")),
    `lock resolved registry.npmjs.org ${name}`);
  check(/^sha512-[A-Za-z0-9+/]{86}==$/.test(v.integrity ?? ""), `lock integrity sha512 ${name}`);
  check(exact.test(String(v.version ?? "")), `lock version exact ${name}@${v.version}`);
  check(!/^(git|file|link):/.test(v.version ?? ""), `lock no git/file dep ${name}`);
}

// Lockfile root must mirror package.json (a hand-edited lock that
// swaps a version under the same pin fails here), no package may run
// install scripts, and overrides must actually be applied.
const lockRoot = lock.packages?.[""] ?? {};
for (const [name, v] of Object.entries(pkg.dependencies ?? {})) {
  check(lockRoot.dependencies?.[name] === v, `lock root mirrors pin ${name}@${v}`);
  const locked = lock.packages?.[`node_modules/${name}`]?.version;
  check(locked === v, `lock resolves ${name} to pinned ${v} (got ${locked})`);
}
const installScriptPkgs = entries.filter(([, v]) => v.hasInstallScript).map(([k]) => k);
check(installScriptPkgs.length === 0,
  `no lock package hasInstallScript${installScriptPkgs.length ? ": " + installScriptPkgs.join(",") : ""}`);
for (const [name, v] of Object.entries(pkg.overrides ?? {})) {
  if (typeof v !== "string") continue;
  const hits = entries.filter(([k]) => k.endsWith(`node_modules/${name}`));
  check(hits.length > 0 && hits.every(([, e]) => e.version === v),
    `override applied in lock ${name}@${v}`);
}

// Cargo: exact soroban-sdk pin in both manifests, every locked crate
// from crates.io with a sha256 checksum, locked version == pin.
for (const dir of ["contracts/orbit-guard-policy", "contracts/orbit-guard-policy-opt"]) {
  const tomlRaw = read(`${dir}/Cargo.toml`);
  const toml = tomlRaw.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  check(!/^\s*build\s*=/m.test(toml), `${dir} no custom build script`);
  const pin = toml.match(/soroban-sdk = "=(\d+\.\d+\.\d+)"/)?.[1];
  check(Boolean(pin), `${dir} soroban-sdk exact-pinned (=x.y.z)`);
  const devPin = toml.match(/soroban-sdk = \{ version = "=(\d+\.\d+\.\d+)"/)?.[1];
  check(devPin === pin, `${dir} soroban-sdk dev-dependency exact-pinned to same ${pin}`);
  const crates = parseCargoLock(read(`${dir}/Cargo.lock`)).filter((c) => c.source);
  const badSource = crates.filter((c) =>
    c.source !== "registry+https://github.com/rust-lang/crates.io-index");
  check(badSource.length === 0, `${dir} all ${crates.length} crates from crates.io`);
  const badSum = crates.filter((c) => !/^[0-9a-f]{64}$/.test(c.checksum ?? ""));
  check(badSum.length === 0, `${dir} all crates sha256-checksummed`);
  const sdk = crates.find((c) => c.name === "soroban-sdk");
  check(sdk?.version === pin, `${dir} locked soroban-sdk ${sdk?.version} == pin ${pin}`);
}

// SBOM must match the lockfiles exactly (regenerate: npm run sbom).
try {
  const committed = JSON.parse(read("sbom.cdx.json"));
  const expected = buildSbom();
  check(JSON.stringify(committed.components) === JSON.stringify(expected.components),
    `sbom.cdx.json matches lockfiles (${expected.components.length} components)`);
  check(committed.bomFormat === "CycloneDX" && committed.specVersion === expected.specVersion
    && committed.serialNumber === expected.serialNumber
    && JSON.stringify(committed.metadata) === JSON.stringify(expected.metadata),
  "sbom metadata/serial/spec match generator");
} catch (e) {
  check(false, "sbom.cdx.json readable: " + e.message);
}

// CI contract: validate BOTH the prepared docs copy and the actual
// workflow GitHub runs. Checking only the docs copy let the live
// workflow drift weaker while the checker stayed green.
function checkWorkflow(label, ci, { nodeAssert }) {
  const noComments = ci.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  check(/actions\/checkout@[0-9a-f]{40}\b/.test(noComments), `${label} checkout SHA-pinned`);
  check(!/uses:\s*\S+@(v\d|main|master)\b/.test(noComments), `${label} no tag/branch action refs`);
  const usesRefs = [...noComments.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
  check(usesRefs.length > 0 && usesRefs.every((r) => /@[0-9a-f]{40}$/.test(r)),
    `${label} all ${usesRefs.length} action refs SHA-pinned`);
  check(noComments.includes("persist-credentials: false"), `${label} persist-credentials false`);
  check(/permissions:\s*\n\s+contents:\s*read\s*(\n|$)/.test(noComments),
    `${label} permissions contents:read`);
  check(!/:\s*write\b/.test(noComments.split("jobs:")[0]), `${label} no write permissions`);
  check(!noComments.includes("write-all"), `${label} no write-all`);
  check(!noComments.includes("pull_request_target"), `${label} no pull_request_target`);
  check(!/secrets\s*\./.test(noComments), `${label} no secrets`);
  check(!/\|\s*(sh|bash|zsh)\b/.test(noComments)
    && !/curl[^\n]*\|/.test(noComments) && !/wget[^\n]*\|/.test(noComments),
  `${label} no pipe-to-shell`);
  check(/timeout-minutes:\s*\d+/.test(noComments), `${label} job timeout set`);
  check(/npm ci(\s|$)/.test(noComments), `${label} installs from lockfile (npm ci)`);
  check(noComments.includes("npm audit --audit-level=high"), `${label} npm audit high gate`);
  check(noComments.includes("node scripts/check-supply-chain.mjs"), `${label} runs this checker`);
  check(noComments.includes("npm test"), `${label} runs test suite`);
  if (nodeAssert) check(noComments.includes(nodeAssert), `${label} asserts Node version`);
}
checkWorkflow("docs-ci", read("docs/workflows/ci.yml"), { nodeAssert: "Node >=20 required" });
if (existsSync(join(root, ".github/workflows/ci.yml"))) {
  checkWorkflow("actual-ci", read(".github/workflows/ci.yml"), { nodeAssert: "node-version: 22" });
  check(read(".github/workflows/ci.yml").includes("npm ci --ignore-scripts"),
    "actual-ci npm ci --ignore-scripts");
} else {
  check(false, "actual-ci workflow present");
}

const dependabot = read(".github/dependabot.yml");
check(dependabot.includes("package-ecosystem: npm"), "dependabot npm ecosystem");
check(dependabot.includes("package-ecosystem: github-actions"), "dependabot actions ecosystem");
check((dependabot.match(/package-ecosystem: cargo/g) || []).length === 2,
  "dependabot cargo ecosystem (both contracts)");
check(dependabot.includes("interval: weekly"), "dependabot weekly");
check(dependabot.includes("cooldown:"), "dependabot cooldown set");

check(existsSync(join(root, ".github/CODEOWNERS")), "CODEOWNERS present");
check(read(".github/CODEOWNERS").includes("@stellarlumens29"), "CODEOWNERS owner set");

const gitignore = read(".gitignore");
for (const pat of [".keys/", ".env", ".envrc", "node_modules/", ".orbit-state.json", "*.pem", "*.keystore"])
  check(gitignore.includes(pat), `gitignore covers ${pat}`);

let tracked = [];
let gitOk = true;
try {
  tracked = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" })
    .split("\n").filter(Boolean);
} catch { gitOk = false; }
check(gitOk, "git ls-files available for tracked-file checks");
for (const f of tracked)
  check(!/(^|\/)(\.keys\/|\.env|\.orbit-state\.json|\.orbit-index\.json|\.mainnet-progress\.json)/.test(f)
    && !/\.(pem|key|keystore|p12|pfx)$/.test(f)
    && !/(^|\/)\.envrc$/.test(f), `tracked file not secret/state: ${f}`);

// Content scan, not just filenames: a Stellar secret key, PEM private
// key or cloud-key-shaped string inside any tracked text file fails.
// (Binary wasm/png skipped by extension; patterns are specific enough
// that proof JSON / public keys never match.)
const SECRET_PATTERNS = [
  /\bS[A-Z2-7]{55}\b/,
  /\bs[a-z2-7]{55}\b/,
  /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
];
const secretHits = [];
for (const f of tracked) {
  if (/\.(wasm|png|jpg|jpeg|gif|ico)$/i.test(f)) continue;
  let text;
  try { text = read(f); } catch {
    check(false, `tracked file readable for secret scan: ${f}`);
    continue;
  }
  if (SECRET_PATTERNS.some((re) => re.test(text))) secretHits.push(f);
}
check(secretHits.length === 0,
  `no secret-shaped content in tracked files${secretHits.length ? ": " + secretHits.join(",") : ""}`);

if (failures) { console.error(`supply-chain check FAILED (${failures})`); process.exit(1); }
console.log("supply-chain check passed");
