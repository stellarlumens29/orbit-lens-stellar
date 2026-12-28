// Deterministic CycloneDX SBOM from the committed lockfiles.
// No network, no timestamp: same lockfiles -> byte-identical SBOM, so
// scripts/check-supply-chain.mjs can fail when sbom.cdx.json drifts
// from package-lock.json / Cargo.lock. This is an inventory, not a
// signed provenance attestation (none is claimed; see
// docs/SUPPLY_CHAIN.md).
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(root, p), "utf8");

export function parseCargoLock(text) {
  const pkgs = [];
  const normalized = String(text || "").replace(/\r\n/g, "\n");
  for (const block of normalized.split(/\n\[\[package\]\]\n/).slice(1)) {
    // Only top-level keys before the first table/array-of-tables.
    const head = block.split(/^\[/m)[0];
    const get = (k) => head.match(new RegExp(`^${k} = "([^"]*)"`, "m"))?.[1] || null;
    if (get("name") && get("version")) {
      pkgs.push({ name: get("name"), version: get("version"),
        source: get("source"), checksum: get("checksum") });
    }
  }
  return pkgs;
}

export function sbomComponents() {
  const components = [];
  const lock = JSON.parse(read("package-lock.json"));
  for (const [path, v] of Object.entries(lock.packages ?? {})) {
    if (!path) continue;
    const name = path.replace(/^.*node_modules\//, "");
    components.push({
      type: "library", name, version: v.version,
      purl: `pkg:npm/${name.split("/").map(encodeURIComponent).join("/")}@${encodeURIComponent(v.version)}`,
      hashes: (() => {
        if (!v.integrity?.startsWith("sha512-")) return [];
        const b64 = v.integrity.slice(7);
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return [];
        const hex = Buffer.from(b64, "base64").toString("hex");
        return hex.length === 128 ? [{ alg: "SHA-512", content: hex }] : [];
      })(),
      properties: [{ name: "orbit:ecosystem", value: "npm" }],
    });
  }
  for (const dir of ["contracts/orbit-guard-policy", "contracts/orbit-guard-policy-opt"]) {
    for (const p of parseCargoLock(read(`${dir}/Cargo.lock`))) {
      if (!p.source) continue; // the workspace root package itself
      components.push({
        type: "library", name: p.name, version: p.version,
        purl: `pkg:cargo/${p.name}@${p.version}`,
        hashes: p.checksum ? [{ alg: "SHA-256", content: p.checksum }] : [],
        properties: [
          { name: "orbit:ecosystem", value: "cargo" },
          { name: "orbit:contract", value: dir },
        ],
      });
    }
  }
  components.sort((a, b) => a.purl.localeCompare(b.purl)
    || JSON.stringify(a.properties).localeCompare(JSON.stringify(b.properties)));
  return components;
}

export function buildSbom() {
  const components = sbomComponents();
  const digest = createHash("sha256")
    .update(JSON.stringify(components.map((c) => c.purl))).digest("hex");
  return {
    bomFormat: "CycloneDX", specVersion: "1.5", version: 1,
    serialNumber: `urn:uuid:${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`,
    metadata: {
      tools: [{ vendor: "orbit-lens", name: "scripts/generate-sbom.mjs", version: "1" }],
      component: { type: "application", name: "orbit-lens", version: "1.0.0" },
      properties: [{ name: "orbit:scope",
        value: "inventory from committed lockfiles; not signed provenance" }],
    },
    components,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const sbom = buildSbom();
  writeFileSync(join(root, "sbom.cdx.json"), JSON.stringify(sbom, null, 2) + "\n");
  console.log(`wrote sbom.cdx.json (${sbom.components.length} components)`);
}
