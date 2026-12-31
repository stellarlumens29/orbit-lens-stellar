// Judge-path wording regression: every judge-facing surface must point
// at the CURRENT mainnet v3 payment-bound contract + latest settle,
// keep honest scope (external payer zero, authorize_bound live,
// settlement not yet forced through bound record), and the
// read-only verify scripts must check the same constants as the
// machine-readable proof. Stale v1-as-current wording fails here
// instead of in front of a judge.
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const proof = JSON.parse(read('public/soroban-proof-mainnet-v3.json'));
const V2 = proof.contract_id;
const ALLOW = proof.steps.bound_allow.hash;
const APPROVED = proof.steps.approved.hash;
const SETTLE = '25c521fc42e1e1ee3c157a33b8273230ad4f85ed47ff9320c28ead2c05eae700';
assert.equal(proof.all_checks_pass, true);
assert.notEqual(proof.admin, proof.facilitator_v2, 'cold admin must differ from hot facilitator');
assert.match(proof.payment_bound_status, /^LIVE:/, 'payment-bound live scope stays in proof');
assert.equal(proof.checks.get_bound_intent_hash_exact, true);

const surfaces = [
  'README.md', 'JUDGE-DOSSIER.md', 'docs/INTEGRATION.md',
  'docs/TOP3-DEMO-V2-PACK.md', 'public/index.html', 'public/app.js',
];
for (const f of surfaces) {
  const t = read(f);
  assert.ok(t.includes(V2), `${f} must name current v3 contract`);
  assert.ok(!/one settled payment/i.test(t), `${f} stale singular settle wording`);
  assert.ok(!/CI pending|pending activation/i.test(t), `${f} stale CI wording`);
}
for (const f of ['README.md', 'JUDGE-DOSSIER.md', 'docs/TOP3-DEMO-V2-PACK.md', 'public/index.html']) {
  assert.ok(read(f).includes(SETTLE.slice(0, 8)), `${f} must name latest settle`);
}
// Honest caps never silently dropped from judge surfaces.
assert.match(read('README.md'), /External users\/customers claimed: none yet/);
assert.match(read('JUDGE-DOSSIER.md'), /No external users or customers are claimed/);
assert.match(read('public/index.html'), /No external users are claimed yet/);
assert.match(read('README.md'), /authorize_bound[\s\S]*live|payment-bound[\s\S]*mainnet/);
assert.match(read('README.md'), /bound enforcement now runs server-side pre-settle/);
assert.match(read('README.md'), /not one atomic contract\+transfer tx/);

// Verify scripts check exactly the proof constants (no drift).
const verify = read('scripts/verify-mainnet.mjs');
for (const c of [V2, ALLOW, APPROVED, SETTLE, proof.facilitator_v2]) {
  assert.ok(verify.includes(c), `verify-mainnet must check ${c.slice(0, 12)}…`);
}
const smoke = read('scripts/judge-smoke.mjs');
assert.ok(smoke.includes(V2), 'judge-smoke must check v3 guardContract');
assert.ok(smoke.includes(proof.facilitator_v2), 'judge-smoke must check rotated facilitator');
// Site proof panel loads v3 proof, not v2/v1.
assert.ok(read('public/app.js').includes("fetch('soroban-proof-mainnet-v3.json')"));
// Headline wording must say mainnet, never testnet-as-current (the
// GitHub About line once lagged the mainnet launch; package.json is
// the in-repo mirror of that headline and is gated here).
const pkg = JSON.parse(read('package.json'));
assert.match(pkg.description, /mainnet/, 'package description must name mainnet');
assert.ok(!/testnet settlement proof/i.test(pkg.description), 'package description stale testnet headline');
assert.ok(!/real testnet settlement proof/i.test(read('README.md').slice(0, 2000)), 'README headline stale testnet wording');

// Thumbnail / OG / paste-ready pack gate: judge-facing preview must
// exist, be 1280x720, and keep honest caps (no fake traction/bound).
const thumb = fs.readFileSync(path.join(root, 'public/assets/orbit-thumbnail-v5.png'));
assert.equal(thumb.subarray(1, 4).toString(), 'PNG');
assert.equal(thumb.readUInt32BE(16), 1280, 'thumbnail width');
assert.equal(thumb.readUInt32BE(20), 720, 'thumbnail height');
assert.match(read('public/index.html'), /og:image.*orbit-thumbnail-v5\.png/);
assert.match(read('public/index.html'), /twitter:image.*orbit-thumbnail-v5\.png/);
assert.ok(!fs.existsSync(path.join(root, 'public/assets/orbit-thumbnail.png')), 'superseded code-built thumbnail must not resurface');
assert.match(read('public/index.html'), /twitter:card.*summary_large_image/);
const pack = read('docs/YOUTUBE-DORAHACKS-PACK.md');
for (const needle of [V2, SETTLE, 'No external users', 'authorize_bound live', 'uploaded on stellar acc']) {
  assert.ok(pack.toLowerCase().includes(needle.toLowerCase()), `pack must keep ${needle.slice(0, 24)}`);
}
for (const f of ['README.md','JUDGE-DOSSIER.md','public/index.html','docs/YOUTUBE-DORAHACKS-PACK.md']) assert.ok(read(f).includes('youtu.be/9x4sND7yZzg'), `${f} must link v16 demo video`);
assert.ok(!/rotation pending/i.test(read('public/index.html') + read('docs/dorahacks-submission-draft.md')), 'stale rotation-pending wording');

// check:keys defaults must be the live proof keys, never stale/empty.
const keysScript = read('scripts/key-separation-check.mjs');
for (const k of [proof.admin, proof.facilitator_v2, proof.merchant, proof.agent]) {
  assert.ok(keysScript.includes(k), 'check:keys default must match proof key ' + k.slice(0, 8));
}

// Machine-readable evidence + enforcement matrix must stay in sync
// and honest (external=0, non-atomic disclosed, no stale SECURITY claim).
const ev = JSON.parse(read('public/evidence.json'));
assert.equal(ev.traction.externalPayers, 0);
assert.equal(ev.boundEnforcement.atomicContractPlusTransfer, false);
assert.match(ev.mainnet.guardV3Contract, /^C[A-Z2-7]{55}$/);
assert.ok(read('docs/ENFORCEMENT.md').includes('opt-in-header'));
assert.ok(!/no facilitator code path yet/.test(read('SECURITY.md')), 'stale SECURITY bound claim');

console.log('judge-path ok: v3 payment-bound contract + latest settle on every judge surface, honest caps intact');
