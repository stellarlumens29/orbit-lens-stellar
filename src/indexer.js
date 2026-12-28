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
import { randomBytes, createHash } from 'node:crypto';
import { classifyOp, extractParties, KNOWN_STABLE_ISSUERS, KNOWN_STABLE_ISSUERS_BY_NETWORK } from './classify.js';
import { classifyEvidence } from './evidence.js';

export const INDEX_VERSION = 2;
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
const LABELS = new Set(['CANDIDATE_AGENT_PAYMENT', 'POSSIBLE_AGENT_PAYMENT', 'OTHER']);
const TIERS = new Set(['VERIFIED_PROTOCOL_SHAPE', 'STRONG_SAC_TRANSFER', 'CANDIDATE', 'POSSIBLE', 'COUNTEREVIDENCE', 'OTHER']);
export const CATALOG_TIERS = new Set(['VERIFIED_PROTOCOL_SHAPE', 'STRONG_SAC_TRANSFER', 'CANDIDATE']);

export function resolveIndexFile(env, root) {
  const raw = typeof env?.ORBIT_INDEX_FILE === 'string' ? env.ORBIT_INDEX_FILE.trim() : '';
  if (raw === 'none' || raw === 'off') return null;
  if (raw) return path.isAbsolute(raw) ? raw : path.resolve(root, raw);
  return path.join(root, '.orbit-index.json');
}

// Only the two public Horizon origins are ever fetched — an env value can
// pick mainnet/testnet, never point the indexer at an arbitrary host (SSRF).
export function resolveHorizon(env) {
  const net = String(env?.ORBIT_INDEX_NETWORK || 'mainnet').trim().toLowerCase();
  if (!Object.hasOwn(HORIZONS, net)) throw new Error('ORBIT_INDEX_NETWORK must be mainnet or testnet');
  return { network: net, horizon: HORIZONS[net] };
}

const tokenCmp = (a, b) => {
  const x = typeof a === 'string' && /^\d{1,25}$/.test(a) ? a.replace(/^0+(?=\d)/, '') : '0';
  const y = typeof b === 'string' && /^\d{1,25}$/.test(b) ? b.replace(/^0+(?=\d)/, '') : '0';
  if (x.length !== y.length) return x.length < y.length ? -1 : 1;
  return x < y ? -1 : x > y ? 1 : 0;
};

// Who received the money? Classic payments name `to`; Soroban transfers
// appear in asset_balance_changes (from/to per leg). Take the largest
// issuer-verified stablecoin credit leg that is not the source itself, so
// swap round-trips do not mint a fake catalog entry for the payer.
export function extractPayee(opIn, network = null) {
  const op = opIn && typeof opIn === 'object' ? opIn : {};
  const parties = extractParties(op, network);
  if (parties.payee) return parties.payee;
  if ((op.type === 'payment' || String(op.type || '').startsWith('path_payment'))
    && op.to && ACCOUNT_RE.test(op.to)) return op.to;
  // Balance-change fallback: issuer-verified stablecoin legs only.
  // The largest leg of ANY asset (fake USDC, XLM swap leg) must not
  // mint a catalog payee.
  const table = network === null ? KNOWN_STABLE_ISSUERS
    : Object.hasOwn(KNOWN_STABLE_ISSUERS_BY_NETWORK, network)
      ? KNOWN_STABLE_ISSUERS_BY_NETWORK[network] : {};
  const changes = Array.isArray(op.asset_balance_changes) ? op.asset_balance_changes : [];
  let best = null;
  for (const c of changes) {
    if (!c || typeof c !== 'object' || !ACCOUNT_RE.test(c.to || '')
      || c.to === op.source_account
      || (c.type && c.type !== 'transfer')) continue; // mint/burn mints no payee
    const issuers = table[String(c.asset_code || '').toUpperCase()] || [];
    if (!issuers.includes(c.asset_issuer || '')) continue;
    const amt = /^\d+(\.\d+)?$/.test(String(c.amount || '')) ? Number(c.amount) : 0;
    if (amt > 0 && (!best || amt > best.amt)) best = { to: c.to, amt };
  }
  return best ? best.to : null;
}

export function opToRow(opIn, network = null) {
  const op = opIn && typeof opIn === 'object' && !Array.isArray(opIn) ? opIn : {};
  const c = classifyOp(op, network);
  return {
    id: String(op.id),
    pagingToken: String(op.paging_token || op.id),
    tx: String(op.transaction_hash || ''),
    type: String(op.type || 'unknown').slice(0, 48),
    at: String(op.created_at || ''),
    source: ACCOUNT_RE.test(op.source_account || '') ? op.source_account : null,
    payer: c.payer,
    payee: c.payee || extractPayee(op, network),
    score: c.score,
    label: c.label,
    evidenceTier: c.evidenceTier,
    evidenceScore: null,
    evidenceStatus: c.label === 'CANDIDATE_AGENT_PAYMENT' ? 'pending' : 'not_applicable',
    protocol: null,
    function: null,
    contract: null,
    sponsor: null,
    confidence: c.confidence,
    confidencePct: c.confidencePct,
    amountUsdc: c.amountUsdc,
    reasons: c.reasons.slice(0, 6),
    counterevidence: c.counterevidence.slice(0, 6),
    checks: [],
  };
}

const EVIDENCE_STATUSES = new Set(['pending', 'graded', 'error', 'not_applicable']);
const strCap = (v, n) => (typeof v === 'string' ? v.slice(0, n) : null);
const acctOrNull = (v) => (v === null || v === undefined ? null
  : typeof v === 'string' && ACCOUNT_RE.test(v) ? v : undefined);

// Whitelist-reconstruct a row on load/ingest: unknown/secret-like extra
// fields from a hand-edited index file are dropped, every retained
// field is type/range checked, so the API/UI never render raw file data.
export function cleanRow(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  if (!ID_RE.test(r.id || '') || !ID_RE.test(r.pagingToken || '')
    || !TX_RE.test(r.tx || '')
    || typeof r.type !== 'string' || !r.type || r.type.length > 48
    || typeof r.at !== 'string' || Number.isNaN(Date.parse(r.at))
    || !LABELS.has(r.label)
    || !Number.isFinite(r.score) || r.score < 0 || r.score > 10) return null;
  const source = acctOrNull(r.source); const payer = acctOrNull(r.payer);
  const payee = acctOrNull(r.payee); const sponsor = acctOrNull(r.sponsor);
  const contract = acctOrNull(r.contract);
  if ([source, payer, payee, sponsor, contract].includes(undefined)) return null;
  if (r.evidenceTier !== undefined && !TIERS.has(r.evidenceTier)) return null;
  if (r.evidenceScore !== undefined && r.evidenceScore !== null
    && (!Number.isFinite(r.evidenceScore) || r.evidenceScore < 0 || r.evidenceScore > 100)) return null;
  if (r.amountUsdc !== null && r.amountUsdc !== undefined
    && (!Number.isFinite(r.amountUsdc) || r.amountUsdc < 0 || r.amountUsdc > 1e9)) return null;
  const strList = (v, cap, len) => (Array.isArray(v)
    ? v.filter((x) => typeof x === 'string').slice(0, cap).map((x) => x.slice(0, len)) : []);
  // Label/tier/status consistency: a hand-edited index file must not
  // mint a catalog/verified-looking row by pairing an OTHER label with
  // a VERIFIED tier, or a graded tier with no graded evidence behind it.
  const tier = r.evidenceTier || tierOf(r);
  const status = EVIDENCE_STATUSES.has(r.evidenceStatus) ? r.evidenceStatus
    : (r.label === 'CANDIDATE_AGENT_PAYMENT' ? 'pending' : 'not_applicable');
  const allowedTiers = {
    OTHER: ['OTHER', 'COUNTEREVIDENCE'],
    POSSIBLE_AGENT_PAYMENT: ['POSSIBLE', 'COUNTEREVIDENCE'],
    CANDIDATE_AGENT_PAYMENT: ['CANDIDATE', 'STRONG_SAC_TRANSFER',
      'VERIFIED_PROTOCOL_SHAPE', 'COUNTEREVIDENCE'],
  };
  if (!allowedTiers[r.label]?.includes(tier)) return null;
  if ((tier === 'VERIFIED_PROTOCOL_SHAPE' || tier === 'STRONG_SAC_TRANSFER')
    && (status !== 'graded' || !Number.isFinite(r.evidenceScore)
      || !payee || !payer || payee === payer)) return null;
  if (tier === 'VERIFIED_PROTOCOL_SHAPE' && r.evidenceScore < 80) return null;
  if (status === 'graded' && r.label !== 'CANDIDATE_AGENT_PAYMENT') return null;
  // Display-only fields: control characters reject the row, overlong
  // values truncate (strCap below) instead of dropping a valid row.
  if (r.protocol !== undefined && r.protocol !== null
    && (typeof r.protocol !== 'string'
      || /[\u0000-\u001f\u007f]/.test(r.protocol))) return null;
  if (r.function !== undefined && r.function !== null
    && (typeof r.function !== 'string'
      || /[\u0000-\u001f\u007f]/.test(r.function))) return null;
  return {
    id: r.id, pagingToken: r.pagingToken, tx: r.tx, type: r.type, at: r.at,
    source, payer, payee, sponsor, contract,
    score: r.score, label: r.label,
    evidenceTier: tier,
    evidenceScore: r.evidenceScore ?? null,
    evidenceStatus: status,
    evidenceAttempts: Number.isInteger(r.evidenceAttempts)
      ? Math.min(10, Math.max(0, r.evidenceAttempts)) : 0,
    protocol: strCap(r.protocol, 160),
    function: strCap(r.function, 64),
    confidence: strCap(r.confidence, 32),
    confidencePct: Number.isFinite(r.confidencePct)
      ? Math.min(100, Math.max(0, r.confidencePct)) : r.score * 10,
    amountUsdc: r.amountUsdc ?? null,
    reasons: strList(r.reasons, 6, 160),
    counterevidence: strList(r.counterevidence, 6, 200),
    checks: Array.isArray(r.checks) ? r.checks
      .filter((c) => c && typeof c.id === 'string'
        && ['pass', 'fail', 'unknown'].includes(c.status))
      .slice(0, 16)
      .map((c) => ({ id: c.id.slice(0, 40), status: c.status,
        label: strCap(c.label, 120) || '', detail: strCap(c.detail, 240) || '' })) : [],
  };
}
function validRow(r) { return cleanRow(r) !== null; }

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

// The catalog is derived, never hand-written: one entry per payee that
// received at least one candidate-or-better SAC-transfer-shaped payment.
// Classic/path possible payments never mint an entry, and a candidate
// demoted by envelope evidence to COUNTEREVIDENCE is removed from the
// catalog entirely. Volume/median count catalog-tier rows only.
export function tierOf(r) {
  if (!r || typeof r !== 'object') return 'OTHER';
  if (TIERS.has(r.evidenceTier)) return r.evidenceTier;
  if (r.label === 'CANDIDATE_AGENT_PAYMENT' || r.label === 'LIKELY_AGENT_PAYMENT') return 'CANDIDATE';
  if (r.label === 'POSSIBLE_AGENT_PAYMENT') return 'POSSIBLE';
  return 'OTHER';
}
export function buildCatalog(rows) {
  const byPayee = new Map();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || typeof r !== 'object') continue;
    const tier = tierOf(r);
    if (!CATALOG_TIERS.has(tier) || !r.payee || r.payee === r.payer || r.payee === r.source) continue;
    let e = byPayee.get(r.payee);
    if (!e) {
      e = { payee: r.payee, payments: 0, verified: 0, strong: 0, candidate: 0,
        volumeMicro: 0, amounts: [], payers: new Set(), sponsors: new Set(),
        evidenceSum: 0, evidenceCount: 0, scoreSum: 0,
        firstSeen: r.at, lastSeen: r.at, sampleTx: r.tx, bestTier: tier };
      byPayee.set(r.payee, e);
    }
    e.payments++;
    if (tier === 'VERIFIED_PROTOCOL_SHAPE') e.verified++;
    else if (tier === 'STRONG_SAC_TRANSFER') e.strong++;
    else e.candidate++;
    if (Number.isFinite(r.amountUsdc) && r.amountUsdc > 0 && r.amountUsdc <= 1e9) { e.volumeMicro += Math.round(r.amountUsdc * 1e6); e.amounts.push(r.amountUsdc); }
    if (r.payer || r.source) e.payers.add(r.payer || r.source);
    if (r.sponsor) e.sponsors.add(r.sponsor);
    if (Number.isFinite(r.evidenceScore) && r.evidenceScore >= 0 && r.evidenceScore <= 100) { e.evidenceSum += r.evidenceScore; e.evidenceCount++; }
    e.scoreSum += Number.isFinite(r.score) ? r.score : 0;
    const rank = { VERIFIED_PROTOCOL_SHAPE: 3, STRONG_SAC_TRANSFER: 2, CANDIDATE: 1 };
    if (rank[tier] > rank[e.bestTier]) e.bestTier = tier;
    if (Date.parse(r.at) < Date.parse(e.firstSeen)) e.firstSeen = r.at;
    if (Date.parse(r.at) > Date.parse(e.lastSeen)) { e.lastSeen = r.at; e.sampleTx = r.tx; }
  }
  return [...byPayee.values()].map((e) => ({
      payee: e.payee, payments: e.payments,
      verified: e.verified, strong: e.strong, candidate: e.candidate,
      likely: e.payments, possible: 0, bestTier: e.bestTier,
      volumeUsdc: +(e.volumeMicro / 1e6).toFixed(6),
      medianUsdc: e.amounts.length ? +median(e.amounts).toFixed(6) : null,
      minUsdc: e.amounts.length ? +e.amounts.reduce((a, b) => Math.min(a, b)).toFixed(6) : null,
      maxUsdc: e.amounts.length ? +e.amounts.reduce((a, b) => Math.max(a, b)).toFixed(6) : null,
      avgEvidenceScore: e.evidenceCount ? Math.round(e.evidenceSum / e.evidenceCount) : null,
      avgConfidencePct: e.evidenceCount ? Math.round(e.evidenceSum / e.evidenceCount)
        : Math.round((e.scoreSum / e.payments) * 10),
      uniquePayers: e.payers.size, uniqueSponsors: e.sponsors.size,
      avgScore: +(e.scoreSum / e.payments).toFixed(1),
      firstSeen: e.firstSeen, lastSeen: e.lastSeen, sampleTx: e.sampleTx,
    }))
    .sort((a, b) => b.verified - a.verified || b.strong - a.strong
      || b.candidate - a.candidate || b.volumeUsdc - a.volumeUsdc);
}


// History time-series derived from indexed rows (free, no extra source).
// Bucket width adapts to the retained window unless explicitly requested:
// <=2h span -> 5m, <=48h -> 1h, else 1d. Empty buckets inside the window
// are emitted as zeros so the chart never invents continuity.
export function buildHistory(rows, opts = {}) {
  const { bucketMinutes = null, limitBuckets: limitIn = 96 } =
    opts && typeof opts === 'object' ? opts : {};
  const limitBuckets = Number.isInteger(limitIn)
    ? Math.min(512, Math.max(1, limitIn)) : 96;
  const safeRows = (Array.isArray(rows) ? rows : [])
    .filter((r) => r && typeof r === 'object' && typeof r.at === 'string');
  const scored = safeRows.filter((r) => r.label !== 'OTHER' && !Number.isNaN(Date.parse(r.at)));
  const all = safeRows.filter((r) => !Number.isNaN(Date.parse(r.at)));
  if (!all.length) return { bucketMinutes: bucketMinutes || 60, buckets: [] };
  const times = all.map((r) => Date.parse(r.at));
  const minTime = times.reduce((a, b) => Math.min(a, b));
  const maxTime = times.reduce((a, b) => Math.max(a, b));
  const spanMin = Math.max(1, (maxTime - minTime) / 60000);
  let bm = bucketMinutes;
  if (![5, 15, 60, 360, 1440].includes(bm)) {
    bm = spanMin <= 120 ? 5 : spanMin <= 2880 ? 60 : 1440;
  }
  const sizeMs = bm * 60000;
  const start = Math.floor(minTime / sizeMs) * sizeMs;
  const end = Math.floor(maxTime / sizeMs) * sizeMs;
  const count = Math.min(limitBuckets, Math.floor((end - start) / sizeMs) + 1);
  const firstStart = end - (count - 1) * sizeMs;
  const buckets = Array.from({ length: count }, (_, i) => ({
    start: new Date(firstStart + i * sizeMs).toISOString(),
    ops: 0, verified: 0, strong: 0, candidate: 0, likely: 0, possible: 0, counterevidence: 0, volumeMicro: 0, amounts: [],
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
    const tier = tierOf(r);
    if (CATALOG_TIERS.has(tier)) {
      b.likely++;
      if (tier === 'VERIFIED_PROTOCOL_SHAPE') b.verified++;
      else if (tier === 'STRONG_SAC_TRANSFER') b.strong++;
      else b.candidate++;
      if (Number.isFinite(r.amountUsdc) && r.amountUsdc > 0 && r.amountUsdc <= 1e9) { b.volumeMicro += Math.round(r.amountUsdc * 1e6); b.amounts.push(r.amountUsdc); }
    } else if (tier === 'COUNTEREVIDENCE') b.counterevidence++;
    else b.possible++;
    if (r.source) b.payers.add(r.source);
    if (r.payee) b.payees.add(r.payee);
    b.scoreSum += Number.isFinite(r.score) ? r.score : 0; b.scored++;
  }
  return {
    bucketMinutes: bm,
    buckets: buckets.map((b) => ({
      start: b.start, ops: b.ops, verified: b.verified, strong: b.strong, candidate: b.candidate, likely: b.likely, possible: b.possible, counterevidence: b.counterevidence,
      volumeUsdc: +(b.volumeMicro / 1e6).toFixed(6),
      medianUsdc: b.amounts.length ? +median(b.amounts).toFixed(6) : null,
      uniquePayers: b.payers.size, uniquePayees: b.payees.size,
      avgScore: b.scored ? +(b.scoreSum / b.scored).toFixed(1) : null,
      avgConfidencePct: b.scored ? Math.round((b.scoreSum / b.scored) * 10) : null,
    })),
  };
}

export function queryCatalog(catalog, opts = {}) {
  const { q = '', sort = 'likely', minLikely = 0, limit = 50 } =
    opts && typeof opts === 'object' ? opts : {};
  const needle = String(q || '').trim().toUpperCase().slice(0, 128);
  const sorts = {
    likely: (a, b) => (b.verified||0) - (a.verified||0) || (b.strong||0) - (a.strong||0) || (b.likely||0) - (a.likely||0) || (b.volumeUsdc||0) - (a.volumeUsdc||0),
    evidence: (a, b) => (b.avgEvidenceScore||0) - (a.avgEvidenceScore||0) || (b.likely||0) - (a.likely||0),
    volume: (a, b) => (b.volumeUsdc||0) - (a.volumeUsdc||0),
    median: (a, b) => (b.medianUsdc || 0) - (a.medianUsdc || 0),
    recent: (a, b) => (Date.parse(b.lastSeen) || 0) - (Date.parse(a.lastSeen) || 0),
    payers: (a, b) => (b.uniquePayers||0) - (a.uniquePayers||0) || (b.likely||0) - (a.likely||0),
    confidence: (a, b) => (b.avgConfidencePct || 0) - (a.avgConfidencePct || 0),
  };
  const n = Math.min(500, Math.max(1, Math.floor(Number(limit)) || 50));
  const minL = Number.isFinite(Number(minLikely)) ? Math.max(0, Math.floor(Number(minLikely))) : 0;
  return [...(Array.isArray(catalog) ? catalog : [])]
    .filter((c) => c && typeof c.payee === 'string' && c.likely >= minL)
    .filter((c) => !needle || c.payee.toUpperCase().includes(needle))
    .sort(Object.hasOwn(sorts, sort) ? sorts[sort] : sorts.likely)
    .slice(0, n);
}

// CSV with formula-injection guard: cells starting = + - @ get a leading '.
export function toCsv(rows, columns) {
  const cell = (v) => {
    let t = v === null || v === undefined ? '' : String(v);
    // Formula injection incl. leading-whitespace and DDE starters;
    // header names get the same treatment as cells.
    if (/^[\s\u00a0\u2000-\u200b\ufeff]*[=+\-@|%]/.test(t)
      || /^[\t\r]/.test(t) || /^'\s*[=+\-@|%]/.test(t)) t = "'" + t;
    return /[",\n\r]/.test(t) ? '"' + t.replaceAll('"', '""') + '"' : t;
  };
  const cols = Array.isArray(columns) ? columns : [];
  return [cols.map(cell).join(','),
    ...(Array.isArray(rows) ? rows : []).map((r) => cols.map((c) => cell(r?.[c])).join(','))].join('\n') + '\n';
}

// Two-tier retention: mainnet makes ~100 ops/sec, so a flat cap would
// churn the whole index every couple of minutes and the catalog with it.
// Scored rows (likely/possible agent payments) are kept long-term;
// unscored operations roll in a bounded recent window.
export function pruneRows(rows) {
  const sorted = (Array.isArray(rows) ? rows : [])
    .filter((r) => r && typeof r === 'object')
    .sort((a, b) => tokenCmp(b.pagingToken, a.pagingToken));
  let other = 0; let scored = 0;
  return sorted.filter((r) => (r.label === 'OTHER'
    ? ++other <= INDEX_ROW_CAP
    : ++scored <= INDEX_SCORED_CAP));
}

// Verifiable pruning: retention caps are a storage policy, not silent
// data loss. Every pruned row is folded into a SHA-256 hash chain
// (prevChain + row digest, oldest first) persisted with the index, so
// anyone can check how many rows were pruned and that the checkpoint
// commits to exactly those rows — tampering with the count or chain
// breaks recomputation. Raw rows roll; the commitment never does.
export const PRUNE_GENESIS = 'orbit-lens-prune-genesis-v1';
export function rowDigest(rIn) {
  const r = rIn && typeof rIn === 'object' ? rIn : {};
  return createHash('sha256').update([r.id || '', r.pagingToken || '', r.tx || '',
    r.at || '', r.label || '', r.evidenceTier || '', r.amountUsdc ?? '',
    r.payer || '', r.payee || ''].join('|')).digest('hex');
}
export function foldPruneChain(prevChain, prunedRows) {
  let chain = prevChain || PRUNE_GENESIS;
  const oldestFirst = (Array.isArray(prunedRows) ? prunedRows : [])
    .filter((r) => r && typeof r === 'object')
    .sort((a, b) => tokenCmp(a.pagingToken, b.pagingToken));
  for (const r of oldestFirst) {
    chain = createHash('sha256').update(chain + '|' + rowDigest(r)).digest('hex');
  }
  return chain;
}
export function pruneWithProof(rows, prevChain) {
  const safeRows = (Array.isArray(rows) ? rows : []).filter((r) => r && typeof r === 'object');
  const kept = pruneRows(safeRows);
  const keptSet = new Set(kept);
  const pruned = safeRows.filter((r) => !keptSet.has(r));
  return { kept, pruned, chain: foldPruneChain(prevChain, pruned) };
}

// v1 rows used LIKELY for classic/path payments. Migrate honestly:
// only invoke rows stay candidates; classic/path become possible;
// self path conversions become counter-evidence OTHER.
export function migrateRow(r) {
  if (!r || typeof r !== 'object') return r;
  const out = { ...r };
  if (out.label === 'LIKELY_AGENT_PAYMENT') {
    if (out.type === 'invoke_host_function') {
      out.label = 'CANDIDATE_AGENT_PAYMENT'; out.evidenceTier = out.evidenceTier || 'CANDIDATE';
      out.evidenceStatus = out.evidenceStatus || 'pending';
    } else if (String(out.type || '').startsWith('path_payment') && out.payee && out.payee === out.source) {
      out.label = 'OTHER'; out.evidenceTier = 'COUNTEREVIDENCE';
      out.counterevidence = ['path payment to self is a DEX conversion, not a payment'];
    } else {
      out.label = 'POSSIBLE_AGENT_PAYMENT'; out.evidenceTier = out.evidenceTier || 'POSSIBLE';
    }
  }
  out.payer = out.payer || null;
  out.evidenceTier = out.evidenceTier || tierOf(out);
  out.evidenceScore = out.evidenceScore ?? null;
  out.evidenceStatus = out.evidenceStatus
    || (out.label === 'CANDIDATE_AGENT_PAYMENT' ? 'pending' : 'not_applicable');
  out.counterevidence = Array.isArray(out.counterevidence) ? out.counterevidence : [];
  out.checks = Array.isArray(out.checks) ? out.checks : [];
  return out;
}

function defaults(network, horizon) {
  return {
    version: INDEX_VERSION, network, horizon,
    cursor: null, // max paging_token indexed (forward sync resumes here)
    backfillCursor: null, // min paging_token indexed (older history)
    seenTotal: 0, // operations ever indexed, including pruned rows
    prunedTotal: 0, // rows rolled out by retention caps
    pruneChain: PRUNE_GENESIS, // hash-chain commitment to pruned rows
    lastSyncAt: null, lastSyncAdded: 0, lastSyncError: null,
    seedIncomplete: false, // seed (desc) walk not finished: forward cursor must not skip older seed pages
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
  if (HORIZONS[network] !== horizon) {
    throw new Error('indexer network and horizon must match (mainnet/testnet)');
  }
  let data = defaults(network, horizon);
  let syncing = null; // in-flight sync promise
  let pendingSync = null; // one queued sync (latest opts win)

  function load() {
    if (!file || !fs.existsSync(file)) { data = defaults(network, horizon); return data; }
    try {
      if (fs.statSync(file).size > 64 * 1024 * 1024) throw new Error('index file too large');
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('index file is not a JSON object');
      }
      // Rows/cursors from another network must never be presented as
      // this network's evidence: quarantine on mismatch, start empty.
      if ((parsed.network !== undefined && parsed.network !== network)
        || (parsed.horizon !== undefined && parsed.horizon !== horizon)
        || (parsed.version !== undefined && parsed.version !== 1
          && parsed.version !== INDEX_VERSION)) {
        throw new Error(`index file network/horizon/version mismatch (file=${parsed.network}/${parsed.horizon}/v${parsed.version}, configured=${network}/${horizon}/v${INDEX_VERSION})`);
      }
      const d = defaults(network, horizon);
      if (ID_RE.test(parsed.cursor || '')) d.cursor = parsed.cursor;
      if (ID_RE.test(parsed.backfillCursor || '')) d.backfillCursor = parsed.backfillCursor;
      if (Number.isSafeInteger(parsed.seenTotal) && parsed.seenTotal >= 0) d.seenTotal = parsed.seenTotal;
      if (Number.isSafeInteger(parsed.prunedTotal) && parsed.prunedTotal >= 0) d.prunedTotal = parsed.prunedTotal;
      if (parsed.pruneChain === PRUNE_GENESIS || /^[0-9a-f]{64}$/.test(parsed.pruneChain || '')) d.pruneChain = parsed.pruneChain;
      if (typeof parsed.lastSyncAt === 'string' && !Number.isNaN(Date.parse(parsed.lastSyncAt))) {
        d.lastSyncAt = new Date(parsed.lastSyncAt).toISOString();
      }
      if (typeof parsed.lastSyncError === 'string') {
        d.lastSyncError = parsed.lastSyncError.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200);
      }
      if (Number.isSafeInteger(parsed.lastSyncAdded) && parsed.lastSyncAdded >= 0) {
        d.lastSyncAdded = parsed.lastSyncAdded;
      }
      if (typeof parsed.seedIncomplete === 'boolean') d.seedIncomplete = parsed.seedIncomplete;
      if (Array.isArray(parsed.rows)) {
        const seen = new Set();
        d.rows = pruneRows(parsed.rows.slice(0, INDEX_ROW_CAP + INDEX_SCORED_CAP)
          .map((r) => cleanRow(migrateRow(r)))
          .filter((r) => r && !seen.has(r.id) && seen.add(r.id)));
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
    if (Buffer.byteLength(payload) > 64 * 1024 * 1024) throw new Error('index payload too large');
    let fd;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600);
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
  function ingest(ops, { advanceCursor = true } = {}) {
    const known = new Set(data.rows.map((r) => r.id));
    let added = 0;
    for (const op of Array.isArray(ops) ? ops.slice(0, PAGE_SIZE) : []) {
      if (!op || !ID_RE.test(String(op.id || '')) || known.has(String(op.id))) continue;
      const row = cleanRow(opToRow(op, network));
      if (!row) continue;
      known.add(row.id);
      data.rows.push(row);
      added++;
    }
    if (added) {
      const fetchedMax = data.rows.reduce(
        (m, r) => (tokenCmp(r.pagingToken, m) > 0 ? r.pagingToken : m), '0');
      const fetchedMin = data.rows.reduce(
        (m, r) => (tokenCmp(r.pagingToken, m) < 0 ? r.pagingToken : m), fetchedMax);
      const proof = pruneWithProof(data.rows, data.pruneChain);
      data.rows = proof.kept;
      data.prunedTotal += proof.pruned.length;
      data.pruneChain = proof.chain;
      data.seenTotal += added;
      if (advanceCursor && (!data.cursor || tokenCmp(fetchedMax, data.cursor) > 0)) data.cursor = fetchedMax;
      if (!data.backfillCursor || tokenCmp(fetchedMin, data.backfillCursor) < 0) {
        data.backfillCursor = fetchedMin;
      }
    }
    return added;
  }

  async function fetchPage(url) {
    const r = await fetchFn(url, { signal: AbortSignal.timeout(15000), redirect: 'error' });
    if (!r.ok) throw new Error('horizon ' + r.status);
    const j = await r.json();
    const records = j?._embedded?.records;
    if (!Array.isArray(records)) throw new Error('horizon returned no operations');
    const next = j?._links?.next?.href;
    // Follow pagination only to the operations collection on the same
    // Horizon origin: a compromised upstream must not steer the
    // indexer to arbitrary same-origin endpoints.
    let safeNext = null;
    if (typeof next === 'string') {
      try {
        const u = new URL(next);
        if (u.origin === horizon && u.pathname === '/operations'
          && !u.username && !u.password && !u.hash) safeNext = u.href;
      } catch { safeNext = null; }
    }
    return { records: records.slice(0, PAGE_SIZE), next: safeNext };
  }

  // Envelope evidence grading for pending candidates. Bounded per call
  // (default 16 tx fetches, concurrency 4) so auto-sync never hammers
  // Horizon; results persist on the row, demoted counter-evidence rows
  // leave the catalog/history candidate counts immediately.
  async function enrichEvidence({ limit = 16 } = {}) {
    const n = Math.min(64, Math.max(0, Math.floor(limit) || 0));
    const pending = data.rows.filter((r) => r.label === 'CANDIDATE_AGENT_PAYMENT'
      && (r.evidenceStatus === 'pending'
        || (r.evidenceStatus === 'error' && (r.evidenceAttempts || 0) < 3))).slice(0, n);
    let graded = 0;
    const byTx = new Map();
    for (const r of pending) {
      if (!byTx.has(r.tx)) byTx.set(r.tx, []);
      byTx.get(r.tx).push(r);
    }
    const txs = [...byTx.keys()];
    let cursor = 0;
    async function worker() {
      while (cursor < txs.length) {
        const hash = txs[cursor++];
        try {
          const [txRes, opRes] = await Promise.all([
            fetchFn(`${horizon}/transactions/${hash}`, { signal: AbortSignal.timeout(15000) }),
            fetchFn(`${horizon}/transactions/${hash}/operations?limit=200`, { signal: AbortSignal.timeout(15000) }),
          ]);
          if (!txRes.ok) throw new Error('horizon tx ' + txRes.status);
          const tx = await txRes.json();
          if (tx?.hash !== hash) throw new Error('horizon returned a different transaction hash');
          // Ops read failure is a grading error (retryable), never a
          // silent balance-unknown grade.
          if (!opRes.ok) throw new Error('horizon operations ' + opRes.status);
          const ops = (await opRes.json())?._embedded?.records;
          if (!Array.isArray(ops)) throw new Error('horizon operations malformed');
          for (const row of byTx.get(hash)) {
            // Exact operation only: grading a different op of the same
            // tx would promote/demote on someone else's shape.
            const op = ops.find((o) => o && String(o.id) === row.id) || null;
            if (!op) {
              // Exact op beyond the first 200: unknown, not demoted.
              row.evidenceStatus = 'error';
              row.evidenceAttempts = (row.evidenceAttempts || 0) + 1;
              row.counterevidence = ['exact operation not in first 200 operations; evidence unknown'];
              continue;
            }
            const e = classifyEvidence(tx, { network, op });
            row.evidenceTier = e.tier;
            row.evidenceScore = e.evidenceScore;
            row.evidenceStatus = 'graded';
            row.protocol = typeof e.protocol === 'string' ? e.protocol.slice(0, 160) : null;
            row.function = typeof e.function === 'string' ? e.function.slice(0, 64) : null;
            row.contract = e.contract;
            row.sponsor = e.sponsor;
            if (e.payer) row.payer = e.payer;
            if (e.payee) row.payee = e.payee;
            if (Number.isFinite(e.amountUsdc) && e.amountUsdc >= 0 && e.amountUsdc <= 1e9) {
              row.amountUsdc = e.amountUsdc;
            }
            row.checks = (Array.isArray(e.checks) ? e.checks : []).slice(0, 16)
              .map((c) => ({ id: String(c.id || '').slice(0, 40), status: c.status,
                label: String(c.label || '').slice(0, 120),
                detail: String(c.detail || '').slice(0, 240) }));
            row.counterevidence = (Array.isArray(e.counterevidence) ? e.counterevidence : [])
              .filter((x) => typeof x === 'string').slice(0, 6)
              .map((x) => x.slice(0, 200));
            row.reasons = e.checks.filter((c) => c.status === 'pass').map((c) => c.label).slice(0, 6);
            graded++;
          }
        } catch (err) {
          for (const row of byTx.get(hash)) {
            row.evidenceStatus = 'error';
            row.evidenceAttempts = (row.evidenceAttempts || 0) + 1;
            row.counterevidence = ['evidence fetch failed: ' + String(err.message || err).slice(0, 120)];
          }
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, txs.length) }, worker));
    if (graded || pending.length) save();
    return { graded, pending: data.rows.filter((r) => r.evidenceStatus === 'pending').length };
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
    // Seed walk: first sync pages DESC from newest. Until that walk
    // finishes its requested pages, the forward cursor must NOT jump
    // to the newest token — a failure on seed page 2 would otherwise
    // make every restart forward-sync past the unfetched older pages.
    const seeding = direction === 'forward' && (!data.cursor || data.seedIncomplete);
    if (direction === 'backfill') {
      if (!data.backfillCursor) return snapshot({ added: 0, note: 'nothing indexed yet' });
      url = `${horizon}/operations?order=desc&limit=${PAGE_SIZE}&cursor=${data.backfillCursor}`;
    } else if (seeding) {
      data.seedIncomplete = true;
      url = data.backfillCursor
        ? `${horizon}/operations?order=desc&limit=${PAGE_SIZE}&cursor=${data.backfillCursor}`
        : `${horizon}/operations?order=desc&limit=${PAGE_SIZE}`;
    } else {
      url = `${horizon}/operations?order=asc&limit=${PAGE_SIZE}&cursor=${data.cursor}`;
    }
    let added = 0;
    let fetched = 0;
    let seedMax = data.cursor;
    for (let i = 0; i < n && url; i++) {
      const page = await fetchPage(url);
      fetched += page.records.length;
      for (const rec of page.records) {
        const tok = String(rec?.paging_token || rec?.id || '');
        if (ID_RE.test(tok) && (!seedMax || tokenCmp(tok, seedMax) > 0)) seedMax = tok;
      }
      added += ingest(page.records, { advanceCursor: !seeding });
      url = page.records.length ? page.next : null;
    }
    if (seeding) {
      // Seed walk completed its pages: now the forward cursor may
      // advance to the newest token seen during seeding.
      if (seedMax) data.cursor = seedMax;
      data.seedIncomplete = false;
    }
    data.lastSyncAt = now().toISOString();
    data.lastSyncAdded = added;
    data.lastSyncError = null;
    let evidence = null;
    try { evidence = await enrichEvidence({ limit: 16 }); } catch { /* triage still valid */ }
    save();
    return snapshot({ added, fetched, direction, evidence });
  }

  function runSync(opts) {
    return syncOnce(opts).catch((e) => {
      data.lastSyncError = String(e.message || e).slice(0, 200);
      try { save(); } catch { /* error already recorded in memory */ }
      throw e;
    });
  }
  function sync(opts) {
    if (!syncing) {
      syncing = runSync(opts).finally(() => {
        syncing = null;
        if (pendingSync) {
          const next = pendingSync; pendingSync = null;
          sync(next.opts).then(next.resolve, next.reject);
        }
      });
      return syncing;
    }
    // A sync is already running with possibly different opts (auto
    // forward vs manual backfill): queue one follow-up instead of
    // silently returning the wrong direction's result. Further calls
    // coalesce into that slot so auto-sync cannot queue unboundedly.
    if (!pendingSync) {
      pendingSync = { opts, resolve: null, reject: null, promise: null };
      pendingSync.promise = new Promise((resolve, reject) => {
        pendingSync.resolve = resolve; pendingSync.reject = reject;
      });
    } else if (pendingSync.opts?.direction === opts?.direction) {
      pendingSync.opts = opts;
    }
    // Different direction: keep the queued (manual) intent; the later
    // caller shares its result instead of silently replacing it.
    return pendingSync.promise;
  }

  function stats() {
    const rows = data.rows;
    const catalogRows = rows.filter((r) => CATALOG_TIERS.has(tierOf(r)));
    const verified = rows.filter((r) => tierOf(r) === 'VERIFIED_PROTOCOL_SHAPE');
    const strong = rows.filter((r) => tierOf(r) === 'STRONG_SAC_TRANSFER');
    const candidate = rows.filter((r) => tierOf(r) === 'CANDIDATE');
    const counter = rows.filter((r) => tierOf(r) === 'COUNTEREVIDENCE');
    const likely = catalogRows;
    const possible = rows.filter((r) => r.label === 'POSSIBLE_AGENT_PAYMENT');
    const byType = Object.create(null);
    for (const r of rows) { const t = String(r.type || 'unknown').slice(0, 48); byType[t] = (byType[t] || 0) + 1; }
    const amounts = likely.map((r) => r.amountUsdc)
      .filter((x) => Number.isFinite(x) && x > 0 && x <= 1e9).sort((a, b) => a - b);
    const q = (f) => amounts.length ? +amounts[Math.min(amounts.length - 1, Math.floor(amounts.length * f))].toFixed(6) : null;
    const scoreDist = Object.create(null);
    for (const r of rows) if (r.label !== 'OTHER') scoreDist[r.score] = (scoreDist[r.score] || 0) + 1;
    return {
      network, horizon,
      medianLikelyUsdc: amounts.length ? +median(amounts).toFixed(6) : null,
      p95LikelyUsdc: q(0.95), minLikelyUsdc: amounts.length ? +amounts[0].toFixed(6) : null,
      maxLikelyUsdc: amounts.length ? +amounts[amounts.length - 1].toFixed(6) : null,
      uniquePayees: new Set(likely.map((r) => r.payee).filter(Boolean)).size,
      avgConfidencePct: (() => { const g = rows.filter((r) => Number.isFinite(r.evidenceScore) && r.evidenceScore >= 0 && r.evidenceScore <= 100);
        return g.length ? Math.round(g.reduce((a, r) => a + r.evidenceScore, 0) / g.length) : null; })(),
      avgEvidenceScore: (() => { const g = rows.filter((r) => Number.isFinite(r.evidenceScore) && r.evidenceScore >= 0 && r.evidenceScore <= 100);
        return g.length ? Math.round(g.reduce((a, r) => a + r.evidenceScore, 0) / g.length) : null; })(),
      evidenceGraded: rows.filter((r) => r.evidenceStatus === 'graded').length,
      evidencePending: rows.filter((r) => r.evidenceStatus === 'pending').length,
      scoreDistribution: scoreDist,
      indexedTotal: data.seenTotal,
      retained: rows.length,
      rowCap: INDEX_ROW_CAP, scoredCap: INDEX_SCORED_CAP,
      prunedTotal: data.prunedTotal, pruneChain: data.pruneChain,
      // Scored = retained rows triaged above OTHER (candidate label,
      // including envelope-demoted counter-evidence, plus possible).
      // likely+possible alone understated it by the demoted rows.
      scoredRetained: rows.filter((r) => r.label !== 'OTHER').length,
      verified: verified.length, strong: strong.length, candidate: candidate.length,
      counterevidence: counter.length,
      // Counter-evidence has two sources that must never be summed
      // against the envelope-graded denominator: rows demoted by
      // envelope grading (evidenceStatus graded) and rows triaged
      // COUNTEREVIDENCE at Horizon-shape level, never envelope-graded
      // (self/path conversions). counterevidenceGraded +
      // counterevidenceTriage == counterevidence, always; only the
      // graded part belongs in any "envelopes graded" breakdown.
      counterevidenceGraded: counter.filter((r) => r.evidenceStatus === 'graded').length,
      counterevidenceTriage: counter.filter((r) => r.evidenceStatus !== 'graded').length,
      other: rows.filter((r) => tierOf(r) === 'OTHER').length,
      // Denominators, stated once so no surface has to guess:
      // indexedTotal is cumulative operations ever seen (incl. pruned);
      // every tier/label count above is over retained rows only.
      denominators: {
        indexedTotal: 'cumulative operations ever indexed, including pruned rows',
        tierCounts: 'retained rows only (retained field), window oldestAt..newestAt',
        evidenceGraded: 'retained candidate-label rows whose envelope was decoded and graded',
      },
      likely: likely.length,
      possible: possible.length,
      likelyVolumeUsdc: +likely.reduce((a, r) => a + (Number.isFinite(r.amountUsdc) && r.amountUsdc > 0 && r.amountUsdc <= 1e9 ? Math.round(r.amountUsdc * 1e6) : 0), 0) / 1e6,
      uniquePayers: new Set(likely.map((r) => r.payer || r.source).filter(Boolean)).size,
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
      recent: data.rows.filter((r) => r.label !== 'OTHER')
        .sort((a, b) => (b.evidenceScore ?? -1) - (a.evidenceScore ?? -1)
          || tokenCmp(b.pagingToken, a.pagingToken)).slice(0, 50),
    };
  }

  return {
    file, network, horizon,
    get data() { return data; },
    load, save, ingest, sync, stats, snapshot, enrichEvidence,
    catalog: () => buildCatalog(data.rows),
    history: (opts) => buildHistory(data.rows, opts),
  };
}
