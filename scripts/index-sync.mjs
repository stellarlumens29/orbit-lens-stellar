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
const pages = Math.min(10, Math.max(1, parseInt(process.argv[2] || '5', 10) || 5));
const direction = process.argv[3] === 'backfill' ? 'backfill' : 'forward';
const { network, horizon } = resolveHorizon(process.env);
const indexer = createIndexer({
  file: resolveIndexFile(process.env, root), network, horizon,
});
indexer.load();
const r = await indexer.sync({ pages, direction });
const proof = {
  source: 'free public Horizon indexer (persistent cursor, deduped)',
  network, horizon, direction, pages,
  syncedAt: r.stats.lastSyncAt,
  addedThisSync: r.added,
  indexedTotal: r.stats.indexedTotal,
  retained: r.stats.retained,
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
    + 'The live server keeps syncing; catalog entries are payees of '
    + 'likely/possible agent payments, heuristic-labelled, sampleTx verifiable.',
};
for (const dir of ['public', 'docs']) {
  fs.writeFileSync(path.join(root, dir, 'indexer-proof.json'),
    JSON.stringify(proof, null, 2) + '\n');
}
console.log(JSON.stringify(proof, null, 2));
