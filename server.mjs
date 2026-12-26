import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluate, receiptHash, validatePolicyPatch } from './src/policy.js';
import { verifyAndSettle, facilitatorReady } from './src/facilitator.js';
import { classifyOp, aggregate } from './src/classify.js';
import { classifyEvidence } from './src/evidence.js';
import { loadKeys, settleReceipt, PROOF_FILE } from './src/settle.js';
import { DOCS, TESTNET, paymentRequired, paymentRequiredHeader } from './src/stellar.js';
import { rpcUsdcEvents } from './src/rpc.js';
import { resolveAuthConfig, isAuthorized } from './src/auth.js';
import { createRateLimiter, classifyRequest, requestCost, clientIp } from './src/ratelimit.js';
import { createStateStore, resolveStateFile } from './src/state.js';
import { createSerialQueue } from './src/queue.js';
import { createIndexer, resolveIndexFile, resolveHorizon, queryCatalog, toCsv } from './src/indexer.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const HOST = process.env.HOST || '127.0.0.1';

// Fail closed before anything listens: a non-loopback bind without
// ORBIT_TOKEN would expose unauthenticated policy/spend endpoints.
let auth;
try {
  auth = resolveAuthConfig({ host: HOST, token: process.env.ORBIT_TOKEN });
} catch (e) {
  console.error('[orbit] ' + e.message);
  process.exit(1);
}

// Policy, ledger, approvals and the facilitator replay guard persist across
// restarts (.orbit-state.json, atomic writes; ORBIT_STATE_FILE=none for
// pure in-memory). `state` is the store's live object — mutate it, then
// persist().
const store = createStateStore(resolveStateFile(process.env, root));
const state = store.load();
const rateLimiter = createRateLimiter();
// One serial queue for every settlement (Orbit Guard receipts + x402
// facilitator): local accounts never race their sequence numbers, and the
// facilitator replay check/mark/settle is atomic per payment.
const settleQueue = createSerialQueue();

// Persistent Horizon indexer + live payee catalog (free public Horizon,
// mainnet default). Index survives restarts in .orbit-index.json; the
// catalog served by /api/catalog is derived from indexed operations, not
// hand-written. ORBIT_INDEXER=off disables background sync (tests);
// ORBIT_INDEX_FILE=none keeps the index in memory only.
const { network: indexNetwork, horizon: indexHorizon } = resolveHorizon(process.env);
const indexer = createIndexer({
  file: resolveIndexFile(process.env, root),
  network: indexNetwork, horizon: indexHorizon,
});
indexer.load();
const indexerAuto = process.env.ORBIT_INDEXER !== 'off';
async function indexerSync(opts, why) {
  try {
    const r = await indexer.sync(opts);
    console.log(`[orbit] indexer ${why}: +${r.added} ops, ${r.stats.retained} retained, `
      + `${r.stats.likely} likely, catalog ${r.stats.catalogSize} payees`);
    return r;
  } catch (e) {
    console.error('[orbit] indexer ' + why + ' failed: ' + String(e.message || e).slice(0, 200));
    return null;
  }
}

function persist() {
  try { store.save(); } catch (e) {
    console.error('[orbit] WARNING: could not persist state: ' + e.message);
  }
}

export const catalog = [
  { id: 'weather', host: 'api.weather.example', category: 'data', amountUsdc: 0.05, label: 'Weather nowcast', result: 'Jakarta 31C, rain risk 20%' },
  { id: 'prices', host: 'api.prices.example', category: 'data', amountUsdc: 0.12, label: 'XLM price pulse', result: 'XLM pulse delivered' },
  { id: 'translate', host: 'api.translate.example', category: 'ai', amountUsdc: 0.35, label: 'Translate document', result: 'Translation delivered' },
  { id: 'unknown', host: 'api.unknown.example', category: 'data', amountUsdc: 0.08, label: 'Unknown API', result: 'never delivered' },
  { id: 'big', host: 'api.prices.example', category: 'data', amountUsdc: 0.90, label: 'Bulk data dump', result: 'never delivered' },
];

const spent = () => {
  const today = new Date().toISOString().slice(0, 10);
  const micro = state.ledger
    .filter((x) => (x.decision === 'ALLOW' || x.decision === 'APPROVED')
      && String(x.at || '').slice(0, 10) === today)
    .reduce((a, x) => a + Math.round(x.amountUsdc * 1e6), 0);
  return micro / 1e6;
};

function send(res, code, obj, type = 'application/json', extraHeaders = {}) {
  res.writeHead(code, {
    'content-type': type,
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    ...extraHeaders,
  });
  res.end(type === 'application/json' && typeof obj !== 'string' && !Buffer.isBuffer(obj) ? JSON.stringify(obj) : obj);
}
async function body(req) {
  let d = '';
  for await (const c of req) {
    d += c;
    if (d.length > 65536) throw new Error('body too large');
  }
  if (!d) return {};
  const parsed = JSON.parse(d); // throws on malformed JSON -> 400 below
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('body must be a JSON object');
  }
  return parsed;
}
function readProof() {
  try { return JSON.parse(fs.readFileSync(PROOF_FILE, 'utf8')); } catch { return null; }
}

// On ALLOW/APPROVED with a local testnet key present, settle for real on
// Stellar testnet and anchor the receipt hash in the memo. Without a key
// (e.g. a fresh clone), the decision is recorded as simulated, labelled so.
// Serialise settlements through the shared queue: concurrent ALLOWs would
// otherwise race the agent account sequence number (tx_bad_seq), and an
// ALLOW racing a facilitator settle must not interleave with it either.
function maybeSettle(rec) {
  return settleQueue.enqueue(() => settleNow(rec));
}
async function settleNow(rec) {
  if (!loadKeys()) { rec.settlement = 'simulated (no local testnet key; run npm run settle)'; return rec; }
  try {
    const proof = await settleReceipt({ receipt: rec.receipt, amountXlm: '0.05', label: rec.api });
    rec.settlement = 'stellar:testnet';
    rec.txHash = proof.txHash;
    rec.explorer = proof.explorer;
  } catch (e) {
    rec.settlement = 'settlement failed: ' + String(e).slice(0, 160);
  }
  return rec;
}

const server = http.createServer(async (req, res) => {
  try { await handle(req, res); } catch (e) {
    if (!res.headersSent) send(res, 400, { error: String(e.message || e).slice(0, 200) });
    else res.end();
  }
});

const AUTH_POSTS = new Set(['/api/policy', '/api/agent/run', '/api/approve', '/api/indexer/sync']);

async function handle(req, res) {
  const u = new URL(req.url, 'http://x');

  if (u.pathname.startsWith('/api/')) {
    // Rate limit first (all API, stricter buckets for POSTs and the paid
    // facilitator path), so auth guessing and settlement spam are throttled
    // before any body parsing or upstream call.
    const cls = classifyRequest(req.method, u.pathname);
    const verdict = rateLimiter.check(clientIp(req), cls, requestCost(u.pathname));
    if (!verdict.allowed) {
      return send(res, 429, { error: 'rate limit exceeded, retry later', retryAfterSec: verdict.retryAfterSec },
        'application/json', {
          'retry-after': String(verdict.retryAfterSec),
          'x-ratelimit-limit': String(verdict.limit),
          'x-ratelimit-remaining': String(verdict.remaining),
        });
    }
    // Token auth on the state-changing POSTs when ORBIT_TOKEN is set
    // (loopback-open only when unset; non-loopback without a token never
    // starts — see src/auth.js). Checked before the body is read.
    if (req.method === 'POST' && AUTH_POSTS.has(u.pathname) && !isAuthorized(req.headers, auth)) {
      return send(res, 401, { error: 'unauthorized: send Authorization: Bearer <ORBIT_TOKEN> (or X-Orbit-Token)' },
        'application/json', { 'www-authenticate': 'Bearer realm="orbit-lens"' });
    }
  }

  if (u.pathname === '/api/state') {
    return send(res, 200, {
      policy: state.policy, catalog, ledger: state.ledger, approvals: state.approvals,
      spentToday: +spent().toFixed(2),
      network: 'stellar:testnet',
      mode: loadKeys() ? 'LIVE testnet settlement enabled (local key present)' : 'SIMULATION - run npm run settle to enable live testnet settlement',
      auth: auth.required
        ? 'ORBIT_TOKEN required for POST /api/policy, /api/agent/run, /api/approve, /api/indexer/sync'
        : 'loopback-open (no ORBIT_TOKEN set; POSTs unauthenticated on this machine only)',
      persistence: store.file ? 'state persisted to .orbit-state.json (atomic)' : 'in-memory only (ORBIT_STATE_FILE=none)',
      settleQueuePending: settleQueue.pending,
      indexer: { ...indexer.stats(), catalogSize: indexer.catalog().length, autoSync: indexerAuto },
      proof: readProof(),
    });
  }
  if (u.pathname === '/api/proof') return send(res, 200, readProof() || { error: 'no settlement yet' });
  if (u.pathname === '/api/policy' && req.method === 'POST') {
    const { policy: next, error } = validatePolicyPatch(state.policy, await body(req));
    if (error) return send(res, 400, { error });
    state.policy = next;
    persist();
    return send(res, 200, { policy: state.policy });
  }

  // x402 paid endpoint (v2, exact scheme, Stellar testnet USDC). Terms
  // travel base64 in PAYMENT-REQUIRED. A PAYMENT-SIGNATURE retry is verified
  // AND settled by Orbit Lens's own facilitator (official @x402/stellar
  // ExactStellarScheme: Soroban simulation, auth-entry + transfer-event
  // validation, replay guard) before the result is delivered. A bare or
  // forged signature header unlocks nothing.
  if (u.pathname.startsWith('/api/paid/')) {
    const item = catalog.find((x) => x.id === u.pathname.split('/').pop());
    if (!item) return send(res, 404, { error: 'unknown api' });
    const terms = paymentRequired({
      resource: u.pathname, description: item.label, amountUsdc: item.amountUsdc,
      payTo: loadKeys()?.merchant.publicKey || 'run npm run settle to create the merchant account',
    });
    const signature = req.headers['payment-signature'] || req.headers['x-payment'];
    if (!signature) {
      return send(res, 402, {}, 'application/json',
        { 'PAYMENT-REQUIRED': paymentRequiredHeader(terms) });
    }
    if (!facilitatorReady()) {
      return send(res, 503, { error: 'facilitator not configured; run npm run settle first' });
    }
    const outcome = await verifyAndSettle(signature, terms.accepts[0], {
      queue: settleQueue,
      hasReplay: (fp) => store.hasReplay(fp),
      markReplay: (fp) => store.markReplay(fp), // persisted before settle; throws = fail closed
    });
    if (!outcome.ok) return send(res, 402, { error: outcome.error });
    const paymentResponse = Buffer.from(JSON.stringify({
      success: true, payer: outcome.payer, transaction: outcome.txHash,
      network: outcome.network,
    }), 'utf8').toString('base64');
    return send(res, 200, {
      result: item.result, paid: 'facilitator-verified and settled on stellar:testnet',
      payer: outcome.payer, txHash: outcome.txHash, explorer: outcome.explorer,
      facilitator: outcome.facilitator,
    }, 'application/json', { 'PAYMENT-RESPONSE': paymentResponse });
  }

  // Evidence grading for one transaction: decode the envelope and grade
  // it against the x402 exact / MPP charge protocol shapes. Hash and
  // network are strictly validated; upstream is fixed public Horizon.
  if (u.pathname === '/api/evidence') {
    const hash = (u.searchParams.get('tx') || '').toLowerCase();
    const network = u.searchParams.get('network') || 'mainnet';
    if (!/^[0-9a-f]{64}$/.test(hash)) return send(res, 400, { error: 'tx must be a 64-hex transaction hash' });
    if (!['mainnet', 'testnet'].includes(network)) return send(res, 400, { error: 'network must be mainnet or testnet' });
    const horizon = network === 'testnet' ? 'https://horizon-testnet.stellar.org' : 'https://horizon.stellar.org';
    try {
      const [txRes, opRes] = await Promise.all([
        fetch(`${horizon}/transactions/${hash}`, { signal: AbortSignal.timeout(15000) }),
        fetch(`${horizon}/transactions/${hash}/operations?limit=200`, { signal: AbortSignal.timeout(15000) }),
      ]);
      if (!txRes.ok) return send(res, txRes.status === 404 ? 404 : 502, { error: 'transaction not found on ' + network });
      const tx = await txRes.json();
      const ops = opRes.ok ? (await opRes.json())?._embedded?.records || [] : [];
      const { decoded, ...evidence } = classifyEvidence(tx, { network, op: ops[0] || null });
      return send(res, 200, {
        tx: hash, network, ledger: tx.ledger, at: tx.created_at,
        explorer: network === 'testnet'
          ? 'https://horizon-testnet.stellar.org/transactions/' + hash
          : 'https://stellar.expert/explorer/public/tx/' + hash,
        ...evidence,
      });
    } catch (e) {
      return send(res, 502, { error: 'evidence fetch failed: ' + String(e.message || e).slice(0, 160) });
    }
  }

  // Persistent indexer: stats + derived catalog + recent scored rows.
  if (u.pathname === '/api/indexer') return send(res, 200, indexer.snapshot());
  if (u.pathname === '/api/history') {
    const bm = Number(u.searchParams.get('bucketMinutes'));
    return send(res, 200, { source: 'horizon-indexer', network: indexNetwork,
      generatedAt: new Date().toISOString(), ...indexer.history({ bucketMinutes: bm || null }) });
  }
  if (u.pathname === '/api/health') {
    const st = indexer.stats();
    return send(res, 200, { ok: true, network: indexNetwork, indexedTotal: st.indexedTotal,
      catalogSize: indexer.catalog().length, lastSyncAt: st.lastSyncAt,
      lastSyncError: st.lastSyncError, settleQueuePending: settleQueue.pending });
  }
  // Free export of derived data. CSV cells are formula-injection guarded.
  if (u.pathname === '/api/export') {
    const type = u.searchParams.get('type') || 'catalog';
    const format = u.searchParams.get('format') || 'json';
    if (!['catalog', 'history', 'recent'].includes(type)) return send(res, 400, { error: 'type must be catalog, history or recent' });
    if (!['json', 'csv'].includes(format)) return send(res, 400, { error: 'format must be json or csv' });
    const snap = indexer.snapshot();
    const rows = type === 'catalog' ? queryCatalog(indexer.catalog(), { limit: 500 })
      : type === 'history' ? snap.history.buckets : snap.recent;
    if (format === 'json') return send(res, 200, { type, generatedAt: new Date().toISOString(), rows });
    const cols = rows.length ? Object.keys(rows[0]).filter((k) => k !== 'reasons') : ['empty'];
    return send(res, 200, toCsv(rows, cols), 'text/csv; charset=utf-8',
      { 'content-disposition': `attachment; filename="orbit-lens-${type}.csv"` });
  }
  // Live catalog derived from indexed Horizon operations. The guard demo
  // endpoints stay available, explicitly labelled as demo list prices.
  if (u.pathname === '/api/catalog') {
    const live = indexer.catalog();
    return send(res, 200, {
      source: 'horizon-indexer', network: indexNetwork, horizon: indexHorizon,
      generatedAt: new Date().toISOString(),
      stats: { ...indexer.stats(), catalogSize: live.length },
      catalog: queryCatalog(live, {
        q: u.searchParams.get('q') || '', sort: u.searchParams.get('sort') || 'likely',
        minLikely: Number(u.searchParams.get('minLikely')) || 0,
        limit: Number(u.searchParams.get('limit')) || 50,
      }),
      demoCatalog: catalog.map((c) => ({ ...c, source: 'demo list price (Orbit Guard endpoint)' })),
    });
  }
  if (u.pathname === '/api/indexer/sync' && req.method === 'POST') {
    const b = await body(req);
    const pages = b.pages === undefined ? 5 : b.pages;
    const direction = b.direction === undefined ? 'forward' : b.direction;
    if (!Number.isInteger(pages) || pages < 1 || pages > 10) {
      return send(res, 400, { error: 'pages must be an integer 1..10' });
    }
    if (direction !== 'forward' && direction !== 'backfill') {
      return send(res, 400, { error: 'direction must be forward or backfill' });
    }
    const r = await indexerSync({ pages, direction }, 'manual sync');
    if (!r) return send(res, 502, { error: indexer.stats().lastSyncError || 'indexer sync failed' });
    return send(res, 200, r);
  }

  if (u.pathname === '/api/rpc/events') {
    try { return send(res, 200, await rpcUsdcEvents()); }
    catch (e) { return send(res, 200, { live: false, error: String(e).slice(0, 200) }); }
  }
  if (u.pathname === '/api/docs') return send(res, 200, { docs: DOCS, testnet: TESTNET });

  if (u.pathname === '/api/agent/run' && req.method === 'POST') {
    const { id } = await body(req);
    const item = catalog.find((x) => x.id === id);
    if (!item) return send(res, 404, { error: 'unknown api' });
    const verdict = evaluate(state.policy, spent(), item);
    const rec = {
      at: new Date().toISOString(), api: item.label, host: item.host,
      amountUsdc: item.amountUsdc, decision: verdict.decision, reasons: verdict.reasons,
      x402: '402 Payment Required -> policy gate -> ' + (verdict.decision === 'ALLOW' ? 'settling on stellar:testnet' : verdict.decision.toLowerCase()),
    };
    rec.receipt = receiptHash(rec);
    // Reserve synchronously BEFORE awaiting settlement: evaluate + ledger
    // insert is one atomic step, so concurrent runs cannot both pass the
    // daily cap, and the decision is persisted even if we die mid-settle.
    state.ledger.unshift(rec);
    if (verdict.decision === 'NEEDS_APPROVAL') state.approvals.unshift({ ...rec, category: item.category, id: rec.receipt, result: item.result, expiresAt: Date.now() + 10 * 60 * 1000 });
    persist();
    if (verdict.decision === 'ALLOW') { await maybeSettle(rec); persist(); }
    return send(res, 200, { rec, result: verdict.decision === 'ALLOW' ? item.result : null });
  }

  if (u.pathname === '/api/approve' && req.method === 'POST') {
    const { id, ok } = await body(req);
    store.prune(); // drop expired approvals
    const a = state.approvals.find((x) => x.id === id);
    if (!a) { persist(); return send(res, 404, { error: 'not found or expired' }); }
    state.approvals.splice(state.approvals.indexOf(a), 1);
    // Re-check policy at approval time: budget may have been spent (or the
    // allowlist changed) while the request waited. Approval only waives the
    // approval threshold, never the caps or allowlist.
    let approveOk = Boolean(ok);
    let denyReason = null;
    if (approveOk) {
      const recheck = evaluate(state.policy, spent(), { host: a.host, category: a.category, amountUsdc: a.amountUsdc });
      if (recheck.decision === 'DENY') { approveOk = false; denyReason = recheck.reasons; }
    }
    const rec = { ...a, decision: approveOk ? 'APPROVED' : 'DENIED', at: new Date().toISOString(), ...(denyReason ? { reasons: ['approval blocked: ' + denyReason.join(', ')] } : {}) };
    delete rec.result; delete rec.id; delete rec.expiresAt; delete rec.category;
    rec.receipt = receiptHash(rec);
    // Same reserve-before-settle as /api/agent/run: approval consumed and
    // decision persisted before any settlement await.
    state.ledger.unshift(rec);
    persist();
    if (approveOk) { await maybeSettle(rec); persist(); }
    return send(res, 200, { rec, result: approveOk ? a.result : null });
  }

  if (u.pathname === '/api/horizon') {
    try {
      const r = await fetch('https://horizon-testnet.stellar.org/ledgers?order=desc&limit=1', { signal: AbortSignal.timeout(10000) });
      const j = await r.json();
      const l = j._embedded.records[0];
      return send(res, 200, { live: true, network: 'testnet', ledger: l.sequence, closedAt: l.closed_at, txCount: l.successful_transaction_count });
    } catch (e) { return send(res, 200, { live: false, error: String(e) }); }
  }

  if (u.pathname === '/api/account') {
    const id = u.searchParams.get('id') || '';
    if (!/^G[A-Z2-7]{55}$/.test(id)) return send(res, 400, { error: 'invalid Stellar public key format' });
    const r = await fetch('https://horizon-testnet.stellar.org/accounts/' + id, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) return send(res, r.status, { error: 'account not found on testnet' });
    const j = await r.json();
    return send(res, 200, { id: j.id, balances: j.balances, sequence: j.sequence });
  }

  if (u.pathname === '/api/scan') {
    const net = u.searchParams.get('network') === 'testnet' ? 'https://horizon-testnet.stellar.org' : 'https://horizon.stellar.org';
    const limit = Math.min(1000, Math.max(10, +u.searchParams.get('limit') || 500));
    try {
      let ops = [];
      let url = net + '/operations?order=desc&limit=200';
      while (ops.length < limit && url) {
        const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
        if (!r.ok) throw new Error('horizon ' + r.status);
        const j = await r.json();
        const records = j._embedded?.records || [];
        if (!records.length) break;
        ops = ops.concat(records);
        const next = j._links.next?.href;
        url = next && new URL(next).origin === net ? next : null;
      }
      ops = ops.slice(0, limit);
      const rows = ops.map((op) => ({ id: op.id, type: op.type, at: op.created_at, source: op.source_account, tx: op.transaction_hash, ...classifyOp(op) }));
      const network = net.includes('testnet') ? 'testnet' : 'mainnet';
      // Grade the strongest candidates' envelopes (bounded: 12 txs).
      const candidates = rows.filter((r) => r.label === 'CANDIDATE_AGENT_PAYMENT')
        .sort((a, b) => b.score - a.score).slice(0, 12);
      await Promise.all(candidates.map(async (row) => {
        try {
          const txRes = await fetch(`${net}/transactions/${row.tx}`, { signal: AbortSignal.timeout(15000) });
          if (!txRes.ok) return;
          const tx = await txRes.json();
          const op = ops.find((o) => String(o.id) === String(row.id)) || null;
          const { decoded, ...e } = classifyEvidence(tx, { network, op });
          Object.assign(row, {
            evidenceTier: e.tier, evidenceScore: e.evidenceScore,
            evidenceStatus: 'graded', protocol: e.protocol, function: e.function,
            contract: e.contract, sponsor: e.sponsor, checks: e.checks,
            counterevidence: e.counterevidence,
            payer: e.payer || row.payer, payee: e.payee || row.payee,
          });
        } catch { row.evidenceStatus = 'error'; }
      }));
      const summary = aggregate(ops);
      const catalogTiers = new Set(['VERIFIED_PROTOCOL_SHAPE', 'STRONG_SAC_TRANSFER', 'CANDIDATE']);
      summary.verified = rows.filter((r) => r.evidenceTier === 'VERIFIED_PROTOCOL_SHAPE').length;
      summary.strong = rows.filter((r) => r.evidenceTier === 'STRONG_SAC_TRANSFER').length;
      summary.counterevidence = rows.filter((r) => r.evidenceTier === 'COUNTEREVIDENCE').length;
      summary.candidate = rows.filter((r) => r.evidenceTier === 'CANDIDATE').length;
      summary.likely = rows.filter((r) => catalogTiers.has(r.evidenceTier)).length;
      summary.usdcVolume = +rows.filter((r) => catalogTiers.has(r.evidenceTier))
        .reduce((a, r) => a + (r.amountUsdc || 0), 0).toFixed(6);
      summary.candidateVolumeUsdc = summary.usdcVolume;
      return send(res, 200, { live: true, network, scannedAt: new Date().toISOString(), summary, rows });
    } catch (e) { return send(res, 200, { live: false, error: String(e) }); }
  }

  let pathname = u.pathname;
  try { pathname = decodeURIComponent(u.pathname); } catch { return send(res, 400, { error: 'bad path' }); }
  const publicRoot = path.join(root, 'public');
  const fp = pathname === '/' ? path.join(publicRoot, 'index.html')
    : path.resolve(publicRoot, '.' + pathname);
  if ((fp === publicRoot || fp.startsWith(publicRoot + path.sep))
    && fs.existsSync(fp) && fs.statSync(fp).isFile()) {
    const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
    const type = types[path.extname(fp)] || 'text/plain';
    return send(res, 200, type.startsWith('image/') ? fs.readFileSync(fp) : fs.readFileSync(fp, 'utf8'), type);
  }
  return send(res, 404, { error: 'not found' });
}

// Bind loopback by default. Exposing beyond loopback requires ORBIT_TOKEN
// (enforced fail-closed at startup above); with a token set, the POST
// endpoints require it from every client, loopback included.
server.listen(process.env.PORT || 4177, HOST, () => {
  const { port } = server.address();
  console.log('Orbit Lens http://' + HOST + ':' + port);
  console.log(auth.required
    ? '[orbit] auth: ORBIT_TOKEN required for POST /api/policy, /api/agent/run, /api/approve, /api/indexer/sync'
    : '[orbit] auth: loopback-open (no ORBIT_TOKEN) — POSTs unauthenticated on this machine only; set ORBIT_TOKEN to expose');
  console.log(store.file
    ? '[orbit] state: persisting policy/ledger/approvals/replay to ' + store.file
    : '[orbit] state: in-memory only (ORBIT_STATE_FILE=none)');
  console.log('[orbit] indexer: ' + indexNetwork + ' ' + indexHorizon
    + (indexer.file ? ' persisting to ' + indexer.file : ' in-memory only')
    + (indexerAuto ? ', auto-sync on (10 pages every 15s, keeps pace with mainnet)' : ', auto-sync OFF'));
  if (indexerAuto) {
    // Seed or catch up immediately, then keep the cursor moving. Mainnet
    // produces ~100 operations/sec, so 10 pages (2000 ops) every 15s is
    // what actually keeps pace; that is 40 requests/min to free public
    // Horizon, inside its public rate limits.
    indexerSync({ pages: 10, direction: 'forward' }, 'startup sync');
    setInterval(() => indexerSync({ pages: 10, direction: 'forward' }, 'interval sync'), 15000).unref();
  }
});
