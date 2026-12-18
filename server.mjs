import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY, evaluate, receiptHash } from './src/policy.js';
import { classifyOp, aggregate } from './src/classify.js';
import { loadKeys, settleReceipt, PROOF_FILE } from './src/settle.js';

const root = path.dirname(fileURLToPath(import.meta.url));
let policy = { ...DEFAULT_POLICY };
let ledger = [];
let approvals = [];

export const catalog = [
  { id: 'weather', host: 'api.weather.example', category: 'data', amountUsdc: 0.05, label: 'Weather nowcast', result: 'Jakarta 31C, rain risk 20%' },
  { id: 'prices', host: 'api.prices.example', category: 'data', amountUsdc: 0.12, label: 'XLM price pulse', result: 'XLM pulse delivered' },
  { id: 'translate', host: 'api.translate.example', category: 'ai', amountUsdc: 0.35, label: 'Translate document', result: 'Translation delivered' },
  { id: 'unknown', host: 'api.unknown.example', category: 'data', amountUsdc: 0.08, label: 'Unknown API', result: 'never delivered' },
  { id: 'big', host: 'api.prices.example', category: 'data', amountUsdc: 0.90, label: 'Bulk data dump', result: 'never delivered' },
];

const spent = () => ledger
  .filter((x) => x.decision === 'ALLOW' || x.decision === 'APPROVED')
  .reduce((a, x) => a + x.amountUsdc, 0);

function send(res, code, obj, type = 'application/json') {
  res.writeHead(code, { 'content-type': type });
  res.end(type === 'application/json' ? JSON.stringify(obj) : obj);
}
async function body(req) {
  let d = '';
  for await (const c of req) d += c;
  return d ? JSON.parse(d) : {};
}
function readProof() {
  try { return JSON.parse(fs.readFileSync(PROOF_FILE, 'utf8')); } catch { return null; }
}

// On ALLOW/APPROVED with a local testnet key present, settle for real on
// Stellar testnet and anchor the receipt hash in the memo. Without a key
// (e.g. a fresh clone), the decision is recorded as simulated, labelled so.
async function maybeSettle(rec) {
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
  const u = new URL(req.url, 'http://x');

  if (u.pathname === '/api/state') {
    return send(res, 200, {
      policy, catalog, ledger, approvals,
      spentToday: +spent().toFixed(2),
      network: 'stellar:testnet',
      mode: loadKeys() ? 'LIVE testnet settlement enabled (local key present)' : 'SIMULATION - run npm run settle to enable live testnet settlement',
      proof: readProof(),
    });
  }
  if (u.pathname === '/api/proof') return send(res, 200, readProof() || { error: 'no settlement yet' });
  if (u.pathname === '/api/policy' && req.method === 'POST') {
    policy = { ...policy, ...(await body(req)) };
    return send(res, 200, { policy });
  }

  // x402-style paid endpoint: without payment proof it answers 402 with the
  // payment requirements an agent (or facilitator) needs to settle.
  if (u.pathname.startsWith('/api/paid/')) {
    const item = catalog.find((x) => x.id === u.pathname.split('/').pop());
    if (!item) return send(res, 404, { error: 'unknown api' });
    if (req.headers['x-payment']) return send(res, 200, { result: item.result, paid: true });
    return send(res, 402, {
      x402Version: 1,
      error: 'Payment Required',
      accepts: [{
        scheme: 'exact', network: 'stellar:testnet',
        maxAmountRequired: String(Math.round(item.amountUsdc * 1e7)),
        asset: 'native XLM (testnet demo settlement)',
        payTo: loadKeys()?.merchant.publicKey || 'run npm run settle to create the merchant account',
        resource: u.pathname, description: item.label,
      }],
    });
  }

  if (u.pathname === '/api/agent/run' && req.method === 'POST') {
    const { id } = await body(req);
    const item = catalog.find((x) => x.id === id);
    if (!item) return send(res, 404, { error: 'unknown api' });
    const verdict = evaluate(policy, spent(), item);
    const rec = {
      at: new Date().toISOString(), api: item.label, host: item.host,
      amountUsdc: item.amountUsdc, decision: verdict.decision, reasons: verdict.reasons,
      x402: '402 Payment Required -> policy gate -> ' + (verdict.decision === 'ALLOW' ? 'settling on stellar:testnet' : verdict.decision.toLowerCase()),
    };
    rec.receipt = receiptHash(rec);
    if (verdict.decision === 'ALLOW') await maybeSettle(rec);
    ledger.unshift(rec);
    if (verdict.decision === 'NEEDS_APPROVAL') approvals.unshift({ ...rec, id: rec.receipt, result: item.result });
    return send(res, 200, { rec, result: verdict.decision === 'ALLOW' ? item.result : null });
  }

  if (u.pathname === '/api/approve' && req.method === 'POST') {
    const { id, ok } = await body(req);
    const a = approvals.find((x) => x.id === id);
    if (!a) return send(res, 404, { error: 'not found' });
    approvals = approvals.filter((x) => x.id !== id);
    const rec = { ...a, decision: ok ? 'APPROVED' : 'DENIED', at: new Date().toISOString() };
    delete rec.result; delete rec.id;
    rec.receipt = receiptHash(rec);
    if (ok) await maybeSettle(rec);
    ledger.unshift(rec);
    return send(res, 200, { rec, result: ok ? a.result : null });
  }

  if (u.pathname === '/api/horizon') {
    try {
      const r = await fetch('https://horizon-testnet.stellar.org/ledgers?order=desc&limit=1');
      const j = await r.json();
      const l = j._embedded.records[0];
      return send(res, 200, { live: true, network: 'testnet', ledger: l.sequence, closedAt: l.closed_at, txCount: l.successful_transaction_count });
    } catch (e) { return send(res, 200, { live: false, error: String(e) }); }
  }

  if (u.pathname === '/api/account') {
    const id = u.searchParams.get('id') || '';
    if (!/^G[A-Z2-7]{55}$/.test(id)) return send(res, 400, { error: 'invalid Stellar public key format' });
    const r = await fetch('https://horizon-testnet.stellar.org/accounts/' + id);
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
        const r = await fetch(url);
        const j = await r.json();
        ops = ops.concat(j._embedded.records);
        url = j._links.next?.href;
      }
      ops = ops.slice(0, limit);
      const rows = ops.map((op) => ({ id: op.id, type: op.type, at: op.created_at, source: op.source_account, tx: op.transaction_hash, ...classifyOp(op) }));
      return send(res, 200, { live: true, network: net.includes('testnet') ? 'testnet' : 'mainnet', scannedAt: new Date().toISOString(), summary: aggregate(ops), rows });
    } catch (e) { return send(res, 200, { live: false, error: String(e) }); }
  }

  const file = u.pathname === '/' ? 'public/index.html' : 'public' + u.pathname;
  const fp = path.join(root, file);
  if (fp.startsWith(path.join(root, 'public')) && fs.existsSync(fp) && fs.statSync(fp).isFile()) {
    const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json' };
    return send(res, 200, fs.readFileSync(fp, 'utf8'), types[path.extname(fp)] || 'text/plain');
  }
  return send(res, 404, { error: 'not found' });
});

server.listen(process.env.PORT || 4177, () => console.log('Orbit Lens http://localhost:' + (process.env.PORT || 4177)));
