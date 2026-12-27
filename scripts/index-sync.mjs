// One-shot persistent indexer sync against free public Horizon.
// Usage: node scripts/index-sync.mjs [pages 1..10] [forward|backfill]
// Persists .orbit-index.json (cursor + rows) and writes a labelled
// snapshot to public/indexer-proof.json + docs/indexer-proof.json so the
// static page can show when the index was last proven live.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIndexer, resolveIndexFile, resolveHorizon } from '../src/indexer.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pagesArg = process.argv[2] || '5';
if (!/^\d+$/.test(pagesArg)) { console.error('usage: index-sync.mjs [pages 1..10] [forward|backfill]'); process.exit(1); }
const pages = Math.min(10, Math.max(1, parseInt(pagesArg, 10)));
const direction = process.argv[3] || 'forward';
if (!['forward', 'backfill'].includes(direction)) {
  console.error('direction must be forward or backfill'); process.exit(1);
}
const { network, horizon } = resolveHorizon(process.env);
const indexer = createIndexer({
  file: resolveIndexFile(process.env, root), network, horizon,
});
indexer.load();
let r = await indexer.sync({ pages, direction });
// Grade pending candidate envelopes in bounded rounds so the proof
// snapshot carries verified/strong/counter-evidence counts, not triage.
for (let round = 0; round < 6; round++) {
  const e = await indexer.enrichEvidence({ limit: 64 });
  if (!e.graded || e.pending === 0) break;
}
r = indexer.snapshot({ added: r.added });
const proof = {
  source: 'free public Horizon indexer (persistent cursor, deduped)',
  network, horizon, direction, pages,
  syncedAt: r.stats.lastSyncAt,
  addedThisSync: r.added,
  indexedTotal: r.stats.indexedTotal,
  retained: r.stats.retained,
  verified: r.stats.verified,
  strong: r.stats.strong,
  candidate: r.stats.candidate,
  counterevidence: r.stats.counterevidence,
  counterevidenceGraded: r.stats.counterevidenceGraded,
  counterevidenceTriage: r.stats.counterevidenceTriage,
  other: r.stats.other,
  scoredRetained: r.stats.scoredRetained,
  prunedTotal: r.stats.prunedTotal,
  pruneChain: r.stats.pruneChain,
  evidenceGraded: r.stats.evidenceGraded,
  evidencePending: r.stats.evidencePending,
  denominators: r.stats.denominators,
  avgEvidenceScore: r.stats.avgEvidenceScore,
  likely: r.stats.likely,
  possible: r.stats.possible,
  likelyVolumeUsdc: r.stats.likelyVolumeUsdc,
  catalogSize: r.stats.catalogSize,
  cursor: r.stats.cursor,
  newestAt: r.stats.newestAt,
  oldestAt: r.stats.oldestAt,
  medianLikelyUsdc: r.stats.medianLikelyUsdc,
  avgConfidencePct: r.stats.avgConfidencePct,
  history: r.history,
  catalogTop: r.catalog.slice(0, 10),
  note: 'Snapshot of the local persistent index at syncedAt. '
    + 'Horizon rows are triage; candidate envelopes are decoded and graded '
    + 'against the x402 exact / MPP charge protocol shape (verified / strong / '
    + 'candidate / counter-evidence). Catalog entries are payees of '
    + 'candidate-or-better SAC transfers only; classic/path payments never '
    + 'mint entries. On-chain shape cannot distinguish x402 exact from MPP '
    + 'sponsored charge. sampleTx verifiable.',
};
for (const dir of ['public', 'docs']) {
  fs.writeFileSync(path.join(root, dir, 'indexer-proof.json'),
    JSON.stringify(proof, null, 2) + '\n');
}
console.log(JSON.stringify(proof, null, 2));
