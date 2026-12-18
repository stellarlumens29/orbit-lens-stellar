// Orbit Lens dashboard. Works in two modes:
//  - server mode (npm start): talks to /api/*, allowed payments settle for
//    real on Stellar testnet when a local key exists.
//  - static mode (GitHub Pages): Horizon scan + policy gate run client-side,
//    settlement proof is read from proof.json. Labelled honestly in the UI.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
let SERVER = true;
let state = null;

// --- client-side mirrors of src/policy.js + src/classify.js (static mode) ---
const DEFAULT_POLICY = { dailyCapUsdc: 5, perCallCapUsdc: 0.5, approvalAboveUsdc: 0.25, allowlist: ['api.weather.example', 'api.prices.example', 'api.translate.example'], blockedCategories: ['gambling', 'adult'] };
const CATALOG = [
  { id: 'weather', host: 'api.weather.example', category: 'data', amountUsdc: 0.05, label: 'Weather nowcast', result: 'Jakarta 31C, rain risk 20%' },
  { id: 'prices', host: 'api.prices.example', category: 'data', amountUsdc: 0.12, label: 'XLM price pulse', result: 'XLM pulse delivered' },
  { id: 'translate', host: 'api.translate.example', category: 'ai', amountUsdc: 0.35, label: 'Translate document', result: 'Translation delivered' },
  { id: 'unknown', host: 'api.unknown.example', category: 'data', amountUsdc: 0.08, label: 'Unknown API', result: 'never delivered' },
  { id: 'big', host: 'api.prices.example', category: 'data', amountUsdc: 0.90, label: 'Bulk data dump', result: 'never delivered' },
];
function evaluate(policy, spentToday, req) {
  const reasons = [];
  if (!policy.allowlist.includes(req.host)) reasons.push('host not allowlisted');
  if (policy.blockedCategories.includes(req.category)) reasons.push('category blocked');
  if (req.amountUsdc > policy.perCallCapUsdc) reasons.push('per-call cap exceeded');
  if (spentToday + req.amountUsdc > policy.dailyCapUsdc) reasons.push('daily cap exceeded');
  if (reasons.length) return { decision: 'DENY', reasons };
  if (req.amountUsdc > policy.approvalAboveUsdc) return { decision: 'NEEDS_APPROVAL', reasons: ['above approval threshold'] };
  return { decision: 'ALLOW', reasons: ['within policy'] };
}
function receiptHash(r) { let h = 2166136261; const s = JSON.stringify(r); for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(16).padStart(8, '0'); }
function classifyOp(op) {
  const reasons = []; let score = 0;
  const changes = op.asset_balance_changes || [];
  const STABLES = ['USDC', 'EURC', 'USDT0', 'USDE', 'MGUSD', 'YLDS', 'PYUSD'];
  const usdc = changes.filter((c) => STABLES.includes((c.asset_code || '').toUpperCase()));
  if (op.type === 'payment' && STABLES.includes((op.asset_code || '').toUpperCase())) usdc.push({ asset_code: op.asset_code, amount: op.amount });
  if (op.type === 'invoke_host_function') { score += 2; reasons.push('Soroban invoke (SAC transfer shape)'); }
  if (usdc.length) { score += 3; reasons.push('stablecoin balance change'); }
  const amounts = usdc.map((c) => Math.abs(parseFloat(c.amount || '0'))).filter(Boolean);
  const amt = amounts.length ? Math.max(...amounts) : 0;
  if (amt > 0 && amt <= 1) { score += 2; reasons.push('micropayment <= $1'); }
  else if (amt > 1 && amt <= 25) { score += 1; reasons.push('small payment <= $25'); }
  if (op.type === 'payment' && usdc.length) { score += 1; reasons.push('classic USDC payment'); }
  const label = score >= 6 ? 'LIKELY_AGENT_PAYMENT' : score >= 4 ? 'POSSIBLE_AGENT_PAYMENT' : 'OTHER';
  return { score, label, reasons, amountUsdc: amt || null };
}

async function loadProof() {
  try {
    const p = SERVER && state?.proof ? state.proof : await (await fetch('proof.json')).json();
    if (!p.txHash) throw new Error('no proof');
    $('proof').innerHTML = `<div class="row"><span>${esc(p.label)} · receipt ${esc(p.receipt)} · memo ${esc(p.memo)} · ${esc(p.amountXlm)} XLM testnet · ledger ${esc(p.ledger)}</span><b class="ALLOW">SETTLED</b></div>
    <p>Tx <a href="${esc(p.explorer)}" target="_blank" rel="noopener">${esc(p.txHash)}</a><br>Agent ${esc(p.agent)}<br>Merchant ${esc(p.merchant)}<br>Settled ${esc(p.settledAt)} on ${esc(p.network)}</p>`;
  } catch { $('proof').textContent = 'No settlement proof yet. Run npm run settle locally.'; }
}

function render() {
  const s = state;
  $('spent').textContent = '$' + s.spentToday.toFixed(2);
  $('cap').textContent = '$' + s.policy.dailyCapUsdc.toFixed(2);
  $('daily').value = s.policy.dailyCapUsdc;
  $('percall').value = s.policy.perCallCapUsdc;
  $('approval').value = s.policy.approvalAboveUsdc;
  $('net').textContent = SERVER ? s.mode : 'static demo · Horizon live · proof anchored on testnet';
  $('catalog').innerHTML = s.catalog.map((c) => `<button class="api" onclick="run('${c.id}')">${esc(c.label)}<small>${esc(c.host)} · $${c.amountUsdc} USDC list price · x402</small></button>`).join('');
  $('approvals').innerHTML = s.approvals.length
    ? s.approvals.map((a) => `<div class="row"><span>${esc(a.api)} $${a.amountUsdc}</span><span><button onclick="approve('${a.id}',true)">Approve</button> <button onclick="approve('${a.id}',false)">Reject</button></span></div>`).join('')
    : 'None.';
  $('ledger').innerHTML = s.ledger.length
    ? s.ledger.map((r) => `<div class="row"><span>${esc(r.api)} · $${r.amountUsdc} · receipt ${esc(r.receipt)}${r.txHash ? ` · <a href="${esc(r.explorer)}" target="_blank" rel="noopener">tx ${esc(r.txHash.slice(0, 12))}…</a>` : ''}${r.settlement ? ` · ${esc(r.settlement)}` : ''}</span><b class="${esc(r.decision)}">${esc(r.decision)}</b></div>`).join('')
    : 'No decisions yet.';
}

async function load() {
  try {
    const r = await fetch('/api/state');
    if (!r.ok) throw new Error('no server');
    state = await r.json();
    SERVER = true;
  } catch {
    SERVER = false;
    if (!state) state = { policy: { ...DEFAULT_POLICY }, catalog: CATALOG, ledger: [], approvals: [], spentToday: 0 };
  }
  render();
  loadProof();
  try {
    const h = SERVER
      ? await (await fetch('/api/horizon')).json()
      : await (await fetch('https://horizon-testnet.stellar.org/ledgers?order=desc&limit=1')).json()
          .then((j) => ({ live: true, ledger: j._embedded.records[0].sequence }));
    $('ledgerInfo').textContent = h.live ? '#' + h.ledger : 'offline';
  } catch { $('ledgerInfo').textContent = 'offline'; }
}

function spentLocal() {
  return state.ledger.filter((x) => x.decision === 'ALLOW' || x.decision === 'APPROVED').reduce((a, x) => a + x.amountUsdc, 0);
}

async function run(id) {
  if (SERVER) {
    $('out').textContent = '402 challenge received. Policy gate deciding… (allowed payments settle on testnet, a few seconds)';
    const j = await (await fetch('/api/agent/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })).json();
    $('out').textContent = j.rec.x402 + '\nDecision: ' + j.rec.decision + ' (' + j.rec.reasons.join(', ') + ')\nReceipt: ' + j.rec.receipt
      + (j.rec.txHash ? '\nSettled tx: ' + j.rec.txHash + '\nExplorer: ' + j.rec.explorer : '')
      + (j.rec.settlement ? '\nSettlement: ' + j.rec.settlement : '')
      + (j.result ? '\nResult: ' + j.result : '');
    load();
    return;
  }
  const item = CATALOG.find((x) => x.id === id);
  const verdict = evaluate(state.policy, spentLocal(), item);
  const rec = { at: new Date().toISOString(), api: item.label, host: item.host, amountUsdc: item.amountUsdc, decision: verdict.decision, reasons: verdict.reasons, settlement: verdict.decision === 'ALLOW' ? 'static demo: run npm start + npm run settle for live settlement' : undefined };
  rec.receipt = receiptHash(rec);
  state.ledger.unshift(rec);
  if (verdict.decision === 'NEEDS_APPROVAL') state.approvals.unshift({ ...rec, id: rec.receipt, result: item.result });
  state.spentToday = +spentLocal().toFixed(2);
  $('out').textContent = '402 Payment Required -> policy gate -> ' + verdict.decision.toLowerCase()
    + '\nDecision: ' + verdict.decision + ' (' + verdict.reasons.join(', ') + ')\nReceipt: ' + rec.receipt
    + (verdict.decision === 'ALLOW' ? '\nResult: ' + item.result : '');
  render();
}

async function approve(id, ok) {
  if (SERVER) {
    const j = await (await fetch('/api/approve', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, ok }) })).json();
    $('out').textContent = 'Human decision: ' + j.rec.decision + (j.rec.txHash ? '\nSettled tx: ' + j.rec.txHash : '') + (j.result ? '\nResult: ' + j.result : '');
    load();
    return;
  }
  const a = state.approvals.find((x) => x.id === id);
  state.approvals = state.approvals.filter((x) => x.id !== id);
  const rec = { ...a, decision: ok ? 'APPROVED' : 'DENIED', at: new Date().toISOString() };
  delete rec.result; delete rec.id;
  rec.receipt = receiptHash(rec);
  state.ledger.unshift(rec);
  state.spentToday = +spentLocal().toFixed(2);
  $('out').textContent = 'Human decision: ' + rec.decision + (ok ? '\nResult: ' + a.result : '');
  render();
}

$('save').onclick = async () => {
  const policy = { dailyCapUsdc: +$('daily').value, perCallCapUsdc: +$('percall').value, approvalAboveUsdc: +$('approval').value };
  if (SERVER) await fetch('/api/policy', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(policy) });
  else state.policy = { ...state.policy, ...policy };
  load();
};

$('lookup').onclick = async () => {
  const id = $('acct').value.trim();
  try {
    const j = SERVER
      ? await (await fetch('/api/account?id=' + encodeURIComponent(id))).json()
      : await (await fetch('https://horizon-testnet.stellar.org/accounts/' + encodeURIComponent(id))).json()
          .then((a) => ({ id: a.id, balances: a.balances, sequence: a.sequence }));
    $('acctOut').textContent = JSON.stringify(j, null, 2);
  } catch (e) { $('acctOut').textContent = 'Lookup failed: ' + e; }
};

$('scan').onclick = async () => {
  $('scanOut').textContent = 'Scanning Horizon mainnet…';
  try {
    let rows; let summary; let network = 'mainnet'; let scannedAt = new Date().toISOString();
    if (SERVER) {
      const j = await (await fetch('/api/scan?limit=500')).json();
      if (!j.live) throw new Error(j.error);
      rows = j.rows; summary = j.summary; network = j.network; scannedAt = j.scannedAt;
    } else {
      let ops = []; let url = 'https://horizon.stellar.org/operations?order=desc&limit=200';
      while (ops.length < 500 && url) {
        const j = await (await fetch(url)).json();
        ops = ops.concat(j._embedded.records);
        url = j._links.next?.href;
      }
      ops = ops.slice(0, 500);
      rows = ops.map((op) => ({ at: op.created_at, type: op.type, tx: op.transaction_hash, ...classifyOp(op) }));
      summary = { total: ops.length, likely: rows.filter((r) => r.label === 'LIKELY_AGENT_PAYMENT').length, usdcVolume: +rows.reduce((a, r) => a + (r.amountUsdc || 0), 0).toFixed(2), byLabel: rows.reduce((m, r) => ((m[r.label] = (m[r.label] || 0) + 1), m), {}) };
    }
    $('scanMeta').textContent = network + ' · ' + scannedAt + ' · likely ' + summary.likely + ' · USDC volume $' + summary.usdcVolume;
    const shown = rows.filter((r) => r.label !== 'OTHER').slice(0, 20);
    $('scanOut').innerHTML = (shown.length
      ? shown.map((r) => `<div class="row"><span>${esc(r.at)} · ${esc(r.type)} · $${r.amountUsdc ?? '-'} · ${esc(r.reasons.join(', '))}</span><b class="${r.label === 'LIKELY_AGENT_PAYMENT' ? 'ALLOW' : 'NEEDS_APPROVAL'}">${esc(r.label)} ${r.score}/8</b></div>`).join('')
      : 'No likely agent payments in this window. Try again in a minute.')
      + `<p>Window: ${summary.total} ops · ${esc(JSON.stringify(summary.byLabel))}</p>`;
  } catch (e) { $('scanOut').textContent = 'Scan failed: ' + e; }
};

load();
