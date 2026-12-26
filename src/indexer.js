// Persistent Horizon indexer + live payee catalog (free public Horizon).
//
// Why: a one-shot scan forgets everything on restart and a canned catalog
// proves nothing. This indexer pages Stellar Horizon operations with a
// persisted paging_token cursor, dedupes by operation id, classifies every
// operation with the same heuristic as the live scan, and derives the
// catalog from what was actually indexed: payee accounts that received
// likely/possible agent payments, with counts, volume, median price hint
// and a sample tx anyone can verify. No API key, no paid service — public
// Horizon only (mainnet by default, testnet selectable).
//
// Persistence mirrors src/state.js: one JSON file (.orbit-index.json,
// gitignored, chmod 600), atomic tmp+fsync+rename writes, corrupt file
// quarantined instead of silently overwritten. Rows are validated on load
// so a hand-edited file cannot inject markup or bogus scores into the UI.
// ORBIT_INDEX_FILE=none keeps the index in memory only.
// ORBIT_INDEXER=off disables the server's automatic background sync.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { classifyOp } from './classify.js';

export const INDEX_VERSION = 1;
export const INDEX_ROW_CAP = 10000; // rolling window of unscored operations
export const INDEX_SCORED_CAP = 10000; // likely/possible rows kept long-term
export const PAGE_SIZE = 200;
export const MAX_SYNC_PAGES = 10;

const HORIZONS = {
  mainnet: 'https://horizon.stellar.org',
  testnet: 'https://horizon-testnet.stellar.org',
};
const ACCOUNT_RE = /^[GC][A-Z2-7]{55}$/;
const TX_RE = /^[0-9a-f]{64}$/;
const ID_RE = /^\d{1,25}$/;
const LABELS = new Set(['LIKELY_AGENT_PAYMENT', 'POSSIBLE_AGENT_PAYMENT', 'OTHER']);

export function resolveIndexFile(env, root) {
  const raw = typeof env?.ORBIT_INDEX_FILE === 'string' ? env.ORBIT_INDEX_FILE.trim() : '';
  if (raw === 'none' || raw === 'off') return null;
  if (raw) return path.isAbsolute(raw) ? raw : path.resolve(root, raw);
  return path.join(root, '.orbit-index.json');
}

// Only the two public Horizon origins are ever fetched — an env value can
// pick mainnet/testnet, never point the indexer at an arbitrary host (SSRF).
export function resolveHorizon(env) {
  const net = String(env?.ORBIT_INDEX_NETWORK || 'mainnet').toLowerCase();
  if (!HORIZONS[net]) throw new Error('ORBIT_INDEX_NETWORK must be mainnet or testnet');
  return { network: net, horizon: HORIZONS[net] };
}

const tokenCmp = (a, b) => {
  const x = BigInt(a); const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
};

// Who received the money? Classic payments name `to`; Soroban transfers
// appear in asset_balance_changes (from/to per leg). Take the largest
// issuer-verified stablecoin credit leg that is not the source itself, so
// swap round-trips do not mint a fake catalog entry for the payer.
export function extractPayee(op) {
  if (op.to && ACCOUNT_RE.test(op.to)) return op.to;
  const changes = Array.isArray(op.asset_balance_changes) ? op.asset_balance_changes : [];
  let best = null;
  for (const c of changes) {
    if (!c || !ACCOUNT_RE.test(c.to || '') || c.to === op.source_account) continue;
    const amt = Math.abs(parseFloat(c.amount || '0'));
    if (Number.isFinite(amt) && (!best || amt > best.amt)) best = { to: c.to, amt };
  }
  return best ? best.to : null;
}

export function opToRow(op) {
  const c = classifyOp(op);
  return {
    id: String(op.id),
    pagingToken: String(op.paging_token || op.id),
    tx: String(op.transaction_hash || ''),
    type: String(op.type || 'unknown').slice(0, 48),
    at: String(op.created_at || ''),
    source: ACCOUNT_RE.test(op.source_account || '') ? op.source_account : null,
    payee: extractPayee(op),
    score: c.score,
    label: c.label,
    confidence: c.confidence,
    confidencePct: c.confidencePct,
    amountUsdc: c.amountUsdc,
    reasons: c.reasons.slice(0, 6),
  };
}

function validRow(r) {
  return r && typeof r === 'object' && !Array.isArray(r)
    && ID_RE.test(r.id || '') && ID_RE.test(r.pagingToken || '')
    && TX_RE.test(r.tx || '')
    && typeof r.type === 'string' && r.type.length <= 48
    && typeof r.at === 'string' && !Number.isNaN(Date.parse(r.at))
    && (r.source === null || ACCOUNT_RE.test(r.source || ''))
    && (r.payee === null || ACCOUNT_RE.test(r.payee || ''))
    && Number.isFinite(r.score) && r.score >= 0 && r.score <= 10
    && LABELS.has(r.label)
    && (r.confidencePct === undefined || (Number.isFinite(r.confidencePct) && r.confidencePct >= 0 && r.confidencePct <= 100))
    && (r.amountUsdc === null || (Number.isFinite(r.amountUsdc) && r.amountUsdc >= 0))
    && Array.isArray(r.reasons) && r.reasons.every((x) => typeof x === 'string' && x.length <= 160);
}

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

// The catalog is derived, never hand-written: one entry per payee that
// received at least one LIKELY agent payment in the indexed window
// (possible payments to the same payee are counted on its entry, but a
// possible-only payee — often a swap leg — never mints a catalog entry).
// Self-payments are excluded; amounts are the classifier's max stablecoin
// leg per operation, so volume is never double-counted across legs.
export function buildCatalog(rows) {
  const byPayee = new Map();
  for (const r of rows) {
    if (r.label === 'OTHER' || !r.payee || r.payee === r.source) continue;
    let e = byPayee.get(r.payee);
    if (!e) {
      e = {
        payee: r.payee, payments: 0, likely: 0, possible: 0,
        volumeMicro: 0, amounts: [], payers: new Set(),
        scoreSum: 0, firstSeen: r.at, lastSeen: r.at, sampleTx: r.tx,
      };
      byPayee.set(r.payee, e);
    }
    e.payments++;
    if (r.label === 'LIKELY_AGENT_PAYMENT') e.likely++; else e.possible++;
    // Median/volume are likely-only: a possible swap leg must not skew the price hint.
    if (r.amountUsdc && r.label === 'LIKELY_AGENT_PAYMENT') { e.volumeMicro += Math.round(r.amountUsdc * 1e6); e.amounts.push(r.amountUsdc); }
    if (r.source) e.payers.add(r.source);
    e.scoreSum += r.score;
    if (r.at < e.firstSeen) e.firstSeen = r.at;
    if (r.at > e.lastSeen) { e.lastSeen = r.at; e.sampleTx = r.tx; }
  }
  return [...byPayee.values()]
    .filter((e) => e.likely > 0)
    .map((e) => ({
      payee: e.payee,
      payments: e.payments,
      likely: e.likely,
      possible: e.possible,
      volumeUsdc: +(e.volumeMicro / 1e6).toFixed(6),
      medianUsdc: e.amounts.length ? +median(e.amounts).toFixed(6) : null,
      minUsdc: e.amounts.length ? +Math.min(...e.amounts).toFixed(6) : null,
      maxUsdc: e.amounts.length ? +Math.max(...e.amounts).toFixed(6) : null,
      avgConfidencePct: Math.round((e.scoreSum / e.payments) * 10),
      uniquePayers: e.payers.size,
      avgScore: +(e.scoreSum / e.payments).toFixed(1),
      firstSeen: e.firstSeen,
      lastSeen: e.lastSeen,
      sampleTx: e.sampleTx,
    }))
    .sort((a, b) => b.likely - a.likely || b.payments - a.payments || b.volumeUsdc - a.volumeUsdc);
}


// History time-series derived from indexed rows (free, no extra source).
// Bucket width adapts to the retained window unless explicitly requested:
// <=2h span -> 5m, <=48h -> 1h, else 1d. Empty buckets inside the window
// are emitted as zeros so the chart never invents continuity.
export function buildHistory(rows, { bucketMinutes = null, limitBuckets = 96 } = {}) {
  const scored = rows.filter((r) => r.label !== 'OTHER' && !Number.isNaN(Date.parse(r.at)));
  const all = rows.filter((r) => !Number.isNaN(Date.parse(r.at)));
  if (!all.length) return { bucketMinutes: bucketMinutes || 60, buckets: [] };
  const times = all.map((r) => Date.parse(r.at));
  const spanMin = Math.max(1, (Math.max(...times) - Math.min(...times)) / 60000);
  let bm = bucketMinutes;
  if (![5, 15, 60, 360, 1440].includes(bm)) {
    bm = spanMin <= 120 ? 5 : spanMin <= 2880 ? 60 : 1440;
  }
  const sizeMs = bm * 60000;
  const start = Math.floor(Math.min(...times) / sizeMs) * sizeMs;
  const end = Math.floor(Math.max(...times) / sizeMs) * sizeMs;
  const count = Math.min(limitBuckets, Math.floor((end - start) / sizeMs) + 1);
  const firstStart = end - (count - 1) * sizeMs;
  const buckets = Array.from({ length: count }, (_, i) => ({
    start: new Date(firstStart + i * sizeMs).toISOString(),
    ops: 0, likely: 0, possible: 0, volumeMicro: 0, amounts: [],
    payers: new Set(), payees: new Set(), scoreSum: 0, scored: 0,
  }));
  const idx = (t) => Math.floor((t - firstStart) / sizeMs);
  for (const r of all) {
    const i = idx(Date.parse(r.at));
    if (i >= 0 && i < count) buckets[i].ops++;
  }
  for (const r of scored) {
    const i = idx(Date.parse(r.at));
    if (i < 0 || i >= count) continue;
    const b = buckets[i];
    if (r.label === 'LIKELY_AGENT_PAYMENT') {
      b.likely++;
      if (r.amountUsdc) { b.volumeMicro += Math.round(r.amountUsdc * 1e6); b.amounts.push(r.amountUsdc); }
    } else b.possible++;
    if (r.source) b.payers.add(r.source);
    if (r.payee) b.payees.add(r.payee);
    b.scoreSum += r.score; b.scored++;
  }
  return {
    bucketMinutes: bm,
    buckets: buckets.map((b) => ({
      start: b.start, ops: b.ops, likely: b.likely, possible: b.possible,
      volumeUsdc: +(b.volumeMicro / 1e6).toFixed(6),
      medianUsdc: b.amounts.length ? +median(b.amounts).toFixed(6) : null,
      uniquePayers: b.payers.size, uniquePayees: b.payees.size,
      avgScore: b.scored ? +(b.scoreSum / b.scored).toFixed(1) : null,
      avgConfidencePct: b.scored ? Math.round((b.scoreSum / b.scored) * 10) : null,
    })),
  };
}

export function queryCatalog(catalog, { q = '', sort = 'likely', minLikely = 0, limit = 50 } = {}) {
  const needle = String(q || '').trim().toUpperCase();
  const sorts = {
    likely: (a, b) => b.likely - a.likely || b.volumeUsdc - a.volumeUsdc,
    volume: (a, b) => b.volumeUsdc - a.volumeUsdc,
    median: (a, b) => (b.medianUsdc || 0) - (a.medianUsdc || 0),
    recent: (a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen)),
    payers: (a, b) => b.uniquePayers - a.uniquePayers || b.likely - a.likely,
    confidence: (a, b) => (b.avgConfidencePct || 0) - (a.avgConfidencePct || 0),
  };
  const n = Math.min(500, Math.max(1, Math.floor(limit) || 50));
  return catalog
    .filter((c) => c.likely >= (Math.max(0, Math.floor(minLikely) || 0)))
    .filter((c) => !needle || c.payee.toUpperCase().includes(needle))
    .sort(sorts[sort] || sorts.likely)
    .slice(0, n);
}

// CSV with formula-injection guard: cells starting = + - @ get a leading '.
export function toCsv(rows, columns) {
  const cell = (v) => {
    let t = v === null || v === undefined ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(t)) t = "'" + t;
    return /[",\n\r]/.test(t) ? '"' + t.replaceAll('"', '""') + '"' : t;
  };
  return [columns.join(','), ...rows.map((r) => columns.map((c) => cell(r[c])).join(','))].join('\n') + '\n';
}

// Two-tier retention: mainnet makes ~100 ops/sec, so a flat cap would
// churn the whole index every couple of minutes and the catalog with it.
// Scored rows (likely/possible agent payments) are kept long-term;
// unscored operations roll in a bounded recent window.
export function pruneRows(rows) {
  const sorted = [...rows].sort((a, b) => tokenCmp(b.pagingToken, a.pagingToken));
  let other = 0; let scored = 0;
  return sorted.filter((r) => (r.label === 'OTHER'
    ? ++other <= INDEX_ROW_CAP
    : ++scored <= INDEX_SCORED_CAP));
}

function defaults(network, horizon) {
  return {
    version: INDEX_VERSION, network, horizon,
    cursor: null, // max paging_token indexed (forward sync resumes here)
    backfillCursor: null, // min paging_token indexed (older history)
    seenTotal: 0, // operations ever indexed, including pruned rows
    lastSyncAt: null, lastSyncAdded: 0, lastSyncError: null,
    rows: [], // newest first; two-tier retention (see pruneRows)
  };
}

export function createIndexer({
  file = null, network = 'mainnet', horizon = HORIZONS.mainnet,
  fetchFn = fetch, now = () => new Date(), logger = console,
} = {}) {
  if (!Object.values(HORIZONS).includes(horizon)) {
    throw new Error('indexer horizon must be a public Stellar Horizon origin');
  }
  let data = defaults(network, horizon);
  let syncing = null; // single-flight: concurrent syncs share one promise

  function load() {
    if (!file || !fs.existsSync(file)) { data = defaults(network, horizon); return data; }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('index file is not a JSON object');
      }
      const d = defaults(network, horizon);
      if (ID_RE.test(parsed.cursor || '')) d.cursor = parsed.cursor;
      if (ID_RE.test(parsed.backfillCursor || '')) d.backfillCursor = parsed.backfillCursor;
      if (Number.isSafeInteger(parsed.seenTotal) && parsed.seenTotal >= 0) d.seenTotal = parsed.seenTotal;
      if (typeof parsed.lastSyncAt === 'string') d.lastSyncAt = parsed.lastSyncAt;
      if (Array.isArray(parsed.rows)) {
        const seen = new Set();
        d.rows = pruneRows(parsed.rows
          .filter((r) => validRow(r) && !seen.has(r.id) && seen.add(r.id)));
      }
      if (d.rows.length) {
        d.cursor = d.cursor && tokenCmp(d.cursor, d.rows[0].pagingToken) > 0
          ? d.cursor : d.rows[0].pagingToken;
        const min = d.rows[d.rows.length - 1].pagingToken;
        d.backfillCursor = d.backfillCursor && tokenCmp(d.backfillCursor, min) < 0
          ? d.backfillCursor : min;
      }
      data = d;
    } catch (e) {
      const quarantine = `${file}.corrupt-${now().toISOString().replace(/[:.]/g, '-')}`;
      try { fs.renameSync(file, quarantine); } catch { /* keep starting */ }
      logger.warn(`[orbit] WARNING: index file ${file} unreadable (${e.message}); `
        + `quarantined to ${quarantine}, starting empty.`);
      data = defaults(network, horizon);
    }
    return data;
  }

  function save() {
    if (!file) return false;
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
    const payload = JSON.stringify({ ...data, version: INDEX_VERSION });
    let fd;
    try {
      fd = fs.openSync(tmp, 'w', 0o600);
      fs.writeSync(fd, payload);
      fs.fsyncSync(fd);
      fs.closeSync(fd); fd = undefined;
      fs.renameSync(tmp, file);
      fs.chmodSync(file, 0o600);
    } catch (e) {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw e;
    }
    try {
      const dfd = fs.openSync(dir, 'r');
      fs.fsyncSync(dfd);
      fs.closeSync(dfd);
    } catch { /* rename already done */ }
    return true;
  }

  // Merge freshly fetched operations: dedupe by id, keep newest-first,
  // prune to cap, advance cursors. Returns how many rows were new.
  function ingest(ops) {
    const known = new Set(data.rows.map((r) => r.id));
    let added = 0;
    for (const op of ops) {
      if (!op || !ID_RE.test(String(op.id || '')) || known.has(String(op.id))) continue;
      const row = opToRow(op);
      if (!validRow(row)) continue;
      known.add(row.id);
      data.rows.push(row);
      added++;
    }
    if (added) {
      const fetchedMax = data.rows.reduce(
        (m, r) => (tokenCmp(r.pagingToken, m) > 0 ? r.pagingToken : m), '0');
      const fetchedMin = data.rows.reduce(
        (m, r) => (tokenCmp(r.pagingToken, m) < 0 ? r.pagingToken : m), fetchedMax);
      data.rows = pruneRows(data.rows);
      data.seenTotal += added;
      if (!data.cursor || tokenCmp(fetchedMax, data.cursor) > 0) data.cursor = fetchedMax;
      if (!data.backfillCursor || tokenCmp(fetchedMin, data.backfillCursor) < 0) {
        data.backfillCursor = fetchedMin;
      }
    }
    return added;
  }

  async function fetchPage(url) {
    const r = await fetchFn(url, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error('horizon ' + r.status);
    const j = await r.json();
    const records = j?._embedded?.records;
    if (!Array.isArray(records)) throw new Error('horizon returned no operations');
    const next = j?._links?.next?.href;
    // Follow pagination only within the same Horizon origin.
    return {
      records: records.slice(0, PAGE_SIZE),
      next: next && new URL(next).origin === horizon ? next : null,
    };
  }

  // direction 'forward': resume from the persisted cursor (asc), so a
  // restart never re-scans or skips. First ever sync has no cursor and
  // seeds from the newest operations (desc). direction 'backfill' pages
  // older history from the minimum indexed token. Pages are clamped so
  // one call can never hammer public Horizon.
  async function syncOnce({ pages = 5, direction = 'forward' } = {}) {
    const n = Math.min(MAX_SYNC_PAGES, Math.max(1, Math.floor(pages) || 1));
    if (direction !== 'forward' && direction !== 'backfill') {
      throw new Error('direction must be forward or backfill');
    }
    let url;
    if (direction === 'backfill') {
      if (!data.backfillCursor) return snapshot({ added: 0, note: 'nothing indexed yet' });
      url = `${horizon}/operations?order=desc&limit=${PAGE_SIZE}&cursor=${data.backfillCursor}`;
    } else if (data.cursor) {
      url = `${horizon}/operations?order=asc&limit=${PAGE_SIZE}&cursor=${data.cursor}`;
    } else {
      url = `${horizon}/operations?order=desc&limit=${PAGE_SIZE}`;
    }
    let added = 0;
    let fetched = 0;
    for (let i = 0; i < n && url; i++) {
      const page = await fetchPage(url);
      fetched += page.records.length;
      added += ingest(page.records);
      url = page.records.length ? page.next : null;
      // Forward seed (desc, no cursor yet) must not walk the whole chain
      // backwards in one call beyond the requested pages — n already caps it.
    }
    data.lastSyncAt = now().toISOString();
    data.lastSyncAdded = added;
    data.lastSyncError = null;
    save();
    return snapshot({ added, fetched, direction });
  }

  function sync(opts) {
    if (!syncing) {
      syncing = syncOnce(opts)
        .catch((e) => {
          data.lastSyncError = String(e.message || e).slice(0, 200);
          try { save(); } catch { /* error already recorded in memory */ }
          throw e;
        })
        .finally(() => { syncing = null; });
    }
    return syncing;
  }

  function stats() {
    const rows = data.rows;
    const likely = rows.filter((r) => r.label === 'LIKELY_AGENT_PAYMENT');
    const possible = rows.filter((r) => r.label === 'POSSIBLE_AGENT_PAYMENT');
    const byType = {};
    for (const r of rows) byType[r.type] = (byType[r.type] || 0) + 1;
    const amounts = likely.map((r) => r.amountUsdc).filter(Boolean).sort((a, b) => a - b);
    const q = (f) => amounts.length ? +amounts[Math.min(amounts.length - 1, Math.floor(amounts.length * f))].toFixed(6) : null;
    const scoreDist = {};
    for (const r of rows) if (r.label !== 'OTHER') scoreDist[r.score] = (scoreDist[r.score] || 0) + 1;
    return {
      network, horizon,
      medianLikelyUsdc: amounts.length ? +median(amounts).toFixed(6) : null,
      p95LikelyUsdc: q(0.95), minLikelyUsdc: amounts.length ? +amounts[0].toFixed(6) : null,
      maxLikelyUsdc: amounts.length ? +amounts[amounts.length - 1].toFixed(6) : null,
      uniquePayees: new Set(likely.map((r) => r.payee).filter(Boolean)).size,
      avgConfidencePct: (likely.length + possible.length)
        ? Math.round(([...likely, ...possible].reduce((a, r) => a + r.score, 0) / (likely.length + possible.length)) * 10) : null,
      scoreDistribution: scoreDist,
      indexedTotal: data.seenTotal,
      retained: rows.length,
      rowCap: INDEX_ROW_CAP, scoredCap: INDEX_SCORED_CAP,
      scoredRetained: likely.length + possible.length,
      likely: likely.length,
      possible: possible.length,
      likelyVolumeUsdc: +likely.reduce((a, r) => a + Math.round((r.amountUsdc || 0) * 1e6), 0) / 1e6,
      uniquePayers: new Set(likely.map((r) => r.source).filter(Boolean)).size,
      cursor: data.cursor,
      backfillCursor: data.backfillCursor,
      newestAt: rows[0]?.at || null,
      oldestAt: rows[rows.length - 1]?.at || null,
      lastSyncAt: data.lastSyncAt,
      lastSyncAdded: data.lastSyncAdded,
      lastSyncError: data.lastSyncError,
      persistent: Boolean(file),
      byType,
    };
  }

  function snapshot(extra = {}) {
    const catalog = buildCatalog(data.rows);
    return {
      ...extra,
      stats: { ...stats(), catalogSize: catalog.length },
      catalog: catalog.slice(0, 50),
      history: buildHistory(data.rows),
      recent: data.rows.filter((r) => r.label !== 'OTHER').slice(0, 50),
    };
  }

  return {
    file, network, horizon,
    get data() { return data; },
    load, save, ingest, sync, stats, snapshot,
    catalog: () => buildCatalog(data.rows),
    history: (opts) => buildHistory(data.rows, opts),
  };
}
