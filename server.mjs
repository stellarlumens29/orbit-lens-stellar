import http from 'node:http';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluate, receiptHash, validatePolicyPatch } from './src/policy.js';
import { verifyAndSettle, facilitatorReady } from './src/facilitator.js';
import { parseBoundHeaders } from './src/bound.js';
import { classifyOp, aggregate } from './src/classify.js';
import { classifyEvidence } from './src/evidence.js';
import { evaluateClassifier } from './src/evaluate.js';
import { analyzeIndex, simulatePolicy } from './src/analytics.js';
import { verifySettlementTx } from './src/verify.js';
import { loadKeys, settleReceipt, PROOF_FILE } from './src/settle.js';
import { DOCS, TESTNET, paymentRequired, paymentRequiredHeader } from './src/stellar.js';
import { rpcUsdcEvents } from './src/rpc.js';
import { resolveAuthConfig, isAuthorized, isLoopbackHost } from './src/auth.js';
import { createRateLimiter, classifyRequest, requestCost, clientIp } from './src/ratelimit.js';
import { createStateStore, resolveStateFile, recordSpend, spentFloorUsdc, recordAgentSpend, agentUsageFloor } from './src/state.js';
import { createSerialQueue } from './src/queue.js';
import { createIndexer, resolveIndexFile, resolveHorizon, queryCatalog, toCsv } from './src/indexer.js';
import { validateAgent, evaluateAgent, usageFromLedger, mergeUsage, backtest, walletRisk, planRoute, alertPayload, sdkSnippet, STELLAR_ACCOUNT_RE } from './src/control.js';
import { attestIntent, createNonceRegistry } from './src/intent.js';
import { unitEconomics } from './src/pricing.js';
import { checkKeySeparation, assertKeySeparation, keyRotationPlan, auditAppend, auditVerify, AUDIT_CAP } from './src/audit.js';
import { mcpManifest } from './src/client.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const HOST = (process.env.HOST || '127.0.0.1').trim();
const PORT = process.env.PORT === undefined ? 4177 : Number(process.env.PORT);
if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) {
  console.error('[orbit] PORT must be an integer 0..65535');
  process.exit(1);
}

// Fail closed before anything listens: a non-loopback bind without
// ORBIT_TOKEN would expose unauthenticated policy/spend endpoints.
let auth;
try {
  auth = resolveAuthConfig({ host: HOST, token: process.env.ORBIT_TOKEN });
} catch (e) {
  console.error('[orbit] ' + e.message);
  process.exit(1);
}

// Key separation: declared role public keys must not be reused across
// facilitator/contractAdmin/deployer/merchant. Report-only by default;
// ORBIT_REQUIRE_KEY_SEPARATION=1 fails startup closed unless
// facilitator, contractAdmin and merchant are all declared, valid and
// pairwise distinct (deployer optional, but distinct when declared) —
// required mode with undeclared pubkeys proves nothing and must not
// start up unproven.
const envTrim = (v) => typeof v === 'string' && v.trim() ? v.trim() : undefined;
const keyRoles = {
  facilitator: envTrim(process.env.ORBIT_FACILITATOR_PUBKEY),
  contractAdmin: envTrim(process.env.ORBIT_CONTRACT_ADMIN_PUBKEY),
  deployer: envTrim(process.env.ORBIT_DEPLOYER_PUBKEY),
  merchant: envTrim(process.env.ORBIT_MERCHANT_PUBKEY),
  agent: envTrim(process.env.ORBIT_AGENT_PUBKEY),
};
try {
  assertKeySeparation(keyRoles,
    { required: process.env.ORBIT_REQUIRE_KEY_SEPARATION === '1' });
} catch (e) { console.error('[orbit] ' + e.message); process.exit(1); }

// Policy, ledger, approvals and the facilitator replay guard persist across
// restarts (.orbit-state.json, atomic writes; ORBIT_STATE_FILE=none for
// pure in-memory). `state` is the store's live object — mutate it, then
// persist().
const store = createStateStore(resolveStateFile(process.env, root));
const state = store.load();
// Audit chain + intent nonces live in persisted state: restart neither
// resets decision history nor resurrects a nonce inside its TTL. A
// chain that fails verification at boot is kept and reported loudly
// (tamper-evidence), never silently reset.
const auditChain = state.auditChain;
const auditBoot = auditVerify(auditChain);
if (!auditBoot.ok) {
  console.error('[orbit] WARNING: persisted audit chain fails verification at seq '
    + auditBoot.at + ' (' + auditBoot.reason + '); kept as-is, see /api/security');
}
const intentNonces = createNonceRegistry({ initial: state.intentNonces });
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

// Persist FAILS CLOSED: a mutation (policy, agent kill/pause, ledger
// reservation, approval consumption) that cannot be persisted must not
// be reported as done and must never proceed to settlement — a restart
// would otherwise resurrect spent caps / killed agents / consumed
// approvals. Throws a classified 503; in-memory state keeps the
// conservative record (caps still bind in-process). ORBIT_STATE_FILE=none
// is the explicit in-memory opt-out (store.save() returns false, no throw).
class PersistError extends Error {
  constructor(cause) {
    super('state persistence failed, refusing to continue');
    this.cause = cause;
    this.name = 'PersistError'; this.code = 'persist_failed'; this.status = 503;
  }
}
function persist() {
  try { store.save(); } catch (e) {
    console.error('[orbit] ERROR: could not persist state (failing closed): ' + e.message);
    throw new PersistError(e);
  }
}
// Transactional persist for mutations with NO external effect yet:
// if the save fails, roll the in-memory mutation back before the 503,
// so a policy/agent change the operator was told failed does not
// silently take effect, a reservation does not consume cap for a
// payment that never settled, and an approval is not lost. (Spend
// reservations are safe to roll back precisely because settlement
// only ever happens after a successful persist.)
function persistOrRollback(rollback) {
  try { persist(); } catch (e) { rollback(); throw e; }
}
const snapshotSpend = () => ({
  ledger: [...state.ledger], approvals: [...state.approvals],
  spentDays: structuredClone(state.spentDays),
  agentUsage: structuredClone(state.agentUsage),
});
const restoreSpend = (snap) => {
  state.ledger.length = 0; state.ledger.push(...snap.ledger);
  state.approvals.length = 0; state.approvals.push(...snap.approvals);
  state.spentDays = snap.spentDays; state.agentUsage = snap.agentUsage;
};
// Post-settlement bookkeeping only: the transfer already landed and the
// replay burn was persisted before settle, so a save failure here is
// logged loudly but must not turn a landed settlement into an error
// response the caller might retry as a fresh payment.
function persistAfterSettle() {
  try { store.save(); } catch (e) {
    console.error('[orbit] WARNING: post-settlement state save failed: ' + e.message);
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
    .filter((x) => x && (x.decision === 'ALLOW' || x.decision === 'APPROVED')
      && typeof x.at === 'string' && !Number.isNaN(Date.parse(x.at))
      && new Date(x.at).toISOString().slice(0, 10) === today)
    .reduce((a, x) => a + (typeof x.amountUsdc === 'number'
      && Number.isFinite(x.amountUsdc) && x.amountUsdc > 0 && x.amountUsdc <= 1_000_000
      ? Math.ceil(x.amountUsdc * 1e6 - 1e-9) : 0), 0);
  // Floor from the persistent per-day aggregate: ledger rows are
  // capped/evictable, the aggregate is not.
  return Math.max(micro / 1e6, spentFloorUsdc(state));
};

// Per-agent velocity usage: ledger-derived merged (max per field) with
// the persistent minute-bucket aggregate, so evicting ledger rows can
// never reset an agent's hourly/daily/weekly caps or call limits.
const agentUsage = (agentId) => mergeUsage(
  usageFromLedger(state.ledger, agentId), agentUsageFloor(state, agentId));

export const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'x-permitted-cross-domain-policies': 'none',
  'content-security-policy': "default-src 'self'; script-src 'self'; "
    + "style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
    + "connect-src 'self' https://horizon.stellar.org https://horizon-testnet.stellar.org "
    + "https://soroban-testnet.stellar.org; object-src 'none'; base-uri 'none'; "
    + "frame-ancestors 'none'; form-action 'self'",
};
function send(res, code, obj, type = 'application/json', extraHeaders = {}) {
  res.writeHead(code, {
    'content-type': type,
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(type === 'application/json' && typeof obj !== 'string' && !Buffer.isBuffer(obj) ? JSON.stringify(obj) : obj);
}
async function body(req) {
  const chunks = []; let bytes = 0;
  for await (const c of req) {
    bytes += c.length;
    if (bytes > 65536) {
      const e = new Error('body too large'); e.status = 413; e.code = 'body_too_large'; throw e;
    }
    chunks.push(c);
  }
  const d = Buffer.concat(chunks).toString('utf8');
  if (!d) return {};
  let parsed;
  try { parsed = JSON.parse(d); } catch {
    const e = new Error('body must be valid JSON'); e.status = 400; throw e;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('body must be a JSON object');
  }
  return parsed;
}
function readProof() {
  try {
    if (fs.statSync(PROOF_FILE).size > 65536) return null;
    const proof = JSON.parse(fs.readFileSync(PROOF_FILE, 'utf8'));
    return proof && typeof proof === 'object' && !Array.isArray(proof) ? proof : null;
  } catch { return null; }
}
const strictDecimal = (raw, { min = 0, max = 1_000_000, decimals = 7 } = {}) => {
  if (typeof raw !== 'string'
    || !new RegExp('^\\d+(\\.\\d{1,' + decimals + '})?$').test(raw.trim())) return null;
  const v = Number(raw.trim());
  return Number.isFinite(v) && v > min && v <= max ? v : null;
};
const strictInt = (raw, { min = 0, max = 1000000 } = {}) => {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return null;
  const v = Number(raw.trim());
  return Number.isSafeInteger(v) && v >= min && v <= max ? v : null;
};

// On ALLOW/APPROVED with a local testnet key present, settle for real on
// Stellar testnet and anchor the receipt hash in the memo. Without a key
// (e.g. a fresh clone), the decision is recorded as simulated, labelled so.
// Serialise settlements through the shared queue: concurrent ALLOWs would
// otherwise race the agent account sequence number (tx_bad_seq), and an
// ALLOW racing a facilitator settle must not interleave with it either.
async function maybeSettle(rec) {
  try {
    return await settleQueue.enqueue(() => settleNow(rec));
  } catch (e) {
    // Bounded queue overflow / wait timeout: the decision stands, the
    // receipt settlement is labelled rejected instead of crashing.
    rec.settlement = 'settlement rejected: ' + (e?.code || 'queue error') + ', retry later';
    return rec;
  }
}
async function settleNow(rec) {
  if (!loadKeys()) { rec.settlement = 'simulated (no local testnet key; run npm run settle)'; return rec; }
  try {
    const proof = await settleReceipt({ receipt: rec.receipt, amountXlm: '0.05', label: rec.api });
    rec.settlement = 'stellar:testnet';
    rec.txHash = proof.txHash;
    rec.explorer = proof.explorer;
  } catch (e) {
    rec.settlement = 'settlement failed: classified internal error';
    console.error('[orbit] settlement failed:', String(e?.message || e).slice(0, 200));
  }
  return rec;
}

const server = http.createServer(async (req, res) => {
  try { await handle(req, res); } catch (e) {
    if (!res.headersSent) {
      const status = Number.isInteger(e?.status) && e.status >= 400 && e.status <= 599
        ? e.status : 500;
      const safeCodes = new Set(['persist_failed', 'body_too_large', 'queue_full', 'queue_timeout']);
      if (status >= 500) console.error('[orbit] request failed:', String(e?.message || e).slice(0, 300));
      send(res, status, {
        error: status >= 500 ? 'internal error' : String(e.message || 'bad request').slice(0, 200),
        ...(safeCodes.has(e?.code) ? { code: e.code } : {}),
      });
    } else res.end();
  }
});

const AUTH_POSTS = new Set(['/api/policy', '/api/agent/run', '/api/approve', '/api/indexer/sync', '/api/control/agents', '/api/control/evaluate', '/api/intent']);
// Reads that expose operator state (policy, ledger, approvals, agent
// policies + usage): token-required whenever ORBIT_TOKEN is set. Public
// observatory reads (catalog, scan, evidence, proof) stay open.
const AUTH_GETS = new Set(['/api/state', '/api/control', '/api/alerts/preview', '/api/sdk', '/api/backtest']);

function hostnameOf(hostHeader) {
  const h = String(hostHeader || '').trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end > 0 ? h.slice(1, end) : '';
  }
  return h.split(':')[0].replace(/\.$/, '');
}

async function handle(req, res) {
  const u = new URL(req.url, 'http://x');
  if (req.method === 'HEAD' && u.pathname.startsWith('/api/')) {
    const originalEnd = res.end.bind(res);
    res.end = () => originalEnd();
  }

  // DNS-rebinding guard: a loopback bind must only answer requests
  // addressed to a loopback Host. A rebinding site's Host is its own
  // domain, so it never reaches the API or the dashboard.
  if (isLoopbackHost(HOST) && !isLoopbackHost(hostnameOf(req.headers.host))) {
    return send(res, 403, { error: 'forbidden host' });
  }
  // CSRF guard: cross-origin browser POSTs carry an Origin that does
  // not match Host. Same-origin dashboard fetches match; non-browser
  // API clients send no Origin and rely on the token/content-type.
  if (req.method === 'POST') {
    const origin = req.headers.origin;
    if (origin) {
      let originHost = null; let originProtocol = null;
      try {
        const parsedOrigin = new URL(origin);
        originHost = parsedOrigin.host.toLowerCase();
        originProtocol = parsedOrigin.protocol;
      } catch { /* malformed */ }
      if (!originHost || !['http:', 'https:'].includes(originProtocol)
        || originHost !== String(req.headers.host || '').toLowerCase()) {
        return send(res, 403, { error: 'cross-origin POST forbidden' });
      }
    }
  }
  // Method routing: state-changing routes are POST-only, everything
  // else is read-only GET (HEAD for static files). A POST to a read
  // endpoint must not trigger its upstream work.
  if (u.pathname.startsWith('/api/')) {
    if (req.method === 'POST' && !AUTH_POSTS.has(u.pathname)) {
      return send(res, 405, { error: 'method not allowed' });
    }
    if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'HEAD') {
      return send(res, 405, { error: 'method not allowed' });
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && AUTH_POSTS.has(u.pathname)) {
      return send(res, 405, { error: 'method not allowed' });
    }
    // JSON content-type on state-changing POSTs: a cross-origin
    // simple request (form/text-plain, no preflight) can never set
    // it, so loopback-open mode is not CSRF-able from a visited page.
    if (req.method === 'POST' && AUTH_POSTS.has(u.pathname)) {
      const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (ct !== 'application/json') {
        return send(res, 415, { error: 'content-type must be application/json' });
      }
    }
  } else if (req.method !== 'GET' && req.method !== 'HEAD') {
    return send(res, 405, { error: 'method not allowed' });
  }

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
    if (((req.method === 'POST' && AUTH_POSTS.has(u.pathname))
      || ((req.method === 'GET' || req.method === 'HEAD') && AUTH_GETS.has(u.pathname)))
      && !isAuthorized(req.headers, auth)) {
      return send(res, 401, { error: 'unauthorized: send Authorization: Bearer <ORBIT_TOKEN> (or X-Orbit-Token)' },
        'application/json', { 'www-authenticate': 'Bearer realm="orbit-lens"' });
    }
  }

  if (u.pathname === '/api/state') {
    store.prune();
    return send(res, 200, {
      policy: state.policy, catalog, ledger: state.ledger,
      approvals: state.approvals.map(({ result, ...a }) => a),
      spentToday: +spent().toFixed(7),
      network: 'stellar:testnet',
      mode: loadKeys() ? 'LIVE testnet settlement enabled (local key present)' : 'SIMULATION - run npm run settle to enable live testnet settlement',
      auth: auth.required
        ? 'ORBIT_TOKEN required for POST /api/policy, /api/agent/run, /api/approve, /api/indexer/sync, /api/control/agents, /api/control/evaluate, /api/intent and GET /api/state, /api/control, /api/alerts/preview, /api/sdk, /api/backtest'
        : 'loopback-open (no ORBIT_TOKEN set; POSTs unauthenticated on this machine only)',
      persistence: store.file ? 'state persisted to .orbit-state.json (atomic)' : 'in-memory only (ORBIT_STATE_FILE=none)',
      settleQueuePending: settleQueue.pending,
      indexer: { ...indexer.stats(), catalogSize: indexer.catalog().length, autoSync: indexerAuto },
      proof: readProof(),
      agents: state.agents.map((a) => ({ id: a.id, name: a.name, status: a.status, wallet: a.wallet })),
    });
  }
  if (u.pathname === '/api/proof') return send(res, 200, readProof() || { error: 'no settlement yet' });
  if (u.pathname === '/api/policy' && req.method === 'POST') {
    const { policy: next, error } = validatePolicyPatch(state.policy, await body(req));
    if (error) return send(res, 400, { error });
    const prevPolicy = state.policy;
    state.policy = next;
    persistOrRollback(() => { state.policy = prevPolicy; });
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
    const merchant = loadKeys()?.merchant.publicKey || envTrim(process.env.ORBIT_MERCHANT_PUBKEY);
    if (!merchant) {
      return send(res, 503, { error: 'facilitator not configured; run npm run settle first' });
    }
    let terms;
    try {
      terms = paymentRequired({
        resource: u.pathname, description: item.label, amountUsdc: item.amountUsdc,
        payTo: merchant,
      });
    } catch {
      return send(res, 503, { error: 'merchant misconfigured; paid endpoint unavailable' });
    }
    const signature = req.headers['payment-signature'] || req.headers['x-payment'];
    if (!signature) {
      return send(res, 402, {}, 'application/json',
        { 'PAYMENT-REQUIRED': paymentRequiredHeader(terms) });
    }
    if (!facilitatorReady()) {
      return send(res, 503, { error: 'facilitator not configured; run npm run settle first' });
    }
    const boundHeaders = parseBoundHeaders((n) => req.headers[n] ?? null);
    if (boundHeaders?.error) return send(res, 400, { error: boundHeaders.error, code: 'bound_malformed' });
    const outcome = await verifyAndSettle(signature, terms.accepts[0], {
      bound: {
        required: process.env.ORBIT_REQUIRE_BOUND === '1',
        ...(boundHeaders || {}),
        ...(process.env.ORBIT_GUARD_CONTRACT ? { contractId: process.env.ORBIT_GUARD_CONTRACT } : {}),
      },
      queue: settleQueue,
      hasReplay: (fp) => store.hasReplay(fp),
      markReplay: (fp) => store.markReplay(fp), // persisted before settle; throws = fail closed
    });
    if (!outcome.ok) {
      const status = /already used \(replay\)/.test(outcome.error) ? 409
        : outcome.code?.startsWith('queue_') ? 503 : 402;
      return send(res, status, { error: outcome.error, ...(outcome.code ? { code: outcome.code } : {}) });
    }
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
      if (tx?.hash !== hash) return send(res, 502, { error: 'horizon returned a different transaction hash' });
      if (!opRes.ok) return send(res, 502, { error: 'horizon operations ' + opRes.status });
      const ops = (await opRes.json())?._embedded?.records;
      if (!Array.isArray(ops)) return send(res, 502, { error: 'horizon operations malformed' });
      const { decoded, ...evidence } = classifyEvidence(tx, { network, op: ops[0] || null });
      return send(res, 200, {
        tx: hash, network, ledger: tx.ledger, at: tx.created_at,
        explorer: network === 'testnet'
          ? 'https://horizon-testnet.stellar.org/transactions/' + hash
          : 'https://stellar.expert/explorer/public/tx/' + hash,
        ...evidence,
      });
    } catch (e) {
      console.error('[orbit] evidence fetch failed:', String(e?.message || e).slice(0, 200));
      return send(res, 502, { error: 'evidence fetch failed' });
    }
  }

  // Classifier evaluation: golden-fixture precision/recall/F1 so the
  // heuristic's quality is measured in public, not asserted.
  if (u.pathname === '/api/eval') return send(res, 200, evaluateClassifier());

  // Independent settlement verification: re-reads tx + operations from
  // Horizon and checks success + issuer-verified stablecoin legs,
  // optionally against expected payee/amount. A facilitator claim is
  // never taken on trust.
  if (u.pathname === '/api/verify') {
    const hash = (u.searchParams.get('tx') || '').toLowerCase();
    const network = u.searchParams.get('network') || 'testnet';
    if (!/^[0-9a-f]{64}$/.test(hash)) return send(res, 400, { error: 'tx must be a 64-hex transaction hash' });
    if (!['mainnet', 'testnet'].includes(network)) return send(res, 400, { error: 'network must be mainnet or testnet' });
    const payTo = u.searchParams.get('payTo') || null;
    if (payTo) {
      try {
        paymentRequired({ resource: '/api/verify', description: 'verify', amountUsdc: 0.01, payTo });
      } catch { return send(res, 400, { error: 'payTo must be a checksum-valid Stellar account' }); }
    }
    const amountRaw = u.searchParams.get('amountUsdc');
    const amountUsdc = amountRaw === null ? null : strictDecimal(amountRaw);
    if (amountRaw !== null && amountUsdc === null) {
      return send(res, 400, { error: 'amountUsdc must be a positive decimal with at most 7 places' });
    }
    const verdict = await verifySettlementTx(hash, { network, expected: { payTo, amountUsdc } });
    return send(res, verdict.error && !verdict.checks ? 502 : 200, verdict);
  }

  // Evidence bundle: one JSON joining indexer row, envelope evidence,
  // catalog entry and independent settlement verification for a tx —
  // the observe -> guard -> facilitator -> receipt chain in one call.
  if (u.pathname === '/api/bundle') {
    const hash = (u.searchParams.get('tx') || '').toLowerCase();
    const network = u.searchParams.get('network') || indexNetwork;
    if (!/^[0-9a-f]{64}$/.test(hash)) return send(res, 400, { error: 'tx must be a 64-hex transaction hash' });
    if (!['mainnet', 'testnet'].includes(network)) return send(res, 400, { error: 'network must be mainnet or testnet' });
    const row = indexer.data.rows.find((r) => r.tx === hash) || null;
    const catalogEntry = row?.payee
      ? indexer.catalog().find((c) => c.payee === row.payee) || null : null;
    const verification = await verifySettlementTx(hash, {
      network, expected: row ? { payTo: row.payee, amountUsdc: row.amountUsdc } : null,
    });
    return send(res, 200, {
      tx: hash, network, generatedAt: new Date().toISOString(),
      indexed: Boolean(row), row, catalogEntry, verification,
      retention: { prunedTotal: indexer.stats().prunedTotal, pruneChain: indexer.stats().pruneChain },
      classifierEval: evaluateClassifier(),
    });
  }

  // Persistent indexer: stats + derived catalog + recent scored rows.
  if (u.pathname === '/api/indexer') return send(res, 200, indexer.snapshot());
  if (u.pathname === '/api/analytics') return send(res, 200, {
    source: 'horizon-indexer', network: indexNetwork, generatedAt: new Date().toISOString(),
    ...analyzeIndex(indexer.data.rows, indexer.catalog()),
  });
  if (u.pathname === '/api/policy/simulate') {
    const sim = simulatePolicy(indexer.catalog(), {
      perCallCapUsdc: u.searchParams.get('perCallCapUsdc'),
      approvalAboveUsdc: u.searchParams.get('approvalAboveUsdc'),
    });
    return send(res, sim.error ? 400 : 200, sim);
  }
  if (u.pathname === '/api/history') {
    const rawBm = u.searchParams.get('bucketMinutes');
    const bm = rawBm === null ? null : strictInt(rawBm, { min: 1, max: 1440 });
    if (rawBm !== null && ![5, 15, 60, 360, 1440].includes(bm)) {
      return send(res, 400, { error: 'bucketMinutes must be 5, 15, 60, 360 or 1440' });
    }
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
    const sortParam = u.searchParams.get('sort');
    if (sortParam !== null && !['likely', 'evidence', 'volume', 'median', 'recent', 'payers', 'confidence'].includes(sortParam)) {
      return send(res, 400, { error: 'sort is invalid' });
    }
    if (u.searchParams.get('minLikely') !== null
      && strictInt(u.searchParams.get('minLikely'), { min: 0, max: 100000 }) === null) {
      return send(res, 400, { error: 'minLikely must be a non-negative integer' });
    }
    if (u.searchParams.get('limit') !== null
      && strictInt(u.searchParams.get('limit'), { min: 1, max: 500 }) === null) {
      return send(res, 400, { error: 'limit must be an integer 1..500' });
    }
    const live = indexer.catalog();
    return send(res, 200, {
      source: 'horizon-indexer', network: indexNetwork, horizon: indexHorizon,
      generatedAt: new Date().toISOString(),
      stats: { ...indexer.stats(), catalogSize: live.length },
      catalog: queryCatalog(live, {
        q: u.searchParams.get('q') || '', sort: u.searchParams.get('sort') || 'likely',
        minLikely: strictInt(u.searchParams.get('minLikely') ?? '0', { min: 0, max: 100000 }) ?? 0,
        limit: strictInt(u.searchParams.get('limit') ?? '50', { min: 1, max: 500 }) ?? 50,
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


  // ---- Orbit Control Plane (wallet-competitor answer, non-custodial) ----
  if (u.pathname === '/api/control') {
    return send(res, 200, {
      agents: state.agents.map((a) => ({ ...a, usage: agentUsage(a.id) })),
      note: 'Non-custodial for user/agent keys: Orbit Lens never holds user keys or custodies user funds (its own facilitator fee-sponsor secret lives in the Cloudflare secret store; see SECURITY.md). Watch-only wallets, per-agent velocity caps, kill switch, backtest, alerts, route planning.',
    });
  }
  if (u.pathname === '/api/control/agents' && req.method === 'POST') {
    const b = await body(req);
    const prevAgents = structuredClone(state.agents);
    const rollbackAgents = () => { state.agents = prevAgents; };
    if (b.action === 'delete') {
      if (!state.agents.some((a) => a.id === b.id)) return send(res, 404, { error: 'agent not found' });
      if (state.agents.length <= 1) return send(res, 400, { error: 'cannot delete the last agent' });
      state.agents = state.agents.filter((a) => a.id !== b.id);
      persistOrRollback(rollbackAgents); return send(res, 200, { agents: state.agents });
    }
    if (['pause', 'resume', 'kill'].includes(b.action)) {
      const a = state.agents.find((x) => x.id === b.id);
      if (!a) return send(res, 404, { error: 'agent not found' });
      a.status = b.action === 'kill' ? 'killed' : b.action === 'pause' ? 'paused' : 'active';
      persistOrRollback(rollbackAgents); return send(res, 200, { agent: a, agents: state.agents });
    }
    const agentInput = b.agent || b;
    const existingAgent = agentInput && typeof agentInput === 'object'
      ? state.agents.find((x) => x.id === agentInput.id) : null;
    if (existingAgent) {
      const required = ['name', 'wallet', 'dailyCapUsdc', 'perCallCapUsdc',
        'hourlyCapUsdc', 'approvalAboveUsdc', 'status'];
      const missing = required.filter((k) => !(k in agentInput));
      if (missing.length) {
        return send(res, 400, { error: 'agent update is full-replace; missing fields: ' + missing.join(', ') });
      }
    }
    const { agent, error } = validateAgent(agentInput);
    if (error) return send(res, 400, { error });
    const i = state.agents.findIndex((x) => x.id === agent.id);
    if (i >= 0) state.agents[i] = agent;
    else {
      if (state.agents.length >= 50) return send(res, 400, { error: 'agent limit 50' });
      state.agents.push(agent);
    }
    persistOrRollback(rollbackAgents); return send(res, 200, { agent, agents: state.agents });
  }
  if (u.pathname === '/api/control/evaluate' && req.method === 'POST') {
    const b = await body(req);
    // Unknown agentId is a 404, never a silent evaluation against a
    // different agent's caps.
    const agent = b.agentId === undefined
      ? state.agents[0] : state.agents.find((x) => x.id === b.agentId);
    if (!agent) return send(res, 404, { error: 'agent not found' });
    const verdict = evaluateAgent(agent, agentUsage(agent.id),
      { host: b.host, category: b.category, amountUsdc: b.amountUsdc, evidenceScore: b.evidenceScore });
    const reserve = b.reserve === true && verdict.decision === 'ALLOW';
    const rec = { at: new Date().toISOString(), agentId: agent.id,
      api: String(b.api || b.host || 'dry-run').slice(0, 120),
      host: typeof b.host === 'string' ? b.host.slice(0, 253) : null,
      amountUsdc: Number(b.amountUsdc), decision: verdict.decision,
      reasons: verdict.reasons, dryRun: !reserve, ...(reserve ? { reservation: true } : {}) };
    rec.receipt = receiptHash(rec);
    if (reserve) {
      // SDK path: an ALLOW reserves budget in the ledger so velocity
      // caps bind across calls. UI dry-runs send no reserve flag.
      const snap = snapshotSpend();
      state.ledger.unshift(rec);
      recordSpend(state, rec.amountUsdc);
      recordAgentSpend(state, agent.id, rec.amountUsdc);
      persistOrRollback(() => restoreSpend(snap));
    }
    return send(res, 200, { agentId: agent.id, ...verdict, receipt: rec.receipt,
      reserved: reserve,
      usage: agentUsage(agent.id),
      alert: alertPayload({ ...rec, decision: verdict.decision }, 'telegram') });
  }

  // Payment Intent Attestation + counterfactual policy replay.
  // Operator-gated POST: binds intent fields, explains risk, replays
  // alternative policies, claims the nonce once, hash-links the
  // decision into the audit chain. Simulation only: moves no funds.
  if (u.pathname === '/api/intent' && req.method === 'POST') {
    const b = await body(req);
    const agent = b.agentId === undefined
      ? state.agents[0] : state.agents.find((x) => x.id === b.agentId);
    if (b.agentId !== undefined && !agent) return send(res, 404, { error: 'agent not found' });
    const usage = agentUsage(agent.id);
    const payee = (b.intent || b)?.payee;
    const payeeSeen = typeof payee === 'string'
      && indexer.catalog().some((c) => c.payee === payee);
    const out = attestIntent(b.intent || b, {
      policy: agent, agent, usage, spentToday: usage.spentToday,
      payeeSeen, velocityLastHour: usage.callsHour,
      variants: b.variants || {},
    });
    if (out.error) return send(res, 400, { error: out.error });
    if (auditChain.length >= AUDIT_CAP) {
      return send(res, 503, { error: 'audit chain full; archive and rotate before new attestations' });
    }
    if (!intentNonces.claim(out.intent.agent, out.intent.nonce, out.intent.expiresAt)) {
      return send(res, 409, { error: 'nonce already attested for this agent (replay)' });
    }
    const rec = auditAppend(auditChain, {
      at: new Date().toISOString(), kind: 'intent-attestation',
      intentId: out.intentId, decision: out.decision.decision,
      amountUsdc: out.intent.amountUsdc, host: out.intent.host,
      riskScore: out.risk.score,
    });
    // Persist nonce burn + audit link before answering, fail closed:
    // a restart must not resurrect this nonce or lose this decision.
    // On save failure roll both back: the client got a 503 and never
    // received an attestation, so its retry must not hit a burned
    // nonce / phantom audit link.
    const prevNonces = state.intentNonces;
    state.intentNonces = intentNonces.entries();
    persistOrRollback(() => {
      auditChain.length -= 1;
      intentNonces.release(out.intent.agent, out.intent.nonce);
      state.intentNonces = prevNonces;
    });
    return send(res, 200, { ...out, audit: { seq: rec.seq, hash: rec.hash,
      verify: auditVerify(auditChain) } });
  }
  // Transparent unit-economics model (public, read-only).
  if (u.pathname === '/api/pricing') {
    const params = {};
    for (const k of ['callsPerDay','priceUsdc','facilitatorFeePct',
      'stellarFeeUsdcPerCall','guardMonthlyUsdc','expectedMonthlyLossUsdc',
      'lossReductionPct']) {
      const v = u.searchParams.get(k);
      if (v !== null) {
        const parsed = strictDecimal(v, { min: -1, max: 1e12, decimals: 10 });
        params[k] = parsed === null ? NaN : parsed;
      }
    }
    const out = unitEconomics(params);
    return send(res, out.error ? 400 : 200, out);
  }
  // MCP tool manifest for agent frameworks (read/decision tools only).
  if (u.pathname === '/api/mcp') return send(res, 200, mcpManifest());
  // Declared key-separation posture + audit-chain head (public keys only).
  if (u.pathname === '/api/security') {
    return send(res, 200, {
      keySeparation: checkKeySeparation(keyRoles),
      keyRotation: keyRotationPlan(keyRoles),
      requireKeySeparation: process.env.ORBIT_REQUIRE_KEY_SEPARATION === '1',
      auditChain: auditVerify(auditChain),
      honestScope: 'undeclared roles are unknown, not proven separate; live facilitator/admin rotation still needs the owner',
    });
  }
  if (u.pathname === '/api/backtest') {
    const agentId = u.searchParams.get('agentId');
    const agent = agentId === null ? state.agents[0]
      : state.agents.find((x) => x.id === agentId);
    if (!agent) return send(res, 404, { error: 'agent not found' });
    const rows = indexer.snapshot().recent.filter((r) => r.amountUsdc > 0);
    return send(res, 200, { agentId: agent.id, source: 'indexed candidate-or-better + possible payments',
      rows: rows.length, ...backtest(agent, rows) });
  }
  if (u.pathname === '/api/route') {
    const plan = planRoute({ from: u.searchParams.get('from') || 'stellar',
      to: u.searchParams.get('to') || 'base',
      amountUsdc: u.searchParams.get('amountUsdc') || 10,
      destination: u.searchParams.get('destination') || '' });
    return send(res, plan.error ? 400 : 200, plan);
  }
  if (u.pathname === '/api/alerts/preview') {
    const channelParam = u.searchParams.get('channel');
    if (channelParam !== null && !['telegram', 'webhook'].includes(channelParam)) {
      return send(res, 400, { error: 'channel must be telegram or webhook' });
    }
    const channel = channelParam === 'webhook' ? 'webhook' : 'telegram';
    const last = state.ledger[0] || { decision: 'DENY', api: 'Unknown API', amountUsdc: 0.08,
      reasons: ['host not allowlisted'], receipt: 'preview' };
    return send(res, 200, alertPayload(last, channel));
  }
  if (u.pathname === '/api/sdk') {
    const agentId = u.searchParams.get('agentId');
    const agent = agentId === null ? state.agents[0]
      : state.agents.find((x) => x.id === agentId);
    if (!agent) return send(res, 404, { error: 'agent not found' });
    return send(res, 200, sdkSnippet(agent), 'text/javascript; charset=utf-8');
  }
  // Watch-only wallet: live Horizon portfolio + activity + risk + backtest.
  // Read-only public data; address strictly validated, fixed Horizon origins.
  if (u.pathname === '/api/wallet') {
    const id = u.searchParams.get('address') || '';
    const networkParam = u.searchParams.get('network');
    if (networkParam !== null && !['mainnet', 'testnet'].includes(networkParam)) {
      return send(res, 400, { error: 'network must be mainnet or testnet' });
    }
    const network = networkParam === 'testnet' ? 'testnet' : 'mainnet';
    if (!STELLAR_ACCOUNT_RE.test(id)) return send(res, 400, { error: 'address must be a Stellar G… public key' });
    const horizon = network === 'testnet' ? 'https://horizon-testnet.stellar.org' : 'https://horizon.stellar.org';
    try {
      const [acctRes, payRes] = await Promise.all([
        fetch(`${horizon}/accounts/${id}`, { signal: AbortSignal.timeout(15000) }),
        fetch(`${horizon}/accounts/${id}/payments?order=desc&limit=100`, { signal: AbortSignal.timeout(15000) }),
      ]);
      if (!acctRes.ok) return send(res, acctRes.status === 404 ? 404 : 502,
        { error: 'account not found on ' + network + ' (unfunded accounts do not exist on Horizon yet)' });
      const acct = await acctRes.json();
      if (!acct || typeof acct !== 'object' || !Array.isArray(acct.balances)) {
        return send(res, 502, { error: 'horizon account malformed' });
      }
      const paysRaw = payRes.ok ? (await payRes.json())?._embedded?.records : [];
      const pays = Array.isArray(paysRaw) ? paysRaw.slice(0, 100) : [];
      const payments = pays.filter((p) => p && typeof p === 'object').map((p) => {
        const out = p.from === id || p.source_account === id;
        return { at: p.created_at, type: p.type, direction: out ? 'out' : 'in',
          amount: strictDecimal(String(p.amount || p.source_amount || ''), { max: 1e12 }) || 0,
          asset: p.asset_code || (p.asset_type === 'native' ? 'XLM' : p.asset_type),
          counterparty: out ? (p.to || null) : (p.from || p.source_account || null),
          tx: p.transaction_hash };
      }).filter((p) => p.amount > 0);
      const balances = acct.balances.filter((b) => b && typeof b === 'object').map((b) => ({
        asset: typeof b.asset_code === 'string' ? b.asset_code.slice(0, 12) : 'XLM',
        issuer: typeof b.asset_issuer === 'string' ? b.asset_issuer : null,
        balance: strictDecimal(String(b.balance ?? ''), { min: -1, max: 1e12 }) ?? 0,
        limit: typeof b.limit === 'string' ? b.limit.slice(0, 32) : null }));
      const walletAgentId = u.searchParams.get('agentId');
      const agent = walletAgentId === null ? state.agents[0]
        : state.agents.find((x) => x.id === walletAgentId);
      if (!agent) return send(res, 404, { error: 'agent not found' });
      const outRows = payments.filter((p) => p.direction === 'out')
        .map((p) => ({ at: p.at, amountUsdc: p.asset === 'USDC' ? p.amount : null })).filter((r) => r.amountUsdc > 0);
      return send(res, 200, {
        address: id, network, watchOnly: true, sequence: acct.sequence,
        subentryCount: acct.subentry_count, balances,
        thresholds: acct.thresholds && typeof acct.thresholds === 'object' ? acct.thresholds : null,
        signers: (Array.isArray(acct.signers) ? acct.signers : [])
          .filter((s) => s && typeof s === 'object')
          .map((s) => ({ key: typeof s.key === 'string' ? s.key : null,
            weight: Number.isInteger(s.weight) ? s.weight : null,
            type: typeof s.type === 'string' ? s.type.slice(0, 32) : null })),
        payments: payments.slice(0, 25),
        risk: walletRisk(payments, acct.balances || [], network),
        backtest: { agentId: agent.id, rows: outRows.length, ...backtest(agent, outRows) },
        explorer: network === 'testnet'
          ? 'https://horizon-testnet.stellar.org/accounts/' + id
          : 'https://stellar.expert/explorer/public/account/' + id,
      });
    } catch (e) {
      console.error('[orbit] wallet read failed:', String(e?.message || e).slice(0, 200));
      return send(res, 502, { error: 'wallet read failed' });
    }
  }

  if (u.pathname === '/api/rpc/events') {
    try { return send(res, 200, await rpcUsdcEvents()); }
    catch (e) {
      console.error('[orbit] rpc events failed:', String(e?.message || e).slice(0, 200));
      return send(res, 502, { live: false, error: 'rpc events unavailable' });
    }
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
    // Persist failure rolls the reservation back (no settlement has
    // happened yet) instead of consuming daily cap for a 503.
    const snapRun = snapshotSpend();
    state.ledger.unshift(rec);
    if (verdict.decision === 'ALLOW') recordSpend(state, rec.amountUsdc);
    let approvalId = null;
    if (verdict.decision === 'NEEDS_APPROVAL') {
      approvalId = rec.receipt + '-' + randomBytes(6).toString('hex');
      state.approvals.unshift({ ...rec, category: item.category,
        id: approvalId,
        result: item.result, expiresAt: Date.now() + 10 * 60 * 1000 });
    }
    persistOrRollback(() => restoreSpend(snapRun));
    if (verdict.decision === 'ALLOW') { await maybeSettle(rec); persistAfterSettle(); }
    return send(res, 200, { rec, approvalId, result: verdict.decision === 'ALLOW' ? item.result : null });
  }

  if (u.pathname === '/api/approve' && req.method === 'POST') {
    const { id, ok } = await body(req);
    // Strict boolean: Boolean('false') is true, so a stringly-typed
    // reject must never approve a payment.
    if (typeof ok !== 'boolean' || typeof id !== 'string') {
      return send(res, 400, { error: 'id (string) and ok (boolean) required' });
    }
    store.prune(); // drop expired approvals
    const a = state.approvals.find((x) => x.id === id);
    if (!a) { persistAfterSettle(); return send(res, 404, { error: 'not found or expired' }); }
    state.approvals.splice(state.approvals.indexOf(a), 1);
    // Re-check policy at approval time: budget may have been spent (or the
    // allowlist changed) while the request waited. Approval only waives the
    // approval threshold, never the caps or allowlist.
    let approveOk = ok;
    let denyReason = null;
    if (approveOk) {
      const recheck = evaluate(state.policy, spent(), { host: a.host, category: a.category, amountUsdc: a.amountUsdc });
      if (recheck.decision === 'DENY') { approveOk = false; denyReason = recheck.reasons; }
    }
    const snapApprove = snapshotSpend();
    // snapshotSpend captured approvals AFTER the splice above; restore
    // must bring the consumed approval back, so re-add it to the snap.
    snapApprove.approvals.unshift(a);
    const rec = { ...a, decision: approveOk ? 'APPROVED' : 'DENIED', at: new Date().toISOString(), ...(denyReason ? { reasons: ['approval blocked: ' + denyReason.join(', ')] } : {}) };
    delete rec.result; delete rec.id; delete rec.expiresAt; delete rec.category;
    rec.receipt = receiptHash(rec);
    // Same reserve-before-settle as /api/agent/run: approval consumed and
    // decision persisted before any settlement await.
    state.ledger.unshift(rec);
    if (approveOk) recordSpend(state, rec.amountUsdc);
    persistOrRollback(() => restoreSpend(snapApprove));
    if (approveOk) { await maybeSettle(rec); persistAfterSettle(); }
    return send(res, 200, { rec, result: approveOk ? a.result : null });
  }

  if (u.pathname === '/api/horizon') {
    const networkParam = u.searchParams.get('network');
    if (networkParam !== null && !['mainnet', 'testnet'].includes(networkParam)) {
      return send(res, 400, { error: 'network must be mainnet or testnet' });
    }
    const network = networkParam === 'testnet' ? 'testnet' : 'mainnet';
    const horizon = network === 'testnet' ? 'https://horizon-testnet.stellar.org' : 'https://horizon.stellar.org';
    try {
      const r = await fetch(horizon + '/ledgers?order=desc&limit=1', { signal: AbortSignal.timeout(10000), redirect: 'error' });
      if (!r.ok) throw new Error('horizon ' + r.status);
      const j = await r.json();
      const records = j?._embedded?.records;
      const l = Array.isArray(records) ? records[0] : null;
      if (!l || !Number.isSafeInteger(l.sequence)) throw new Error('horizon ledger malformed');
      return send(res, 200, { live: true, network, ledger: l.sequence,
        closedAt: typeof l.closed_at === 'string' ? l.closed_at : null,
        txCount: Number.isSafeInteger(l.successful_transaction_count)
          ? l.successful_transaction_count : null });
    } catch (e) {
      console.error('[orbit] horizon read failed:', String(e?.message || e).slice(0, 200));
      return send(res, 502, { live: false, network, error: 'horizon unavailable' });
    }
  }

  if (u.pathname === '/api/account') {
    const id = u.searchParams.get('id') || '';
    if (!/^G[A-Z2-7]{55}$/.test(id)) return send(res, 400, { error: 'invalid Stellar public key format' });
    const networkParam = u.searchParams.get('network');
    if (networkParam !== null && !['mainnet', 'testnet'].includes(networkParam)) {
      return send(res, 400, { error: 'network must be mainnet or testnet' });
    }
    // Default mainnet: the dashboard lookup is labelled mainnet, so the
    // server must query mainnet unless testnet is asked for explicitly.
    const network = networkParam === 'testnet' ? 'testnet' : 'mainnet';
    const horizon = network === 'testnet' ? 'https://horizon-testnet.stellar.org' : 'https://horizon.stellar.org';
    try {
      const r = await fetch(horizon + '/accounts/' + id, { signal: AbortSignal.timeout(10000) });
      if (!r.ok) return send(res, r.status === 404 ? 404 : 502, { error: 'account not found on ' + network, network });
      const j = await r.json();
      if (!j || typeof j !== 'object' || j.id !== id || !Array.isArray(j.balances)) {
        return send(res, 502, { error: 'horizon account malformed', network });
      }
      return send(res, 200, { id: j.id, balances: j.balances.slice(0, 100),
        sequence: typeof j.sequence === 'string' ? j.sequence.slice(0, 32) : null, network });
    } catch (e) {
      console.error('[orbit] account read failed:', String(e?.message || e).slice(0, 200));
      return send(res, 502, { error: 'account read failed', network });
    }
  }

  if (u.pathname === '/api/scan') {
    const scanNetwork = u.searchParams.get('network');
    if (scanNetwork !== null && !['mainnet', 'testnet'].includes(scanNetwork)) {
      return send(res, 400, { error: 'network must be mainnet or testnet' });
    }
    const net = scanNetwork === 'testnet' ? 'https://horizon-testnet.stellar.org' : 'https://horizon.stellar.org';
    const limitRaw = u.searchParams.get('limit');
    const limit = limitRaw === null ? 500 : strictInt(limitRaw, { min: 10, max: 1000 });
    if (limit === null) return send(res, 400, { error: 'limit must be an integer 10..1000' });
    try {
      let ops = [];
      let url = net + '/operations?order=desc&limit=200';
      while (ops.length < limit && url) {
        const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
        if (!r.ok) throw new Error('horizon ' + r.status);
        const j = await r.json();
        const records = j?._embedded?.records;
        if (!Array.isArray(records)) throw new Error('horizon operations malformed');
        if (!records.length) break;
        ops = ops.concat(records.slice(0, 200));
        const next = j?._links?.next?.href;
        url = null;
        if (typeof next === 'string') {
          try {
            const parsedNext = new URL(next);
            if (parsedNext.origin === net && parsedNext.pathname === '/operations') url = parsedNext.href;
          } catch { url = null; }
        }
      }
      ops = ops.slice(0, limit);
      const network = net.includes('testnet') ? 'testnet' : 'mainnet';
      const rows = ops.map((op) => ({ id: op.id, type: op.type, at: op.created_at, source: op.source_account, tx: op.transaction_hash, ...classifyOp(op, network) }));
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
      const summary = aggregate(ops, network);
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
    } catch (e) {
      console.error('[orbit] scan failed:', String(e?.message || e).slice(0, 200));
      return send(res, 502, { live: false, error: 'scan unavailable' });
    }
  }

  let pathname = u.pathname;
  try { pathname = decodeURIComponent(u.pathname); } catch { return send(res, 400, { error: 'bad path' }); }
  const publicRoot = path.join(root, 'public');
  const fp = pathname === '/' ? path.join(publicRoot, 'index.html')
    : path.resolve(publicRoot, '.' + pathname);
  // realpath containment: a symlink inside public/ must not escape it.
  let realFp = null;
  try {
    const realRoot = fs.realpathSync(publicRoot);
    const cand = fs.realpathSync(fp);
    if ((cand === realRoot || cand.startsWith(realRoot + path.sep)) && fs.statSync(cand).isFile()) realFp = cand;
  } catch { realFp = null; }
  if (realFp) {
    const fp2 = realFp;
    const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
    const type = types[path.extname(fp2).toLowerCase()];
    if (!type) return send(res, 404, { error: 'not found' });
    const size = fs.statSync(fp2).size;
    if (size > 16 * 1024 * 1024) return send(res, 404, { error: 'not found' });
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-type': type, ...SECURITY_HEADERS,
        'content-length': size });
      return res.end();
    }
    const fd = fs.openSync(fp2, 'r');
    try {
      const buf = Buffer.alloc(size);
      const read = fs.readSync(fd, buf, 0, size, 0);
      return send(res, 200, type.startsWith('image/') ? buf.subarray(0, read) : buf.subarray(0, read).toString('utf8'), type);
    } finally { fs.closeSync(fd); }
  }
  return send(res, 404, { error: 'not found' });
}

server.headersTimeout = 15000;
server.requestTimeout = 60000;
server.keepAliveTimeout = 5000;

// Bind loopback by default. Exposing beyond loopback requires ORBIT_TOKEN
// (enforced fail-closed at startup above); with a token set, the POST
// endpoints require it from every client, loopback included.
server.listen(PORT, HOST, () => {
  const { port } = server.address();
  console.log('Orbit Lens http://' + HOST + ':' + port);
  console.log(auth.required
    ? '[orbit] auth: ORBIT_TOKEN required for POST /api/policy, /api/agent/run, /api/approve, /api/indexer/sync, /api/control/agents, /api/control/evaluate, /api/intent and GET /api/state, /api/control, /api/alerts/preview, /api/sdk, /api/backtest'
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
