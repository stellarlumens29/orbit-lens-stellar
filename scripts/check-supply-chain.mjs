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

const pkg = JSON.parse(read("package.json"));
const exact = /^\d+\.\d+\.\d+([-.+][0-9A-Za-z.-]+)?$/;
for (const [name, v] of Object.entries(pkg.dependencies ?? {}))
  check(exact.test(v), `dependency exact-pinned ${name}@${v}`);
for (const [name, v] of Object.entries(pkg.overrides ?? {}))
  check(typeof v === "string" && exact.test(v), `override exact-pinned ${name}@${v}`);
check(pkg.private === true, "package private (no accidental npm publish)");
check(Boolean(pkg.engines?.node), "engines.node declared");

const lock = JSON.parse(read("package-lock.json"));
check(lock.lockfileVersion === 3, "lockfileVersion 3");
const entries = Object.entries(lock.packages ?? {}).filter(([k]) => k);
check(entries.length > 0, `lockfile packages present (${entries.length})`);
for (const [name, v] of entries) {
  check(String(v.resolved ?? "").startsWith("https://registry.npmjs.org/"),
    `lock resolved registry.npmjs.org ${name}`);
  check(/^sha512-/.test(v.integrity ?? ""), `lock integrity sha512 ${name}`);
  check(!/^(git|file|link):/.test(v.version ?? ""), `lock no git/file dep ${name}`);
}

// Prepared CI: token here has no workflow scope, so the workflow lives in
// docs/workflows/ until the owner activates it via the GitHub web UI.
// The contract below is what activation must preserve verbatim.
const ci = read("docs/workflows/ci.yml");
check(/actions\/checkout@[0-9a-f]{40}\b/.test(ci), "ci checkout SHA-pinned");
check(!/uses:\s*\S+@(v\d|main|master)\b/.test(ci), "ci no tag/branch action refs");
check(ci.includes("persist-credentials: false"), "ci persist-credentials false");
check(/permissions:\s*\n\s+contents: read/.test(ci), "ci permissions contents:read only");
check(!ci.includes("write-all"), "ci no write-all");
check(!ci.includes("pull_request_target"), "ci no pull_request_target");
check(!ci.includes("secrets."), "ci no secrets");
check(!/\|\s*(sh|bash)\b/.test(ci), "ci no pipe-to-shell");
check(/timeout-minutes:\s*\d+/.test(ci), "ci job timeout set");
check(ci.includes("npm ci"), "ci installs from lockfile (npm ci)");
check(ci.includes("npm audit --audit-level=high"), "ci npm audit high gate");
check(ci.includes("node scripts/check-supply-chain.mjs"), "ci runs this checker");
check(ci.includes("npm test"), "ci runs test suite");

const dependabot = read(".github/dependabot.yml");
check(dependabot.includes("package-ecosystem: npm"), "dependabot npm ecosystem");
check(dependabot.includes("package-ecosystem: github-actions"), "dependabot actions ecosystem");
check(dependabot.includes("interval: weekly"), "dependabot weekly");
check(dependabot.includes("cooldown:"), "dependabot cooldown set");

check(existsSync(join(root, ".github/CODEOWNERS")), "CODEOWNERS present");
check(read(".github/CODEOWNERS").includes("@stellarlumens29"), "CODEOWNERS owner set");

const gitignore = read(".gitignore");
for (const pat of [".keys/", ".env", "node_modules/", ".orbit-state.json", "*.pem"])
  check(gitignore.includes(pat), `gitignore covers ${pat}`);

let tracked = [];
try {
  tracked = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" })
    .split("\n").filter(Boolean);
} catch { /* not a git checkout (tarball) — tracked-file checks skipped */ }
for (const f of tracked)
  check(!/(^|\/)(\.keys\/|\.env|\.orbit-state\.json|\.orbit-index\.json|\.mainnet-progress\.json)/.test(f)
    && !/\.(pem|key)$/.test(f), `tracked file not secret/state: ${f}`);

if (failures) { console.error(`supply-chain check FAILED (${failures})`); process.exit(1); }
console.log("supply-chain check passed");
