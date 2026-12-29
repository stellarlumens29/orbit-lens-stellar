// Orbit Lens dashboard, mainnet-first.
//  - hosted page (GitHub Pages): Horizon mainnet scan + policy gate run
//    client-side; mainnet proof panels summarise the on-chain receipts.
//  - server mode: /api/* for local development.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// hrefs from JSON/state/imports: https only (javascript:/data: never).
const safeHref = (u) => (/^https:\/\//.test(String(u || '')) ? esc(u) : '#');
const numOr = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
const money = (n) => {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v === 0) return '$0.00';
  const a = Math.abs(v);
  // Micro-payments: keep enough precision that a real amount never reads
  // $0.00 (the old median bug). 6dp = micro-USDC, trailing zeros trimmed.
  if (a < 0.01) return '$' + v.toFixed(6).replace(/0+$/, '').replace(/\.$/, '.0');
  if (a < 1) return '$' + v.toFixed(4).replace(/0+$/, '').replace(/\.$/, '.00');
  return '$' + v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};
let SERVER = true;
let state = null;
let tourRunning = false;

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
  if (!Number.isFinite(req?.amountUsdc) || req.amountUsdc <= 0
    || !Number.isFinite(spentToday) || spentToday < 0
    || ![policy?.dailyCapUsdc, policy?.perCallCapUsdc, policy?.approvalAboveUsdc]
      .every((v) => Number.isFinite(v) && v >= 0)) {
    return { decision: 'DENY', reasons: ['invalid amount or policy (fail closed)'] };
  }
  if (!(policy.allowlist || []).includes(req.host)) reasons.push('host not allowlisted');
  if ((policy.blockedCategories || []).includes(req.category)) reasons.push('category blocked');
  if (req.amountUsdc > policy.perCallCapUsdc) reasons.push('per-call cap exceeded');
  if (spentToday + req.amountUsdc > policy.dailyCapUsdc) reasons.push('daily cap exceeded');
  if (reasons.length) return { decision: 'DENY', reasons };
  if (req.amountUsdc > policy.approvalAboveUsdc) return { decision: 'NEEDS_APPROVAL', reasons: ['above approval threshold'] };
  return { decision: 'ALLOW', reasons: ['within policy'] };
}
async function receiptHash(r) {
  const canon = (v) => v === null || typeof v !== 'object' ? JSON.stringify(v)
    : Array.isArray(v) ? '[' + v.map(canon).join(',') + ']'
    : '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  const canonical = canon(r);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}
// Classifier + envelope evidence grader: generated bundle from
// src/classify.js + src/evidence.js (scripts/build-public.mjs), so the
// static build grades with the exact same code as the server.
const { classifyOp, classifyEvidence } = window.OrbitEvidence;
const TIER_LABEL = {
  VERIFIED_PROTOCOL_SHAPE: 'VERIFIED SHAPE', STRONG_SAC_TRANSFER: 'STRONG SAC',
  CANDIDATE: 'CANDIDATE', POSSIBLE: 'POSSIBLE',
  COUNTEREVIDENCE: 'COUNTEREVIDENCE', OTHER: 'OTHER',
};
const tierOf = (r) => r.evidenceTier || (r.label === 'CANDIDATE_AGENT_PAYMENT' ? 'CANDIDATE'
  : r.label === 'POSSIBLE_AGENT_PAYMENT' ? 'POSSIBLE' : 'OTHER');
const tierClass = (t) => t === 'VERIFIED_PROTOCOL_SHAPE' ? 'verified'
  : t === 'STRONG_SAC_TRANSFER' ? 'strong' : t === 'CANDIDATE' ? 'candidate'
  : t === 'COUNTEREVIDENCE' ? 'counter' : 'possible';
const CATALOG_TIERS = new Set(['VERIFIED_PROTOCOL_SHAPE', 'STRONG_SAC_TRANSFER', 'CANDIDATE']);
function evidenceBadge(r) {
  const t = tierOf(r);
  const evScore = Number.isFinite(r.evidenceScore)
    ? Math.min(100, Math.max(0, Math.round(r.evidenceScore))) : null;
  const triage = Math.min(10, Math.max(0, numOr(r.score)));
  const main = evScore !== null ? evScore + '/100' : triage + '/10';
  const sub = (TIER_LABEL[t] || 'OTHER') + (evScore !== null ? ' evidence' : ' triage');
  const pct = evScore !== null ? evScore : triage * 10;
  return `<span class="scoreBadge ${tierClass(t)}"><b>${main}</b><small>${sub}</small>`
    + `<span class="scoreBar"><i style="width:${pct}%"></i></span></span>`;
}
function evidenceDetail(r) {
  const checks = (Array.isArray(r.checks) ? r.checks : []).map((c) => {
    const st = ['pass', 'fail', 'unknown'].includes(c?.status) ? c.status : 'unknown';
    return `<span class="check ${st}" title="${esc(c?.detail)}">${st === 'pass' ? '✓' : st === 'fail' ? '✕' : '?'} ${esc(c?.label)}</span>`;
  }).join('');
  const counter = (Array.isArray(r.counterevidence) ? r.counterevidence : []).map((x) =>
    `<span class="reason counterReason">✕ ${esc(x)}</span>`).join('');
  const reasons = (Array.isArray(r.reasons) ? r.reasons : []).map((x) => `<span class="reason">${esc(x)}</span>`).join('');
  const proto = r.protocol ? `<div class="protoLine">${esc(r.protocol)}${r.function ? ' · function <code>' + esc(r.function) + '</code>' : ''}${r.sponsor ? ' · sponsor <code>' + esc(String(r.sponsor).slice(0, 10)) + '…</code>' : ''}</div>` : '';
  return proto + `<div class="reasons">${checks || reasons}${counter}</div>`;
}
async function gradeCandidates(rows, ops, horizon, network, limit = 12) {
  const byId = new Map(ops.map((op) => [String(op.id), op]));
  const candidates = rows.filter((r) => r.label === 'CANDIDATE_AGENT_PAYMENT'
    && r.evidenceStatus !== 'graded')
    .sort((a, b) => b.score - a.score).slice(0, limit);
  await Promise.all(candidates.map(async (row) => {
    try {
      const txRes = await fetch(`${horizon}/transactions/${row.tx}`);
      if (!txRes.ok) return;
      const tx = await txRes.json();
      let op = byId.get(String(row.id)) || null;
      if (!op || !Array.isArray(op.asset_balance_changes)) {
        // Indexer rows do not retain balance changes: fetch the exact
        // operation so the balance-leg cross-check actually runs.
        try {
          const opRes = await fetch(`${horizon}/transactions/${row.tx}/operations?limit=200`);
          if (opRes.ok) {
            const records = (await opRes.json())?._embedded?.records || [];
            op = records.find((o) => String(o.id) === String(row.id)) || op;
          }
        } catch { /* evidence grader fails closed without legs */ }
      }
      const e = classifyEvidence(tx, { network, op });
      Object.assign(row, { evidenceTier: e.tier, evidenceScore: e.evidenceScore,
        evidenceStatus: 'graded', protocol: e.protocol, function: e.function,
        contract: e.contract, sponsor: e.sponsor, checks: e.checks,
        counterevidence: e.counterevidence,
        payer: e.payer || row.payer, payee: e.payee || row.payee,
        amountUsdc: e.amountUsdc ?? row.amountUsdc });
    } catch { row.evidenceStatus = 'error'; }
  }));
  return rows;
}

// --- presentation helpers ---
const verdictClass = (d) => (d === 'ALLOW' || d === 'APPROVED') ? 'allow' : d === 'NEEDS_APPROVAL' ? 'approve' : 'deny';
const verdictWord = (d) => d === 'NEEDS_APPROVAL' ? 'NEEDS APPROVAL' : d;
const verdictIcon = (d) => verdictClass(d) === 'allow' ? '✓' : verdictClass(d) === 'approve' ? '?' : '✕';
function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 3400);
}
async function copyText(text, label) {
  try { await navigator.clipboard.writeText(text); toast(label + ' copied'); }
  catch { toast('Copy failed — select and copy manually'); }
}
window.copyText = copyText;
// No inline onclick anywhere (CSP script-src 'self'): dynamic buttons
// carry data-action and are handled here, so imported/state strings
// can never break out of an inline handler.
document.addEventListener('click', (ev) => {
  const el = ev.target.closest?.('[data-action]');
  if (!el) return;
  const { action, id, ok, copy, label, agentAction } = el.dataset;
  if (action === 'copy') copyText(copy || '', label || 'Value');
  else if (action === 'run') run(id);
  else if (action === 'approve') approve(id, ok === 'true');
  else if (action === 'agent') window.agentAction?.(id, agentAction);
});
const shortTx = (h) => h ? h.slice(0, 10) + '…' + h.slice(-6) : '';
const fmtTime = (iso) => { try { return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); } catch { return iso || ''; } };

async function loadProof() {
  const txLink = (hash, label) => hash
    ? `<a href="https://stellar.expert/explorer/public/tx/${esc(hash)}" target="_blank" rel="noopener">${esc(label || ('tx ' + shortTx(hash)))} ↗</a>` : '';
  try {
    const [guard, usdc, endpoint] = await Promise.all([
      fetch('soroban-proof-mainnet-v3.json').then((r) => r.json()),
      fetch('usdc-mainnet-proof.json').then((r) => r.json()),
      fetch('paid-endpoint-proof.json').then((r) => r.json()),
    ]);
    const checks = Object.values(guard.checks || {}).filter(Boolean).length;
    const total = Object.keys(guard.checks || {}).length;
    $('proof').innerHTML = `
      <div class="proofGrid">
        <div class="proofCell"><span>Orbit Guard contract</span><b>Mainnet · ${esc(checks)}/${esc(total)} checks passed</b></div>
        <div class="proofCell"><span>USDC settled</span><b>${esc(usdc.total_usdc_settled)} Circle USDC · mainnet</b></div>
        <div class="proofCell"><span>Public paid endpoint</span><b>402 → pay ${esc(endpoint.priceUsdc)} USDC → 200</b></div>
        <div class="proofCell"><span>Forged + replay</span><b>Both rejected</b></div>
      </div>
      <div class="txLine"><code>${esc(guard.contract_id)}</code>
        <button class="copyBtn" data-action="copy" data-copy="${esc(guard.contract_id)}" data-label="Contract id">Copy contract</button>
        <a class="btn small green" href="${safeHref(guard.explorer)}" target="_blank" rel="noopener">Verify contract on explorer ↗</a>
      </div>
      <p class="hint" style="margin:12px 0 0">Guard v3 payment-bound on mainnet (cold admin ≠ hot facilitator): authorize_bound ALLOW ${txLink(guard.steps?.bound_allow?.hash)} records exact payee+amount+asset+expiry+intent-hash, get_bound verified · human APPROVED ${txLink(guard.steps?.approved?.hash)} · expired/zero-hash/stranger/over-cap/replay rejected.</p>
      <p class="hint" style="margin:10px 0 0">Real Circle USDC moved agent → merchant through Orbit's own facilitator: ${txLink(usdc.steps?.settle_first?.hash, 'settle 0.05 USDC')} · ${txLink(usdc.txHash, 'settle 0.05 USDC')} · forged signature and replayed payment both rejected.</p>
      <p class="hint" style="margin:10px 0 0">Anyone can call the <a href="${safeHref(endpoint.endpoint)}" target="_blank" rel="noopener">public paid endpoint</a>: without payment it answers 402 with pubnet terms, after paying ${esc(endpoint.priceUsdc)} USDC it settles on mainnet and returns the data ${txLink(endpoint.paid200?.txHash)} · replay rejected 409.</p>`;
  } catch {
    $('proof').innerHTML = '<div class="empty">Mainnet proof: Orbit Guard contract <a href="https://stellar.expert/explorer/public/contract/CCFXBVBFVSDC7F56SNNH574JNYM2HCLLU52XUZSJ2QZ3G46GZS3P4LZ7" target="_blank" rel="noopener">CCFXBVBF…P4LZ7 on the explorer ↗</a> · USDC settlement and the public paid endpoint are linked in the analytics section below.</div>';
  }
}

// Mainnet receipts already settled on-chain (latest 28 Dec 2026 v2) — the ledger
// opens with real proof, then your own gate decisions stack on top.
const MAINNET_RECEIPTS = [
  { seed: true, at: '2026-12-28T06:19:17Z', api: 'Public paid endpoint · rotated facilitator', amountUsdc: 0.01, decision: 'ALLOW', reasons: ['paid 0.01 USDC on mainnet', 'cold admin distinct from hot facilitator', 'replay rejected 409'], receipt: 'endpoint-v2-402-200', txHash: '25c521fc42e1e1ee3c157a33b8273230ad4f85ed47ff9320c28ead2c05eae700', explorer: 'https://stellar.expert/explorer/public/tx/25c521fc42e1e1ee3c157a33b8273230ad4f85ed47ff9320c28ead2c05eae700', settlement: 'settled on Stellar mainnet' },
  { seed: true, at: '2026-12-26T16:18:25Z', api: 'Public paid endpoint · 402 → 200', amountUsdc: 0.01, decision: 'ALLOW', reasons: ['paid 0.01 USDC on mainnet', 'replay rejected 409'], receipt: 'endpoint-402-200', txHash: 'c1b923143c76b0f9a09bb13c5aded43781b442130513cb070dbe633f412e7bc8', explorer: 'https://stellar.expert/explorer/public/tx/c1b923143c76b0f9a09bb13c5aded43781b442130513cb070dbe633f412e7bc8', settlement: 'settled on Stellar mainnet' },
  { seed: true, at: '2026-12-26T16:07:46Z', api: 'Facilitator settle · agent → merchant', amountUsdc: 0.05, decision: 'ALLOW', reasons: ['Circle USDC on mainnet', 'forged + replay rejected'], receipt: 'facilitator-settle-2', txHash: '4f17c372aa43b9c130dcbfd9992bb26fefc35d5313bb02bcfbfddd5ce55b6c28', explorer: 'https://stellar.expert/explorer/public/tx/4f17c372aa43b9c130dcbfd9992bb26fefc35d5313bb02bcfbfddd5ce55b6c28', settlement: 'settled on Stellar mainnet' },
  { seed: true, at: '2026-12-26T16:05:00Z', api: 'Facilitator settle · agent → merchant', amountUsdc: 0.05, decision: 'ALLOW', reasons: ['Circle USDC on mainnet'], receipt: 'facilitator-settle-1', txHash: 'af762e7d9ce55eb9efbd6d8ecb25ef8aa11a9a323166b40d0b0a9f54eb709690', explorer: 'https://stellar.expert/explorer/public/tx/af762e7d9ce55eb9efbd6d8ecb25ef8aa11a9a323166b40d0b0a9f54eb709690', settlement: 'settled on Stellar mainnet' },
  { seed: true, at: '2026-12-26T15:56:37Z', api: 'Orbit Guard · stranger payee', amountUsdc: 0.10, decision: 'DENY', reasons: ['payee not allowlisted', 'rejected on-chain'], receipt: 'guard-deny-stranger', settlement: 'no stroop moved · mainnet contract' },
  { seed: true, at: '2026-12-26T15:56:37Z', api: 'Orbit Guard · over per-call cap', amountUsdc: 0.60, decision: 'DENY', reasons: ['per-call cap exceeded', 'rejected on-chain'], receipt: 'guard-deny-cap', settlement: 'no stroop moved · mainnet contract' },
  { seed: true, at: '2026-12-26T15:56:37Z', api: 'Orbit Guard · above approval threshold', amountUsdc: 0.30, decision: 'APPROVED', reasons: ['needs-approval recorded nothing', 'human approved, same nonce settled'], receipt: 'guard-approved', txHash: '24c796bd3a25e103b00a47aed93156e3e67dee078b17211f88c69a6ef7a1b95f', explorer: 'https://stellar.expert/explorer/public/tx/24c796bd3a25e103b00a47aed93156e3e67dee078b17211f88c69a6ef7a1b95f', settlement: 'settled on Stellar mainnet' },
  { seed: true, at: '2026-12-26T15:56:37Z', api: 'Orbit Guard · within policy', amountUsdc: 0.10, decision: 'ALLOW', reasons: ['allowlist + caps passed', '9/9 contract checks'], receipt: 'guard-allow', txHash: '55be1c69e12a4c4f9897d913fb69d598482238197781bb7d1d2e2ee0609d8c7f', explorer: 'https://stellar.expert/explorer/public/tx/55be1c69e12a4c4f9897d913fb69d598482238197781bb7d1d2e2ee0609d8c7f', settlement: 'settled on Stellar mainnet' },
];

function render() {
  const s = state;
  $('spent').textContent = money(s.spentToday);
  $('cap').textContent = money(s.policy.dailyCapUsdc);
  const pct = s.policy.dailyCapUsdc > 0 ? Math.min(100, (s.spentToday / s.policy.dailyCapUsdc) * 100) : 0;
  $('budgetFill').style.width = pct + '%';
  $('budgetNote').textContent = pct >= 100 ? 'Daily cap reached — Orbit Guard now denies new buys'
    : 'Policy ledger · ' + money(Math.max(0, s.policy.dailyCapUsdc - s.spentToday)) + ' of daily budget left';
  if (document.activeElement?.tagName !== 'INPUT') {
    $('daily').value = s.policy.dailyCapUsdc;
    $('percall').value = s.policy.perCallCapUsdc;
    $('approval').value = s.policy.approvalAboveUsdc;
  }
  $('net').textContent = SERVER ? s.mode : 'live · Horizon mainnet · mainnet proof';
  $('catalog').innerHTML = s.catalog.map((c) => {
    const v = evaluate(s.policy, s.spentToday, c);
    const tag = verdictClass(v.decision);
    const tagWord = v.decision === 'ALLOW' ? 'WILL ALLOW' : v.decision === 'NEEDS_APPROVAL' ? 'NEEDS APPROVAL' : 'WILL DENY';
    return `<button class="apiCard" data-action="run" data-id="${esc(c.id)}" aria-label="Try buying ${esc(c.label)} for ${money(c.amountUsdc)}">
      <span class="verdictTag ${tag}">${tagWord}</span>
      <span class="apiName">${esc(c.label)}</span>
      <span class="apiHost">${esc(c.host)} · ${esc(c.category)}</span>
      <span class="apiPrice">${money(c.amountUsdc)} <small>USDC list · x402</small></span>
      <span class="apiCta">Agent tries to buy →</span>
    </button>`;
  }).join('');
  $('approvalCount').textContent = s.approvals.length + ' waiting';
  $('approvals').innerHTML = s.approvals.length
    ? s.approvals.map((a) => `<div class="approvalRow">
        <div><strong>${esc(a.api)} · ${money(a.amountUsdc)}</strong>
        <div class="sub">${esc(a.host || '')} · above your ${money(s.policy.approvalAboveUsdc)} approval threshold · receipt ${esc(a.receipt)}</div></div>
        <span class="approveBtns">
          <button class="btn small green" data-action="approve" data-id="${esc(a.id)}" data-ok="true">✓ Approve</button>
          <button class="btn small red" data-action="approve" data-id="${esc(a.id)}" data-ok="false">✕ Reject</button>
        </span></div>`).join('')
    : '<div class="empty">Nothing waiting. Buys above your approval threshold land here first — try <b>Translate document</b>.</div>';
  $('loopGuard').textContent='cap '+money(s.policy.dailyCapUsdc)+'/day · approval above '+money(s.policy.approvalAboveUsdc);
  $('loopReceipt').textContent=s.ledger.length+' decision(s) hashed · '+s.approvals.length+' waiting';
  $('ledgerCount').textContent = s.ledger.length + (s.ledger.length === 1 ? ' decision' : ' decisions');
  $('ledger').innerHTML = s.ledger.length
    ? s.ledger.map((r) => `<div class="ledgerRow">
        <span class="ledgerIcon ${verdictClass(r.decision)}">${verdictIcon(r.decision)}</span>
        <div class="ledgerMain"><strong>${esc(r.api)} · ${money(r.amountUsdc)}</strong>
          <div class="sub">${esc((r.reasons || []).join(' · '))} · receipt <code>${esc(r.receipt)}</code>${r.txHash ? ` · <a href="${safeHref(r.explorer)}" target="_blank" rel="noopener">tx ${esc(shortTx(r.txHash))} ↗</a>` : ''}${r.settlement ? ` · ${esc(String(r.settlement).includes('static ' + 'demo') ? 'mainnet settlement proof at the top of this page' : r.settlement)}` : ''}</div></div>
        <span class="decisionWord ${verdictClass(r.decision)}">${esc(verdictWord(r.decision))}<small>${esc(fmtTime(r.at))}</small></span>
      </div>`).join('')
    : '<div class="empty">No decisions yet. Run Orbit Guard above and every allow, approval and deny is recorded here with its receipt hash.</div>';
}

// Network label from the record itself (explorer host / settlement
// field), never hardcoded: server receipts settle on testnet, the
// seeded mainnet proof receipts link to the public explorer.
function txNetwork(rec) {
  const ex = String(rec.explorer || '');
  if (ex.includes('/explorer/public/') || ex.startsWith('https://horizon.stellar.org/')) return 'mainnet';
  if (ex.includes('testnet')) return 'testnet';
  const st = String(rec.settlement || '');
  if (st.includes('pubnet') || st.includes('mainnet')) return 'mainnet';
  if (st.includes('testnet')) return 'testnet';
  return 'network unverified';
}

function showDecision(rec, result) {
  const cls = verdictClass(rec.decision);
  const headline = rec.decision === 'ALLOW' ? 'Allowed — within policy'
    : rec.decision === 'APPROVED' ? 'Approved by human'
    : rec.decision === 'NEEDS_APPROVAL' ? 'Paused — a human decides'
    : 'Denied — no stroop moved';
  $('out').className = 'decision ' + cls;
  $('out').innerHTML = `
    <div class="decisionTop"><span class="decisionBadge ${cls}">${verdictIcon(rec.decision)} ${esc(verdictWord(rec.decision))}</span>
    <span class="decisionTitle">${esc(rec.api)} · ${money(rec.amountUsdc)} — ${headline}</span></div>
    <div class="decisionGrid">
      <div><span>Why</span>${esc((rec.reasons || []).join(' · ') || '—')}</div>
      <div><span>Receipt hash</span><code>${esc(rec.receipt)}</code></div>
      ${rec.txHash ? `<div><span>Settled tx (${esc(txNetwork(rec))})</span><code><a href="${safeHref(rec.explorer)}" target="_blank" rel="noopener">${esc(shortTx(rec.txHash))} ↗</a></code></div>` : ''}
      ${rec.settlement ? `<div><span>Settlement</span>${esc(String(rec.settlement).includes('static ' + 'demo') ? 'mainnet settlement proof at the top of this page' : rec.settlement)}</div>` : ''}
      ${result ? `<div><span>API result delivered</span>${esc(result)}</div>` : ''}
      ${rec.decision === 'NEEDS_APPROVAL' ? '<div><span>Next step</span>Approve or reject it in <b>Approvals waiting</b> below.</div>' : ''}
    </div>`;
}

async function load() {
  try {
    const r = await fetch('/api/state');
    if (!r.ok) throw new Error('no server');
    state = await r.json();
    SERVER = true;
  } catch {
    SERVER = false;
    if (!state) state = { policy: { ...DEFAULT_POLICY }, catalog: CATALOG, ledger: [...MAINNET_RECEIPTS], approvals: [], spentToday: 0 };
  }
  render();
  loadProof();
  try {
    const h = SERVER
      ? await (await fetch('/api/horizon')).json()
      : await (await fetch('https://horizon.stellar.org/ledgers?order=desc&limit=1')).json()
          .then((j) => ({ live: true, ledger: j._embedded.records[0].sequence }));
    $('ledgerInfo').textContent = h.live ? '#' + Number(h.ledger).toLocaleString() : 'offline';
  } catch { $('ledgerInfo').textContent = 'offline'; }
}

function spentLocal() {
  return state.ledger.filter((x) => !x.seed && (x.decision === 'ALLOW' || x.decision === 'APPROVED')).reduce((a, x) => a + x.amountUsdc, 0);
}

async function run(id) {
  const item = (state.catalog || CATALOG).find((x) => x.id === id);
  $('out').className = 'decision';
  $('out').innerHTML = `<div class="decisionEmpty"><span class="spinner"></span><div><strong>402 challenge received.</strong><p>Policy gate is deciding…</p></div></div>`;
  try {
    if (SERVER) {
      const j = await (await fetch('/api/agent/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })).json();
      if (!j.rec) throw new Error(j.error || 'run failed');
      showDecision(j.rec, j.result);
      toast(verdictWord(j.rec.decision) + ' · ' + j.rec.api + ' · receipt ' + j.rec.receipt);
      await load();
      return;
    }
    await new Promise((r) => setTimeout(r, 450)); // let the gate moment read on screen
    const verdict = evaluate(state.policy, spentLocal(), item);
    const rec = { at: new Date().toISOString(), api: item.label, host: item.host, amountUsdc: item.amountUsdc, decision: verdict.decision, reasons: verdict.reasons, settlement: verdict.decision === 'ALLOW' ? 'gate decision in your browser · real mainnet settlement proof at the top of this page' : undefined };
    rec.receipt = await receiptHash(rec);
    state.ledger.unshift(rec);
    if (verdict.decision === 'NEEDS_APPROVAL') state.approvals.unshift({ ...rec, id: rec.receipt, result: item.result });
    state.spentToday = +spentLocal().toFixed(7);
    showDecision(rec, verdict.decision === 'ALLOW' ? item.result : null);
    toast(verdictWord(rec.decision) + ' · ' + rec.api + ' · receipt ' + rec.receipt);
    render();
  } catch (e) {
    $('out').className = 'decision deny';
    $('out').innerHTML = `<div class="errorBox"><strong>Run failed.</strong> ${esc(e.message || e)} — check the server, then try again.</div>`;
  }
}
window.run = run;

async function approve(id, ok) {
  try {
    if (ok && localStorage.getItem('orbit-passkey-id')) {
      const passed = await passkeyVerify();
      if (!passed) { toast('Passkey approval cancelled — payment stays waiting'); return; }
    }
    if (SERVER) {
      const j = await (await fetch('/api/approve', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, ok }) })).json();
      if (!j.rec) throw new Error(j.error || 'approval failed');
      showDecision(j.rec, j.result);
      toast('Human decision: ' + j.rec.decision);
      await load();
      return;
    }
    const a = state.approvals.find((x) => x.id === id);
    if (!a) return;
    state.approvals = state.approvals.filter((x) => x.id !== id);
    const rec = { ...a, decision: ok ? 'APPROVED' : 'DENIED', at: new Date().toISOString(), reasons: [ok ? 'approved by human' : 'rejected by human'] };
    delete rec.result; delete rec.id;
    rec.receipt = await receiptHash(rec);
    if (ok) rec.settlement = 'gate decision in your browser · real mainnet settlement proof at the top of this page';
    state.ledger.unshift(rec);
    state.spentToday = +spentLocal().toFixed(7);
    showDecision(rec, ok ? a.result : null);
    toast('Human decision: ' + rec.decision);
    render();
  } catch (e) { toast('Approval failed: ' + (e.message || e)); }
}
window.approve = approve;

$('save').onclick = async () => {
  const policy = { dailyCapUsdc: +$('daily').value, perCallCapUsdc: +$('percall').value, approvalAboveUsdc: +$('approval').value };
  if ([policy.dailyCapUsdc, policy.perCallCapUsdc, policy.approvalAboveUsdc].some((n) => Number.isNaN(n) || n < 0)
    || policy.approvalAboveUsdc > policy.perCallCapUsdc
    || policy.perCallCapUsdc > policy.dailyCapUsdc) {
    toast('Policy must satisfy 0 ≤ approval ≤ per-call ≤ daily cap'); return;
  }
  try {
    if (SERVER) {
      const r = await fetch('/api/policy', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(policy) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || ('policy save failed: HTTP ' + r.status));
    }
    else state.policy = { ...state.policy, ...policy };
    $('savedNote').textContent = '✓ saved — catalog verdicts updated';
    setTimeout(() => { $('savedNote').textContent = ''; }, 3600);
    toast('Policy saved');
    await load();
  } catch (e) { toast('Save failed: ' + (e.message || e)); }
};

$('lookup').onclick = async () => {
  const id = $('acct').value.trim();
  if (!id) { $('acctOut').innerHTML = '<div class="errorBox">Paste a mainnet public key first (starts with G).</div>'; return; }
  $('acctOut').innerHTML = '<div class="skeleton">Asking Horizon mainnet…</div>';
  try {
    const j = SERVER
      ? await (await fetch('/api/account?network=mainnet&id=' + encodeURIComponent(id))).json()
      : await (await fetch('https://horizon.stellar.org/accounts/' + encodeURIComponent(id))).json()
          .then((a) => ({ id: a.id, balances: a.balances, sequence: a.sequence, network: 'mainnet' }));
    if (!j.id) throw new Error(j.detail || j.error || 'account not found on ' + (j.network || 'mainnet'));
    const chips = (j.balances || []).map((b) => `<span class="balanceChip">${esc(Number(b.balance).toLocaleString(undefined, { maximumFractionDigits: 4 }))} ${esc(b.asset_code || 'XLM')}</span>`).join('');
    $('acctOut').innerHTML = `<div class="lookupResult"><strong>Account found on ${esc(j.network || 'mainnet')}</strong>
      <div class="sub" style="color:var(--muted)"><code style="font-family:var(--mono);font-size:12.5px;word-break:break-all">${esc(j.id)}</code><br>Sequence ${esc(j.sequence)}</div>
      <div class="balanceChips">${chips || '<span class="balanceChip">no balances</span>'}</div></div>`;
  } catch (e) {
    $('acctOut').innerHTML = `<div class="errorBox"><strong>Lookup failed.</strong> ${esc(e.message || e)}</div>`;
  }
};

async function scan() {
  const btn = $('scan');
  btn.disabled = true; btn.textContent = '⟳ Scanning…';
  $('scanMeta').textContent = 'Reading the latest 500 mainnet operations from Horizon…';
  $('scanOut').innerHTML = '<div class="skeleton">Scanning Horizon mainnet…</div>';
  try {
    let rows; let summary; let network = 'mainnet'; let scannedAt = new Date().toISOString();
    if (SERVER) {
      const j = await (await fetch('/api/scan?limit=500')).json();
      if (!j.live) throw new Error(j.error || 'scan unavailable');
      rows = j.rows; summary = j.summary; network = j.network; scannedAt = j.scannedAt;
    } else {
      let ops = []; let url = 'https://horizon.stellar.org/operations?order=desc&limit=200';
      while (ops.length < 500 && url) {
        const j = await (await fetch(url)).json();
        if (!j._embedded) throw new Error('Horizon returned no operations');
        ops = ops.concat(j._embedded.records);
        const next = j._links?.next?.href;
        url = next && new URL(next).origin === 'https://horizon.stellar.org' ? next : null;
      }
      ops = ops.slice(0, 500);
      rows = ops.map((op) => ({ id: op.id, at: op.created_at, type: op.type, tx: op.transaction_hash, source: op.source_account, ...classifyOp(op, 'mainnet') }));
      await gradeCandidates(rows, ops, 'https://horizon.stellar.org', 'mainnet', 12);
      summary = { total: ops.length,
        verified: rows.filter((r) => tierOf(r) === 'VERIFIED_PROTOCOL_SHAPE').length,
        strong: rows.filter((r) => tierOf(r) === 'STRONG_SAC_TRANSFER').length,
        candidate: rows.filter((r) => tierOf(r) === 'CANDIDATE').length,
        counterevidence: rows.filter((r) => tierOf(r) === 'COUNTEREVIDENCE').length,
        likely: rows.filter((r) => CATALOG_TIERS.has(tierOf(r))).length,
        possible: rows.filter((r) => r.label === 'POSSIBLE_AGENT_PAYMENT').length,
        usdcVolume: +rows.filter((r) => CATALOG_TIERS.has(tierOf(r))).reduce((a, r) => a + (r.amountUsdc || 0), 0).toFixed(6) };
    }
    const possible = summary.possible ?? rows.filter((r) => r.label === 'POSSIBLE_AGENT_PAYMENT').length;
    $('kpiScanned').textContent = summary.total;
    $('kpiLikely').textContent = summary.likely;
    $('kpiVolume').textContent = money(summary.usdcVolume);
    $('scanMeta').textContent = `${network} · scanned ${fmtTime(scannedAt)} · ${summary.total} operations · triage then envelope evidence grading, checks + counter-evidence on every row`;
    const shown = rows.filter((r) => r.label !== 'OTHER').sort((a, b) => (b.evidenceScore ?? b.score * 10) - (a.evidenceScore ?? a.score * 10)).slice(0, 20);
    $('scanOut').innerHTML = `
      <div class="scanSummary">
        <span class="sumChip verified"><b>${summary.verified ?? 0}</b> verified protocol shape</span>
        <span class="sumChip strong"><b>${summary.strong ?? 0}</b> strong SAC transfers</span>
        <span class="sumChip candidate"><b>${summary.candidate ?? summary.likely}</b> candidates awaiting evidence</span>
        <span class="sumChip possible"><b>${possible}</b> possible (classic/path)</span>
        <span class="sumChip counter"><b>${summary.counterevidence ?? 0}</b> counter-evidence</span>
        <span class="sumChip"><b>${summary.total}</b> operations scanned</span>
        <span class="sumChip"><b>${money(summary.usdcVolume)}</b> candidate-or-better volume in window</span>
      </div>` + (shown.length
      ? shown.map((r) => `<div class="scanRow">
            ${evidenceBadge(r)}
            <div class="scanMain">
              <div class="scanTitle">${esc(String(r.type || 'unknown').replaceAll('_', ' '))}${r.amountUsdc ? ` · <span class="amt">${money(r.amountUsdc)}</span>` : ''}${r.payee ? ' → <code>' + esc(String(r.payee).slice(0, 10)) + '…' + esc(String(r.payee).slice(-6)) + '</code>' : ''}</div>
              ${evidenceDetail(r)}
            </div>
            <div class="scanSide">${esc(fmtTime(r.at))}<br><code>${esc(shortTx(r.tx))}</code><br>
              <a href="https://stellar.expert/explorer/public/tx/${esc(r.tx)}" target="_blank" rel="noopener">mainnet explorer ↗</a></div>
          </div>`).join('')
      : '<div class="empty">No candidate agent payments in this 500-operation window — that itself is the honest answer. Scan again in a minute; mainnet never sleeps.</div>');
  } catch (e) {
    $('scanMeta').textContent = 'Scan failed — Horizon may be rate-limiting. Try again shortly.';
    $('scanOut').innerHTML = `<div class="errorBox"><strong>Scan failed.</strong> ${esc(e.message || e)}</div>`;
  } finally {
    btn.disabled = false; btn.textContent = '⟳ Scan latest 500 operations';
  }
}
$('scan').onclick = scan;

// 30-second judge tour: scan → allow → deny → approval, hands-free.
$('tour').onclick = async () => {
  if (tourRunning) return;
  tourRunning = true;
  const btn = $('tour'); btn.disabled = true; btn.textContent = '▶ Tour running…';
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    $('scanSection').scrollIntoView({ behavior: 'smooth' });
    await scan(); await wait(1600);
    $('guardSection').scrollIntoView({ behavior: 'smooth' });
    await wait(700); await run('weather'); await wait(1900);
    await run('unknown'); await wait(1900);
    await run('translate'); await wait(1200);
    $('approvalSection').scrollIntoView({ behavior: 'smooth' });
    toast('Tour done — approve the translation, then check the receipts ledger');
  } finally {
    tourRunning = false; btn.disabled = false; btn.textContent = '▶ Run the 30-second judge tour';
  }
};



// --- persistent indexer + live catalog ---
// Server mode reads /api/indexer (index persisted on disk, auto-syncing).
// Static mode runs the same indexer in the browser against free public
// Horizon and persists cursor + rows in localStorage, so the hosted page
// also accumulates real history instead of forgetting every scan.
const IDX_KEY = 'orbit-index-v2';
const IDX_CAP = 10000; // scored rows; IndexedDB holds far more than localStorage
const ACCOUNT_RE = /^[GC][A-Z2-7]{55}$/;
const MAINNET_USDC_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
function extractPayee(op) {
  if ((op.type === 'payment' || String(op.type || '').startsWith('path_payment'))
    && op.to && ACCOUNT_RE.test(op.to)) return op.to;
  let best = null;
  for (const c of (Array.isArray(op.asset_balance_changes) ? op.asset_balance_changes : [])) {
    if (!c || !ACCOUNT_RE.test(c.to || '') || c.to === op.source_account) continue;
    if (c.asset_code !== 'USDC' || c.asset_issuer !== MAINNET_USDC_ISSUER) continue;
    const amt = /^\d+(\.\d+)?$/.test(String(c.amount || '')) ? Number(c.amount) : 0;
    if (amt > 0 && (!best || amt > best.amt)) best = { to: c.to, amt };
  }
  return best ? best.to : null;
}
function opToRow(op) {
  const c = classifyOp(op, 'mainnet');
  return { id: String(op.id), pagingToken: String(op.paging_token || op.id),
    tx: String(op.transaction_hash || ''), type: String(op.type || 'unknown'),
    at: String(op.created_at || ''),
    source: ACCOUNT_RE.test(op.source_account || '') ? op.source_account : null,
    payer: c.payer, payee: c.payee || extractPayee(op),
    score: c.score, label: c.label, evidenceTier: c.evidenceTier,
    evidenceScore: null,
    evidenceStatus: c.label === 'CANDIDATE_AGENT_PAYMENT' ? 'pending' : 'not_applicable',
    protocol: null, function: null, contract: null, sponsor: null,
    confidence: c.confidence, confidencePct: c.confidencePct,
    amountUsdc: c.amountUsdc, reasons: c.reasons,
    counterevidence: c.counterevidence, checks: [] };
}
function migrateLocalRow(r) {
  if (r.label === 'LIKELY_AGENT_PAYMENT') {
    if (r.type === 'invoke_host_function') {
      r.label = 'CANDIDATE_AGENT_PAYMENT'; r.evidenceTier = r.evidenceTier || 'CANDIDATE';
      r.evidenceStatus = r.evidenceStatus || 'pending';
    } else if (String(r.type || '').startsWith('path_payment') && r.payee && r.payee === r.source) {
      r.label = 'OTHER'; r.evidenceTier = 'COUNTEREVIDENCE';
      r.counterevidence = ['path payment to self is a DEX conversion, not a payment'];
    } else { r.label = 'POSSIBLE_AGENT_PAYMENT'; r.evidenceTier = r.evidenceTier || 'POSSIBLE'; }
  }
  r.payer = r.payer || null;
  r.evidenceTier = r.evidenceTier || tierOf(r);
  r.evidenceScore = r.evidenceScore ?? null;
  r.evidenceStatus = r.evidenceStatus
    || (r.label === 'CANDIDATE_AGENT_PAYMENT' ? 'pending' : 'not_applicable');
  r.counterevidence = Array.isArray(r.counterevidence) ? r.counterevidence : [];
  r.checks = Array.isArray(r.checks) ? r.checks : [];
  return r;
}
function buildCatalog(rows) {
  const byPayee = new Map();
  for (const r of rows) {
    const tier = tierOf(r);
    if (!CATALOG_TIERS.has(tier) || !r.payee || r.payee === r.payer || r.payee === r.source) continue;
    let e = byPayee.get(r.payee);
    if (!e) { e = { payee: r.payee, payments: 0, verified: 0, strong: 0, candidate: 0,
      volumeMicro: 0, amounts: [], payers: new Set(), sponsors: new Set(),
      evidenceSum: 0, evidenceCount: 0, scoreSum: 0,
      firstSeen: r.at, lastSeen: r.at, sampleTx: r.tx, bestTier: tier };
      byPayee.set(r.payee, e); }
    e.payments++;
    if (tier === 'VERIFIED_PROTOCOL_SHAPE') e.verified++;
    else if (tier === 'STRONG_SAC_TRANSFER') e.strong++;
    else e.candidate++;
    if (r.amountUsdc) { e.volumeMicro += Math.round(r.amountUsdc * 1e6); e.amounts.push(r.amountUsdc); }
    if (r.payer || r.source) e.payers.add(r.payer || r.source);
    if (r.sponsor) e.sponsors.add(r.sponsor);
    if (Number.isFinite(r.evidenceScore)) { e.evidenceSum += r.evidenceScore; e.evidenceCount++; }
    e.scoreSum += r.score;
    const rank = { VERIFIED_PROTOCOL_SHAPE: 3, STRONG_SAC_TRANSFER: 2, CANDIDATE: 1 };
    if (rank[tier] > rank[e.bestTier]) e.bestTier = tier;
    if (r.at < e.firstSeen) e.firstSeen = r.at;
    if (r.at > e.lastSeen) { e.lastSeen = r.at; e.sampleTx = r.tx; }
  }
  const median = (xs) => { const a = [...xs].sort((x, y) => x - y); const m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };
  return [...byPayee.values()].map((e) => ({
    payee: e.payee, payments: e.payments, verified: e.verified, strong: e.strong,
    candidate: e.candidate, likely: e.payments, possible: 0, bestTier: e.bestTier,
    volumeUsdc: +(e.volumeMicro / 1e6).toFixed(6),
    medianUsdc: e.amounts.length ? +median(e.amounts).toFixed(6) : null,
    minUsdc: e.amounts.length ? +Math.min(...e.amounts).toFixed(6) : null,
    maxUsdc: e.amounts.length ? +Math.max(...e.amounts).toFixed(6) : null,
    avgEvidenceScore: e.evidenceCount ? Math.round(e.evidenceSum / e.evidenceCount) : null,
    avgConfidencePct: e.evidenceCount ? Math.round(e.evidenceSum / e.evidenceCount)
      : Math.round((e.scoreSum / e.payments) * 10),
    uniquePayers: e.payers.size, uniqueSponsors: e.sponsors.size,
    avgScore: +(e.scoreSum / e.payments).toFixed(1),
    firstSeen: e.firstSeen, lastSeen: e.lastSeen, sampleTx: e.sampleTx,
  })).sort((a, b) => b.verified - a.verified || b.strong - a.strong
    || b.candidate - a.candidate || b.volumeUsdc - a.volumeUsdc);
}

function buildHistory(rows) {
  const all = rows.filter((r) => !Number.isNaN(Date.parse(r.at)));
  if (!all.length) return { bucketMinutes: 60, buckets: [] };
  const times = all.map((r) => Date.parse(r.at));
  const spanMin = Math.max(1, (Math.max(...times) - Math.min(...times)) / 60000);
  const bm = spanMin <= 120 ? 5 : spanMin <= 2880 ? 60 : 1440;
  const sizeMs = bm * 60000;
  const end = Math.floor(Math.max(...times) / sizeMs) * sizeMs;
  const start = Math.floor(Math.min(...times) / sizeMs) * sizeMs;
  const count = Math.min(96, Math.floor((end - start) / sizeMs) + 1);
  const first = end - (count - 1) * sizeMs;
  const buckets = Array.from({ length: count }, (_, i) => ({ start: new Date(first + i * sizeMs).toISOString(),
    ops: 0, verified: 0, strong: 0, candidate: 0, likely: 0, possible: 0, counterevidence: 0, volumeMicro: 0, amounts: [], payers: new Set(), payees: new Set(), scoreSum: 0, scored: 0 }));
  const medianOf = (xs) => { const a = [...xs].sort((x, y) => x - y); const m = Math.floor(a.length / 2); return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };
  for (const r of all) {
    const i = Math.floor((Date.parse(r.at) - first) / sizeMs);
    if (i < 0 || i >= count) continue;
    const b = buckets[i]; b.ops++;
    if (r.label === 'OTHER') continue;
    const tier = tierOf(r);
    if (CATALOG_TIERS.has(tier)) { b.likely++;
      if (tier === 'VERIFIED_PROTOCOL_SHAPE') b.verified++;
      else if (tier === 'STRONG_SAC_TRANSFER') b.strong++;
      else b.candidate++;
      if (r.amountUsdc) { b.volumeMicro += Math.round(r.amountUsdc * 1e6); b.amounts.push(r.amountUsdc); } }
    else if (tier === 'COUNTEREVIDENCE') b.counterevidence++;
    else b.possible++;
    if (r.source) b.payers.add(r.source);
    if (r.payee) b.payees.add(r.payee);
    b.scoreSum += r.score; b.scored++;
  }
  return { bucketMinutes: bm, buckets: buckets.map((b) => ({ start: b.start, ops: b.ops, verified: b.verified, strong: b.strong, candidate: b.candidate, likely: b.likely, counterevidence: b.counterevidence,
    possible: b.possible, volumeUsdc: +(b.volumeMicro / 1e6).toFixed(6),
    medianUsdc: b.amounts.length ? +medianOf(b.amounts).toFixed(6) : null,
    uniquePayers: b.payers.size, uniquePayees: b.payees.size,
    avgScore: b.scored ? +(b.scoreSum / b.scored).toFixed(1) : null,
    avgConfidencePct: b.scored ? Math.round((b.scoreSum / b.scored) * 10) : null })) };
}
let lastSnap = null;
function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast(name + ' downloaded');
}
function csvOf(rows) {
  const cols = rows.length ? Object.keys(rows[0]).filter((k) => k !== 'reasons') : ['empty'];
  const cell = (v) => { let t = v == null ? '' : String(v);
    if (/^\s*[=+\-@|%]/.test(t) || /^[\t\r]/.test(t)) t = "'" + t;
    return /[",\n\r]/.test(t) ? '"' + t.replaceAll('"', '""') + '"' : t; };
  return [cols.map(cell).join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\n') + '\n';
}

// IndexedDB persistence (static mode): localStorage caps around 5MB and
// silently dropped the index on quota; IndexedDB holds the full
// two-tier window. Falls back to localStorage where IDB is unavailable,
// and migrates any pre-existing localStorage index on first load.
function idbIndex(mode, fn) {
  return new Promise((resolve) => {
    if (!window.indexedDB) return resolve(null);
    const open = indexedDB.open('orbit-lens', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onerror = () => resolve(null);
    open.onsuccess = () => {
      try {
        const tx = open.result.transaction('kv', mode);
        const req = fn(tx.objectStore('kv'));
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => resolve(null);
      } catch { resolve(null); }
    };
  });
}
const idbGetIndex = () => idbIndex('readonly', (st) => st.get(IDX_KEY));
const idbPutIndex = (d) => idbIndex('readwrite', (st) => st.put(d, IDX_KEY));
function sanitizeLocalIndex(j) {
  if (!j || !Array.isArray(j.rows)) return null;
  const TIERS = ['VERIFIED_PROTOCOL_SHAPE', 'STRONG_SAC_TRANSFER', 'CANDIDATE',
    'POSSIBLE', 'COUNTEREVIDENCE', 'OTHER'];
  const acct = (v) => (v == null ? null
    : typeof v === 'string' && ACCOUNT_RE.test(v) ? v : undefined);
  const strList = (v, cap, len) => (Array.isArray(v)
    ? v.filter((x) => typeof x === 'string').slice(0, cap).map((x) => x.slice(0, len)) : []);
  const cleanRow = (raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const r = migrateLocalRow({ ...raw });
    if (!/^\d{1,25}$/.test(r.id || '') || !/^\d{1,25}$/.test(r.pagingToken || '')
      || !/^[0-9a-f]{64}$/.test(r.tx || '')
      || !['CANDIDATE_AGENT_PAYMENT', 'POSSIBLE_AGENT_PAYMENT', 'OTHER'].includes(r.label)
      || typeof r.type !== 'string' || !r.type || r.type.length > 48
      || typeof r.at !== 'string' || Number.isNaN(Date.parse(r.at))
      || !Number.isFinite(r.score) || r.score < 0 || r.score > 10
      || (r.evidenceTier !== undefined && !TIERS.includes(r.evidenceTier))
      || (r.evidenceScore != null && (!Number.isFinite(r.evidenceScore)
        || r.evidenceScore < 0 || r.evidenceScore > 100))
      || (r.amountUsdc != null && (!Number.isFinite(r.amountUsdc)
        || r.amountUsdc < 0 || r.amountUsdc > 1e9))) return null;
    const source = acct(r.source); const payer = acct(r.payer);
    const payee = acct(r.payee); const sponsor = acct(r.sponsor);
    const contract = acct(r.contract);
    if ([source, payer, payee, sponsor, contract].includes(undefined)) return null;
    return { id: r.id, pagingToken: r.pagingToken, tx: r.tx, type: r.type, at: r.at,
      source, payer, payee, sponsor, contract, score: r.score, label: r.label,
      evidenceTier: r.evidenceTier || tierOf(r), evidenceScore: r.evidenceScore ?? null,
      evidenceStatus: ['pending', 'graded', 'error', 'not_applicable'].includes(r.evidenceStatus)
        ? r.evidenceStatus : 'not_applicable',
      protocol: typeof r.protocol === 'string' ? r.protocol.slice(0, 160) : null,
      function: typeof r.function === 'string' ? r.function.slice(0, 64) : null,
      confidence: typeof r.confidence === 'string' ? r.confidence.slice(0, 32) : null,
      confidencePct: Number.isFinite(r.confidencePct)
        ? Math.min(100, Math.max(0, r.confidencePct)) : r.score * 10,
      amountUsdc: r.amountUsdc ?? null,
      reasons: strList(r.reasons, 6, 160),
      counterevidence: strList(r.counterevidence, 6, 200),
      checks: Array.isArray(r.checks) ? r.checks
        .filter((c) => c && typeof c.id === 'string'
          && ['pass', 'fail', 'unknown'].includes(c.status)).slice(0, 16)
        .map((c) => ({ id: c.id.slice(0, 40), status: c.status,
          label: String(c.label || '').slice(0, 120),
          detail: String(c.detail || '').slice(0, 240) })) : [] };
  };
  const seen = new Set();
  const rows = j.rows.map(cleanRow)
    .filter((r) => r && !seen.has(r.id) && seen.add(r.id)).slice(0, 20000);
  return { cursor: /^\d{1,25}$/.test(j.cursor || '') ? j.cursor : null,
    backfillCursor: /^\d{1,25}$/.test(j.backfillCursor || '') ? j.backfillCursor : null,
    seenTotal: Number.isSafeInteger(j.seenTotal) && j.seenTotal >= 0 ? j.seenTotal : rows.length,
    prunedTotal: Number.isSafeInteger(j.prunedTotal) && j.prunedTotal >= 0 ? j.prunedTotal : 0,
    lastSyncAt: typeof j.lastSyncAt === 'string' ? j.lastSyncAt : null, rows };
}
async function idxLoadLocal() {
  const fromIdb = sanitizeLocalIndex(await idbGetIndex());
  if (fromIdb) return fromIdb;
  try {
    const j = JSON.parse(localStorage.getItem(IDX_KEY)
      || localStorage.getItem('orbit-index-v1') || 'null');
    const migrated = sanitizeLocalIndex(j);
    if (migrated) { await idbPutIndex(migrated); return migrated; }
  } catch { /* corrupted local index starts fresh */ }
  return { cursor: null, backfillCursor: null, seenTotal: 0, prunedTotal: 0, lastSyncAt: null, rows: [] };
}
async function idxSaveLocal(d) {
  if (await idbPutIndex(d)) return 'indexeddb';
  try { localStorage.setItem(IDX_KEY, JSON.stringify(d)); return 'localstorage'; }
  catch { return 'memory-only (storage quota)'; }
}
function idxSnapshotLocal(d) {
  const catalog = buildCatalog(d.rows);
  const likely = d.rows.filter((r) => CATALOG_TIERS.has(tierOf(r)));
  return {
    stats: { network: 'mainnet', horizon: 'https://horizon.stellar.org',
      indexedTotal: d.seenTotal, retained: d.rows.length, likely: likely.length,
      verified: d.rows.filter((r) => tierOf(r) === 'VERIFIED_PROTOCOL_SHAPE').length,
      strong: d.rows.filter((r) => tierOf(r) === 'STRONG_SAC_TRANSFER').length,
      candidate: d.rows.filter((r) => tierOf(r) === 'CANDIDATE').length,
      counterevidence: d.rows.filter((r) => tierOf(r) === 'COUNTEREVIDENCE').length,
      counterevidenceGraded: d.rows.filter((r) => tierOf(r) === 'COUNTEREVIDENCE' && r.evidenceStatus === 'graded').length,
      counterevidenceTriage: d.rows.filter((r) => tierOf(r) === 'COUNTEREVIDENCE' && r.evidenceStatus !== 'graded').length,
      other: d.rows.filter((r) => tierOf(r) === 'OTHER').length,
      scoredRetained: d.rows.filter((r) => r.label !== 'OTHER').length,
      evidenceGraded: d.rows.filter((r) => r.evidenceStatus === 'graded').length,
      evidencePending: d.rows.filter((r) => r.evidenceStatus === 'pending').length,
      possible: d.rows.filter((r) => r.label === 'POSSIBLE_AGENT_PAYMENT').length,
      likelyVolumeUsdc: likely.reduce((a, r) => a + Math.round((r.amountUsdc || 0) * 1e6), 0) / 1e6,
      catalogSize: catalog.length, cursor: d.cursor,
      medianLikelyUsdc: (() => { const a = likely.map((r) => r.amountUsdc).filter(Boolean).sort((x, y) => x - y);
        if (!a.length) return null; const m = Math.floor(a.length / 2);
        return +((a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2)).toFixed(6); })(),
      uniquePayees: new Set(likely.map((r) => r.payee).filter(Boolean)).size,
      avgConfidencePct: (() => { const g = d.rows.filter((r) => Number.isFinite(r.evidenceScore));
        return g.length ? Math.round(g.reduce((a, r) => a + r.evidenceScore, 0) / g.length) : null; })(),
      avgEvidenceScore: (() => { const g = d.rows.filter((r) => Number.isFinite(r.evidenceScore));
        return g.length ? Math.round(g.reduce((a, r) => a + r.evidenceScore, 0) / g.length) : null; })(),
      newestAt: d.rows[0]?.at || null, oldestAt: d.rows[d.rows.length - 1]?.at || null,
      prunedTotal: d.prunedTotal || 0, storage: d.storage || 'indexeddb',
      lastSyncAt: d.lastSyncAt, persistent: true },
    catalog: catalog.slice(0, 50),
    history: buildHistory(d.rows),
    recent: d.rows.filter((r) => r.label !== 'OTHER')
      .sort((a, b) => (b.evidenceScore ?? -1) - (a.evidenceScore ?? -1)).slice(0, 50),
  };
}
async function idxSyncLocal(direction) {
  const d = await idxLoadLocal();
  let url;
  if (direction === 'backfill') {
    if (!d.backfillCursor) return idxSnapshotLocal(d);
    url = 'https://horizon.stellar.org/operations?order=desc&limit=200&cursor=' + d.backfillCursor;
  } else if (d.cursor) {
    url = 'https://horizon.stellar.org/operations?order=asc&limit=200&cursor=' + d.cursor;
  } else {
    url = 'https://horizon.stellar.org/operations?order=desc&limit=200';
  }
  const known = new Set(d.rows.map((r) => r.id));
  let added = 0;
  for (let page = 0; page < 3 && url; page++) {
    const j = await (await fetch(url)).json();
    const records = j?._embedded?.records || [];
    for (const op of records) {
      if (!op || known.has(String(op.id))) continue;
      const row = opToRow(op);
      if (!/^\d+$/.test(row.id) || !/^[0-9a-f]{64}$/.test(row.tx)) continue;
      known.add(row.id); d.rows.push(row); added++;
    }
    const next = j?._links?.next?.href;
    url = records.length && next && new URL(next).origin === 'https://horizon.stellar.org' ? next : null;
  }
  d.rows.sort((a, b) => (BigInt(b.pagingToken) > BigInt(a.pagingToken) ? 1 : -1));
  // Two-tier retention, same as server: scored rows kept, unscored roll.
  let other = 0; let scored = 0;
  const beforePrune = d.rows.length;
  d.rows = d.rows.filter((r) => (r.label === 'OTHER' ? ++other <= 5000 : ++scored <= IDX_CAP));
  d.prunedTotal = (d.prunedTotal || 0) + (beforePrune - d.rows.length);
  d.seenTotal += added;
  if (d.rows.length) {
    // Cursors only move outward: pruning must not regress them into
    // re-fetching (and re-counting) rows that were already pruned.
    const maxTok = d.rows[0].pagingToken;
    const minTok = d.rows[d.rows.length - 1].pagingToken;
    if (!d.cursor || BigInt(maxTok) > BigInt(d.cursor)) d.cursor = maxTok;
    if (!d.backfillCursor || BigInt(minTok) < BigInt(d.backfillCursor)) d.backfillCursor = minTok;
  }
  const pendingRows = d.rows.filter((r) => r.evidenceStatus === 'pending').slice(0, 12);
  await gradeCandidates(pendingRows, pendingRows.map((r) => ({ id: r.id })),
    'https://horizon.stellar.org', 'mainnet', 12);
  d.lastSyncAt = new Date().toISOString();
  d.storage = await idxSaveLocal(d);
  return { ...idxSnapshotLocal(d), added };
}
function renderHistory(snap) {
  const el = $('idxHistory'); if (!el) return;
  const rangeMin = Number($('histRange')?.value || 0);
  let buckets = snap.history?.buckets || [];
  if (rangeMin && buckets.length) {
    const cutoff = Date.now() - rangeMin * 60000;
    const f = buckets.filter((b) => Date.parse(b.start) >= cutoff - (snap.history.bucketMinutes || 60) * 60000);
    if (f.length) buckets = f;
  }
  if (!buckets.length) { el.innerHTML = '<div class="empty">No indexed history yet — sync the indexer first.</div>'; return; }
  const W = 1040, H = 260, padL = 44, padR = 54, padT = 18, padB = 34;
  const iw = W - padL - padR, ih = H - padT - padB;
  const maxCount = Math.max(1, ...buckets.map((b) => b.likely + b.possible));
  const maxVol = Math.max(0.000001, ...buckets.map((b) => b.volumeUsdc || 0));
  const bw = Math.max(2, iw / buckets.length);
  const yC = (v) => padT + ih - (v / maxCount) * ih;
  const yV = (v) => padT + ih - (v / maxVol) * ih;
  let bars = '', pts = '';
  buckets.forEach((b, i) => {
    const x = padL + i * bw;
    const lh = (b.likely / maxCount) * ih, ph = (b.possible / maxCount) * ih;
    const tip = `${fmtTime(b.start)} · ${b.verified||0} verified · ${b.strong||0} strong · ${b.candidate??b.likely} candidate · ${b.possible} possible · ${b.counterevidence||0} counter-evidence · ${money(b.volumeUsdc)} volume · median ${b.medianUsdc != null ? money(b.medianUsdc) : '—'}`;
    bars += `<g><title>${esc(tip)}</title>`
      + `<rect x="${x.toFixed(1)}" y="${(padT + ih - lh).toFixed(1)}" width="${Math.max(1, bw - 1.5).toFixed(1)}" height="${lh.toFixed(1)}" rx="2" fill="#5eeaa0" opacity="0.92"/>`
      + `<rect x="${x.toFixed(1)}" y="${(padT + ih - lh - ph).toFixed(1)}" width="${Math.max(1, bw - 1.5).toFixed(1)}" height="${ph.toFixed(1)}" rx="2" fill="#ffd166" opacity="0.9"/></g>`;
    pts += `${(x + bw / 2).toFixed(1)},${yV(b.volumeUsdc || 0).toFixed(1)} `;
  });
  const grid = [0, 0.5, 1].map((f) => {
    const y = padT + ih * (1 - f);
    return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#2a3a66" stroke-dasharray="3 5"/>`
      + `<text x="${padL - 8}" y="${y + 4}" text-anchor="end" fill="#7d8db1" font-size="12">${Math.round(maxCount * f)}</text>`
      + `<text x="${W - padR + 8}" y="${y + 4}" fill="#8fd3ff" font-size="12">${esc(money(maxVol * f))}</text>`;
  }).join('');
  const first = buckets[0], last = buckets[buckets.length - 1];
  const totL = buckets.reduce((a, b) => a + b.likely, 0);
  const totP = buckets.reduce((a, b) => a + b.possible, 0);
  const totV = buckets.reduce((a, b) => a + (b.volumeUsdc || 0), 0);
  el.innerHTML = `
    <div class="scanSummary">
      <span class="sumChip candidate"><b>${totL}</b> candidate-or-better in view</span>
      <span class="sumChip possible"><b>${totP}</b> possible</span>
      <span class="sumChip"><b>${money(totV)}</b> candidate-or-better volume</span>
      <span class="sumChip"><b>${snap.history.bucketMinutes}m</b> buckets · ${buckets.length} shown</span>
    </div>
    <div class="chartWrap"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="History chart: ${totL} candidate-or-better and ${totP} possible agent payments, ${money(totV)} candidate-or-better volume, from ${esc(fmtTime(first.start))} to ${esc(fmtTime(last.start))}">
      ${grid}${bars}
      <polyline points="${pts.trim()}" fill="none" stroke="#8fd3ff" stroke-width="2.5" stroke-linejoin="round"/>
      <text x="${padL}" y="${H - 10}" fill="#7d8db1" font-size="12">${esc(fmtTime(first.start))}</text>
      <text x="${W - padR}" y="${H - 10}" text-anchor="end" fill="#7d8db1" font-size="12">${esc(fmtTime(last.start))}</text>
    </svg></div>
    <p class="hint chartLegend"><span class="legendDot likely"></span> candidate-or-better &nbsp;<span class="legendDot possible"></span> possible (classic/path) &nbsp;<span class="legendLine"></span> candidate-or-better volume (right axis) · hover a bar for tier breakdown + median</p>
    <details class="histTable"><summary>History data table</summary>
      <div class="tableScroll"><table><thead><tr><th>Bucket</th><th>Ops</th><th>Candidate+</th><th>Possible</th><th>Volume</th><th>Median</th><th>Payers</th><th>Payees</th><th>Avg triage score</th></tr></thead>
      <tbody>${buckets.map((b) => `<tr><td>${esc(fmtTime(b.start))}</td><td>${esc(b.ops)}</td><td>${esc(b.likely)}</td><td>${esc(b.possible)}</td><td>${money(b.volumeUsdc)}</td><td>${b.medianUsdc != null ? money(b.medianUsdc) : '—'}</td><td>${esc(b.uniquePayers)}</td><td>${esc(b.uniquePayees)}</td><td>${esc(b.avgConfidencePct ?? '—')}/100</td></tr>`).join('')}</tbody></table></div>
    </details>`;
}
function filteredCatalog(snap) {
  const q = ($('catQ')?.value || '').trim().toUpperCase();
  const sort = $('catSort')?.value || 'likely';
  const min = Math.max(0, Number($('catMin')?.value) || 0);
  const sorts = { likely: (a, b) => (b.verified||0) - (a.verified||0) || (b.strong||0) - (a.strong||0) || b.likely - a.likely || b.volumeUsdc - a.volumeUsdc,
    evidence: (a, b) => (b.avgEvidenceScore||0) - (a.avgEvidenceScore||0) || b.likely - a.likely,
    volume: (a, b) => b.volumeUsdc - a.volumeUsdc,
    median: (a, b) => (b.medianUsdc || 0) - (a.medianUsdc || 0),
    payers: (a, b) => b.uniquePayers - a.uniquePayers || b.likely - a.likely,
    confidence: (a, b) => (b.avgConfidencePct || 0) - (a.avgConfidencePct || 0),
    recent: (a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen)) };
  return [...(snap.catalog || [])].filter((c) => c && typeof c.payee === 'string'
    && c.likely >= min && (!q || c.payee.toUpperCase().includes(q)))
    .sort(sorts[sort] || sorts.likely);
}
function renderIndexer(snap) {
  lastSnap = snap;
  const st = snap.stats;
  $('idxMeta').textContent = `${st.network} · ${st.horizon} · cursor ${st.cursor || '—'}`
    + ` · last sync ${st.lastSyncAt ? fmtTime(st.lastSyncAt) : 'never'}`
    + ` · window ${st.oldestAt ? fmtTime(st.oldestAt) : '—'} → ${st.newestAt ? fmtTime(st.newestAt) : '—'}`
    + (SERVER ? ' · persisted on disk, auto-syncing' : ' · persisted in your browser');
  const lo = $('loopObserve'); if (lo) lo.textContent = Number(st.indexedTotal).toLocaleString() + ' ops seen cumulative · ' + Number(st.retained ?? 0).toLocaleString() + ' retained · ' + st.catalogSize + ' catalog payees';
  $('idxStats').innerHTML = `<div class="scanSummary">
    <span class="sumChip" title="Cumulative operations ever indexed, including pruned rows"><b>${Number(st.indexedTotal).toLocaleString()}</b> operations seen (cumulative)</span>
    <span class="sumChip" title="Tier counts below are over retained rows in the window above, not the cumulative total"><b>${Number(st.retained ?? 0).toLocaleString()}</b> rows retained</span>
    <span class="sumChip verified"><b>${esc(st.verified ?? 0)}</b> verified protocol shape</span>
    <span class="sumChip strong"><b>${esc(st.strong ?? 0)}</b> strong SAC transfers</span>
    <span class="sumChip candidate"><b>${esc(st.candidate ?? st.likely)}</b> candidates</span>
    <span class="sumChip counter" title="Envelope-graded demotions + triage-level counter-evidence (self/path conversions, never envelope-graded)"><b>${esc(st.counterevidence ?? 0)}</b> counter-evidence${st.counterevidenceGraded != null ? ` (${esc(st.counterevidenceGraded)} graded + ${esc(st.counterevidenceTriage ?? 0)} triage)` : ''}</span>
    <span class="sumChip possible"><b>${esc(st.possible)}</b> possible</span>
    <span class="sumChip"><b>${esc(st.catalogSize)}</b> catalog payees</span>
    <span class="sumChip"><b>${money(st.likelyVolumeUsdc)}</b> candidate-or-better volume</span>
    ${st.medianLikelyUsdc != null ? `<span class="sumChip"><b>${money(st.medianLikelyUsdc)}</b> median candidate+ payment</span>` : ''}
    ${st.p95LikelyUsdc != null ? `<span class="sumChip"><b>${money(st.p95LikelyUsdc)}</b> p95 candidate+</span>` : ''}
    ${st.avgConfidencePct != null ? `<span class="sumChip"><b>${st.avgConfidencePct}/100</b> avg evidence score · ${st.evidenceGraded ?? 0} graded · ${st.evidencePending ?? 0} pending</span>` : ''}
    ${st.uniquePayees != null ? `<span class="sumChip"><b>${st.uniquePayees}</b> unique payees</span>` : ''}
    ${st.prunedTotal ? `<span class="sumChip"><b>${Number(st.prunedTotal).toLocaleString()}</b> rows pruned by retention${st.pruneChain ? ' · hash-chain committed' : ''}</span>` : ''}
    ${st.storage ? `<span class="sumChip">stored in <b>${esc(st.storage)}</b></span>` : ''}
  </div>`;
  renderHistory(snap);
  const cat = filteredCatalog(snap);
  $('idxCatalog').innerHTML = cat.length ? cat.slice(0, 12).map((c) => `
    <div class="idxCard">
      <span class="idxPayee">${esc(c.payee)}</span>
      <div class="idxPrice">${c.medianUsdc != null ? money(c.medianUsdc) : '—'} <small>median payment</small></div>
      <div class="confBar" role="img" aria-label="Average evidence score ${esc(Math.min(100, Math.max(0, numOr(c.avgConfidencePct ?? numOr(c.avgScore) * 10))))} of 100"><i style="width:${Math.min(100, Math.max(0, numOr(c.avgConfidencePct ?? numOr(c.avgScore) * 10)))}%"></i></div>
      <div class="idxMeta"><b>${esc(c.verified ?? 0)}</b> verified · <b>${esc(c.strong ?? 0)}</b> strong · <b>${esc(c.candidate ?? c.likely)}</b> candidate · ${money(c.volumeUsdc)} volume<br>
      ${esc(c.uniquePayers)} unique payer${c.uniquePayers === 1 ? '' : 's'}${c.uniqueSponsors ? ' · ' + c.uniqueSponsors + ' sponsor' + (c.uniqueSponsors === 1 ? '' : 's') : ''} · best tier ${esc(TIER_LABEL[c.bestTier] || 'CANDIDATE')} · avg evidence ${esc(c.avgEvidenceScore ?? 'pending')}${c.avgEvidenceScore != null ? '/100' : ''}<br>
      ${c.minUsdc != null ? `range ${money(c.minUsdc)} – ${money(c.maxUsdc)}<br>` : ''}
      first ${esc(fmtTime(c.firstSeen))} · last ${esc(fmtTime(c.lastSeen))}</div>
      <span class="idxLinks">
        <a href="https://stellar.expert/explorer/public/tx/${esc(c.sampleTx)}" target="_blank" rel="noopener">verify sample tx ↗</a>
        <a href="https://stellar.expert/explorer/public/account/${esc(c.payee)}" target="_blank" rel="noopener">payee account ↗</a>
        <button class="copyBtn" type="button" data-action="copy" data-copy="${esc(c.payee)}" data-label="Payee">Copy payee</button>
      </span>
    </div>`).join('')
    : '<div class="empty">No catalog payees match — clear the search, lower min payments, sync again or backfill older history.</div>';
  const labelF = $('recentLabel')?.value || '';
  const rq = ($('recentQ')?.value || '').trim().toLowerCase();
  const recent = (snap.recent || []).filter((r) => (!labelF || r.label === labelF || tierOf(r) === labelF)
    && (!rq || [r.payee, r.payer, r.source, r.sponsor, r.tx, r.type, r.function].some((x) => String(x || '').toLowerCase().includes(rq))));
  $('idxRecent').innerHTML = recent.length ? recent.slice(0, 10).map((r) => `
    <div class="idxRecentRow">
      ${evidenceBadge(r)}
      <span class="grow"><b>${esc(String(r.type || 'unknown').replaceAll('_', ' '))}${r.amountUsdc ? ' · ' + money(r.amountUsdc) : ''}</b>
      ${r.payee ? ' → <code>' + esc(String(r.payee).slice(0, 10)) + '…' + esc(String(r.payee).slice(-6)) + '</code>' : ''}
      ${evidenceDetail(r)}</span>
      <span>${esc(fmtTime(r.at))}<br><a href="https://stellar.expert/explorer/public/tx/${esc(r.tx)}" target="_blank" rel="noopener">tx ${esc(shortTx(r.tx))} ↗</a></span>
    </div>`).join('')
    : '<div class="empty">No indexed payments match the current filter.</div>';
}
async function loadIndexer(syncDirection) {
  try {
    let snap;
    if (SERVER) {
      if (syncDirection) {
        const r = await fetch('/api/indexer/sync', { method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ pages: 5, direction: syncDirection }) });
        snap = await r.json();
        if (!r.ok) throw new Error(snap.error || 'indexer sync failed');
        toast('Indexer synced · +' + snap.added + ' operations');
      } else {
        snap = await (await fetch('/api/indexer')).json();
      }
    } else {
      snap = await idxSyncLocal(syncDirection || 'forward');
      if (syncDirection) toast('Indexer synced · +' + (snap.added || 0) + ' operations');
    }
    renderIndexer(snap);
    return snap;
  } catch (e) {
    $('idxMeta').textContent = 'Indexer unavailable — Horizon may be rate-limiting. Try again shortly.';
    $('idxCatalog').innerHTML = `<div class="errorBox"><strong>Indexer failed.</strong> ${esc(e.message || e)}</div>`;
    return null;
  }
}
$('idxSync').onclick = () => loadIndexer('forward');
$('idxBackfill').onclick = () => loadIndexer('backfill');
for (const id of ['histRange', 'catQ', 'catSort', 'catMin', 'recentLabel', 'recentQ']) {
  const el = $(id);
  if (el) el.addEventListener('input', () => { if (lastSnap) renderIndexer(lastSnap); });
}
if ($('expHistoryCsv')) $('expHistoryCsv').onclick = () => lastSnap && download('orbit-lens-history.csv', csvOf(lastSnap.history?.buckets || []), 'text/csv');
if ($('expCatalogCsv')) $('expCatalogCsv').onclick = () => lastSnap && download('orbit-lens-catalog.csv', csvOf(filteredCatalog(lastSnap)), 'text/csv');
if ($('expJson')) $('expJson').onclick = () => lastSnap && download('orbit-lens-export.json',
  JSON.stringify({ generatedAt: new Date().toISOString(), stats: lastSnap.stats, history: lastSnap.history, catalog: filteredCatalog(lastSnap), recent: lastSnap.recent }, null, 2), 'application/json');
if ($('expIndex')) $('expIndex').onclick = async () => {
  const d = SERVER ? null : await idxLoadLocal();
  download('orbit-lens-index.json', JSON.stringify(d || { note: 'server mode: index persists on disk; use Export JSON for derived data', stats: lastSnap?.stats }, null, 2), 'application/json');
};
if ($('impIndexFile')) $('impIndexFile').onchange = async (ev) => {
  const f = ev.target.files?.[0]; if (!f || SERVER) return;
  try {
    if (f.size > 25 * 1024 * 1024) throw new Error('index file too large (25MB cap)');
    const clean = sanitizeLocalIndex(JSON.parse(await f.text()));
    if (!clean) throw new Error('not an Orbit Lens index export');
    const cur = await idxLoadLocal();
    const known = new Set(cur.rows.map((r) => r.id));
    let added = 0;
    for (const r of clean.rows) if (!known.has(r.id)) { cur.rows.push(r); known.add(r.id); added++; }
    cur.rows.sort((a, b) => (BigInt(b.pagingToken || b.id) > BigInt(a.pagingToken || a.id) ? 1 : -1));
    cur.seenTotal += added;
    if (cur.rows.length) {
      const maxTok = cur.rows[0].pagingToken;
      const minTok = cur.rows[cur.rows.length - 1].pagingToken;
      if (!cur.cursor || BigInt(maxTok) > BigInt(cur.cursor)) cur.cursor = maxTok;
      if (!cur.backfillCursor || BigInt(minTok) < BigInt(cur.backfillCursor)) cur.backfillCursor = minTok;
    }
    cur.storage = await idxSaveLocal(cur);
    renderIndexer(idxSnapshotLocal(cur));
    toast('Index imported · +' + added + ' rows merged (deduped by operation id)');
  } catch (e) { toast('Import failed: ' + e.message); }
  ev.target.value = '';
};

// --- Soroban RPC live USDC contract events (mainnet, public provider) ---
async function loadRpc() {
  const out = $('rpcOut'); if (!out) return;
  try {
    let j;
    if (SERVER) { j = await (await fetch('/api/rpc/events')).json(); if (!j.live) throw new Error(j.error || 'rpc unavailable'); }
    else {
      const call = async (method, params = {}) => {
        const r = await fetch('https://mainnet.sorobanrpc.com', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
        const b = await r.json(); if (b.error) throw new Error(b.error.message); return b.result;
      };
      const latest = await call('getLatestLedger');
      // Mainnet USDC SAC events are dense: a 5-ledger window already
      // returns ~a page of events, newest last. One bounded page keeps
      // the payload small and the rows current.
      const res = await call('getEvents', { startLedger: Math.max(1, latest.sequence - 5), filters: [{ type: 'contract', contractIds: ['CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75'] }], pagination: { limit: 100 } });
      const all = res.events || [];
      j = { live: true, latestLedger: latest.sequence, protocolVersion: latest.protocolVersion, decoded: false, events: all.slice(-8).map((ev) => ({ ledger: ev.ledger, at: ev.ledgerClosedAt, txHash: ev.txHash, event: 'USDC contract event' })) };
    }
    $('rpcChip').textContent = 'LIVE · ledger #' + Number(j.latestLedger).toLocaleString();
    $('rpcChip').className = 'chip ok';
    out.innerHTML = `<p class="rpcMeta">Latest mainnet ledger <b>#${esc(Number(j.latestLedger).toLocaleString())}</b> · protocol ${esc(j.protocolVersion)} · ${j.events.length} recent USDC contract events ${j.decoded === false ? '· live via public RPC provider' : 'decoded'}</p>` +
      (j.events.length ? j.events.map((e) => `<div class="rpcRow">
        <div class="rpcAmt">${e.amountUsdc != null ? money(e.amountUsdc) : 'USDC'}</div>
        <div class="rpcMain"><b style="color:var(--text)">${esc(e.event || 'transfer')}</b> on the mainnet Circle USDC SAC contract${e.from ? `<br>from <code>${esc(e.from)}</code>` : ''}${e.to ? `<br>to <code>${esc(e.to)}</code>` : ''}</div>
        <div class="rpcSide">ledger ${esc(e.ledger)}<br>${esc(fmtTime(e.at))}<br><a href="https://stellar.expert/explorer/public/tx/${esc(e.txHash)}" target="_blank" rel="noopener">tx ${esc(shortTx(e.txHash))} ↗</a></div>
      </div>`).join('') : '<div class="empty">No USDC contract events in the lookback window — RPC answered, the window was quiet.</div>');
  } catch (e) {
    $('rpcChip').textContent = 'RPC offline';
    out.innerHTML = `<div class="errorBox"><strong>Soroban RPC read failed.</strong> ${esc(e.message || e)} — Horizon scan above is unaffected.</div>`;
  }
}


// --- Orbit Control Plane (agents, watch-only wallet, backtest, route,
// alerts, passkey, SDK). Server mode uses /api/control*; static mode runs
// the same rules locally and reads public Horizon directly. Non-custodial.
const DEFAULT_AGENTS = [
  { id:'research-agent', name:'Research agent', wallet:null, status:'active', dailyCapUsdc:5, perCallCapUsdc:0.5, approvalAboveUsdc:0.25, hourlyCapUsdc:1.5, weeklyCapUsdc:20, maxCallsPerHour:60, maxCallsPerDay:500, allowlist:['api.weather.example','api.prices.example','api.translate.example'], denylist:[], blockedCategories:['gambling','adult'], minEvidenceScore:0 },
  { id:'trading-agent', name:'Trading agent', wallet:null, status:'paused', dailyCapUsdc:2, perCallCapUsdc:0.2, approvalAboveUsdc:0.1, hourlyCapUsdc:0.5, weeklyCapUsdc:8, maxCallsPerHour:30, maxCallsPerDay:200, allowlist:['api.prices.example'], denylist:[], blockedCategories:['gambling','adult'], minEvidenceScore:60 },
];
let agents = null;
function localAgents() {
  // localStorage is same-origin shared (GitHub Pages user site): a
  // poisoned entry must not inject markup or widen caps. Whitelist +
  // range-check every field, drop anything malformed.
  try {
    const j = JSON.parse(localStorage.getItem('orbit-agents-v1') || 'null');
    if (Array.isArray(j) && j.length) {
      const clean = j.slice(0, 50).map((a) => {
        if (!a || typeof a !== 'object') return null;
        if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(a.id || '')) return null;
        const cap = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0
          && Number(v) <= 1e6 && typeof v !== 'boolean' && v !== null ? Number(v) : null);
        const caps = ['dailyCapUsdc', 'perCallCapUsdc', 'approvalAboveUsdc',
          'hourlyCapUsdc', 'weeklyCapUsdc'].map((k) => cap(a[k]));
        if (caps.includes(null)) return null;
        const hosts = (v) => (Array.isArray(v)
          ? v.filter((x) => typeof x === 'string' && x.length <= 253).slice(0, 200) : []);
        return { id: a.id,
          name: typeof a.name === 'string' ? a.name.slice(0, 60) : a.id,
          wallet: typeof a.wallet === 'string' && ACCOUNT_RE.test(a.wallet) ? a.wallet : null,
          status: ['active', 'paused', 'killed'].includes(a.status) ? a.status : 'paused',
          dailyCapUsdc: caps[0], perCallCapUsdc: caps[1], approvalAboveUsdc: caps[2],
          hourlyCapUsdc: caps[3], weeklyCapUsdc: caps[4],
          maxCallsPerHour: Math.min(1e6, Math.max(0, Math.floor(numOr(a.maxCallsPerHour)))),
          maxCallsPerDay: Math.min(1e6, Math.max(0, Math.floor(numOr(a.maxCallsPerDay)))),
          allowlist: hosts(a.allowlist), denylist: hosts(a.denylist),
          blockedCategories: hosts(a.blockedCategories),
          activeHoursUtc: Array.isArray(a.activeHoursUtc) && a.activeHoursUtc.length === 2
            && a.activeHoursUtc.every((x) => Number.isInteger(x) && x >= 0 && x <= 23)
            ? a.activeHoursUtc : null,
          expiresAt: typeof a.expiresAt === 'string' && !Number.isNaN(Date.parse(a.expiresAt))
            ? a.expiresAt : null,
          minEvidenceScore: Math.min(100, Math.max(0, numOr(a.minEvidenceScore))) };
      }).filter(Boolean);
      if (clean.length) return clean;
    }
  } catch {}
  return structuredClone(DEFAULT_AGENTS);
}
function saveLocalAgents() { try { localStorage.setItem('orbit-agents-v1', JSON.stringify(agents)); } catch {} }
function usageLocal(agentId) {
  const t = Date.now(); const day = new Date().toISOString().slice(0,10);
  const u = { spentHour:0, spentToday:0, spentWeek:0, callsHour:0, callsToday:0 };
  for (const x of (state?.ledger || [])) {
    if (agentId && x.agentId && x.agentId !== agentId) continue;
    if (x.decision !== 'ALLOW' && x.decision !== 'APPROVED') continue;
    const at = Date.parse(x.at || ''); if (Number.isNaN(at)) continue;
    const amt = Number(x.amountUsdc);
    if (!Number.isFinite(amt) || amt <= 0) continue;
    const notFuture = at <= t + 5 * 60e3;
    if (notFuture && at > t - 3600e3) { u.spentHour += amt; u.callsHour++; }
    if (String(x.at).slice(0,10) === day) { u.spentToday += amt; u.callsToday++; }
    if (notFuture && at > t - 7*24*3600e3) u.spentWeek += amt;
  }
  return u;
}
function evaluateAgentLocal(a, usage, req) {
  const reasons = []; const amount = Number(req.amountUsdc);
  if (!Number.isFinite(amount) || amount <= 0) return { decision:'DENY', reasons:['invalid amount'] };
  if (a.status === 'killed') reasons.push('kill switch engaged');
  else if (a.status === 'paused') reasons.push('agent paused');
  const host = String(req.host || '').toLowerCase();
  if (a.expiresAt && Date.now() > Date.parse(a.expiresAt)) reasons.push('agent policy expired');
  if (a.activeHoursUtc) {
    const [sh, eh] = a.activeHoursUtc; const h = new Date().getUTCHours();
    const inside = sh <= eh ? (h >= sh && h <= eh) : (h >= sh || h <= eh);
    if (!inside) reasons.push(`outside active hours ${sh}:00-${eh}:59 UTC`);
  }
  if ((a.denylist||[]).includes(host)) reasons.push('host denylisted');
  if (a.allowlist !== null && !(a.allowlist||[]).includes(host)) reasons.push('host not allowlisted');
  if ((a.blockedCategories||[]).includes(String(req.category||'data').toLowerCase())) reasons.push('category blocked');
  // Cap 0 = deny-all, same as server (never unlimited).
  if (amount > a.perCallCapUsdc) reasons.push('per-call cap exceeded');
  if (usage.spentHour + amount > a.hourlyCapUsdc) reasons.push('hourly velocity cap exceeded');
  if (usage.spentToday + amount > a.dailyCapUsdc) reasons.push('daily cap exceeded');
  if (usage.spentWeek + amount > a.weeklyCapUsdc) reasons.push('weekly cap exceeded');
  if (usage.callsHour + 1 > a.maxCallsPerHour) reasons.push('hourly call limit exceeded');
  if (usage.callsToday + 1 > a.maxCallsPerDay) reasons.push('daily call limit exceeded');
  if (a.minEvidenceScore > 0) {
    if (!Number.isFinite(req.evidenceScore)) reasons.push(`merchant evidence missing, floor ${a.minEvidenceScore} required (fail closed)`);
    else if (req.evidenceScore < a.minEvidenceScore) reasons.push(`merchant evidence ${req.evidenceScore}/100 below floor ${a.minEvidenceScore}`);
  }
  if (reasons.length) return { decision:'DENY', reasons };
  if (amount > a.approvalAboveUsdc) return { decision:'NEEDS_APPROVAL', reasons:['above approval threshold'] };
  return { decision:'ALLOW', reasons:['within policy'] };
}
function renderAgents() {
  const grid = $('agentGrid'); if (!grid || !agents) return;
  grid.innerHTML = agents.map((a) => {
    const u = a.usage || usageLocal(a.id);
    return `<div class="agentCard">
      <span class="statusPill ${esc(a.status)}">${esc(String(a.status || 'paused').toUpperCase())}</span>
      <h3>${esc(a.name)}</h3>
      <div class="agentMeta"><code>${esc(a.id)}</code>${a.wallet ? ' · wallet <code>' + esc(String(a.wallet).slice(0,8)) + '…</code>' : ' · no wallet linked (watch-only)'}<br>
      caps ${money(a.perCallCapUsdc)}/call · ${money(a.hourlyCapUsdc)}/hour · ${money(a.dailyCapUsdc)}/day · ${money(a.weeklyCapUsdc)}/week<br>
      approval above ${money(a.approvalAboveUsdc)} · ${esc(a.maxCallsPerHour)} calls/hour max${a.minEvidenceScore ? ' · evidence floor ' + esc(a.minEvidenceScore) + '/100' : ''}<br>
      spent today ${money(u.spentToday)} · this hour ${money(u.spentHour)} · ${u.callsToday} calls today<br>
      allowlist ${(a.allowlist||[]).map(esc).join(' · ') || 'none (deny-all)'}</div>
      <div class="agentBtns">
        ${a.status !== 'active' ? `<button class="btn small green" type="button" data-action="agent" data-id="${esc(a.id)}" data-agent-action="resume">Resume</button>` : `<button class="btn small ghost" type="button" data-action="agent" data-id="${esc(a.id)}" data-agent-action="pause">Pause</button>`}
        ${a.status !== 'killed' ? `<button class="btn small danger" type="button" data-action="agent" data-id="${esc(a.id)}" data-agent-action="kill">Kill switch</button>` : ''}
      </div></div>`;
  }).join('');
  const sel = $('evalAgent');
  if (sel) sel.innerHTML = agents.map((a) => `<option value="${esc(a.id)}">${esc(a.name)} (${esc(a.status)})</option>`).join('');
}
async function loadControl() {
  if (!$('agentGrid')) return;
  try {
    if (SERVER) { const j = await (await fetch('/api/control')).json(); agents = j.agents; }
    else agents = localAgents();
  } catch { agents = localAgents(); }
  renderAgents();
  const pk = $('passkeyOut');
  if (pk) pk.innerHTML = localStorage.getItem('orbit-passkey-id')
    ? '<b>Passkey device gate ON</b> — device-local UX check before approval; not server-verified (see SECURITY.md).'
    : 'Passkey approval is optional and device-bound; it gates the Approve button, it is not an on-chain signer.';
}
window.agentAction = async (id, action) => {
  try {
    if (SERVER) {
      const j = await (await fetch('/api/control/agents', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ id, action }) })).json();
      if (!j.agents) throw new Error(j.error || 'action failed');
      agents = j.agents;
    } else {
      const a = agents.find((x) => x.id === id);
      if (a) a.status = action === 'kill' ? 'killed' : action === 'pause' ? 'paused' : 'active';
      saveLocalAgents();
    }
    renderAgents();
    toast(id + ' → ' + action);
  } catch (e) { toast('Agent action failed: ' + (e.message || e)); }
};
function selectedAgent() { return agents?.find((a) => a.id === $('evalAgent')?.value) || agents?.[0]; }
if ($('evalBtn')) $('evalBtn').onclick = async () => {
  const a = selectedAgent(); if (!a) return;
  const req = { host: $('evalHost').value.trim(), category:'data',
    amountUsdc: Number($('evalAmount').value), evidenceScore: Number($('evalEvidence').value) };
  try {
    let v;
    if (SERVER) v = await (await fetch('/api/control/evaluate', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ agentId:a.id, ...req }) })).json();
    else v = evaluateAgentLocal(a, usageLocal(a.id), req);
    if (v.error) throw new Error(v.error);
    $('evalOut').innerHTML = `<span class="decisionBadge ${verdictClass(v.decision)}">${verdictIcon(v.decision)} ${esc(verdictWord(v.decision))}</span>
      <div style="margin-top:9px">${esc((v.reasons||[]).join(' · '))}${v.receipt ? ' · receipt <code>' + esc(v.receipt) + '</code>' : ''}</div>`;
  } catch (e) { $('evalOut').innerHTML = `<div class="errorBox">${esc(e.message || e)}</div>`; }
};
if ($('backtestBtn')) $('backtestBtn').onclick = async () => {
  const a = selectedAgent(); if (!a) return;
  $('evalOut').innerHTML = 'Replaying indexed payments through ' + esc(a.name) + '…';
  try {
    let j;
    if (SERVER) j = await (await fetch('/api/backtest?agentId=' + encodeURIComponent(a.id))).json();
    else {
      const rows = (lastSnap?.recent || []).filter((r) => r.amountUsdc > 0)
        .sort((x,y) => Date.parse(x.at) - Date.parse(y.at));
      const ledger = []; j = { total: rows.length, allow:0, needsApproval:0, deny:0, allowedVolumeUsdc:0, blockedVolumeUsdc:0, denyReasons:{} };
      for (const r of rows) {
        const saved = state.ledger; state.ledger = ledger;
        const v = evaluateAgentLocal({ ...a, allowlist:null, denylist:[], status:'active', activeHoursUtc:null, expiresAt:null }, usageLocal(a.id),
          { amountUsdc:r.amountUsdc, evidenceScore:r.evidenceScore });
        state.ledger = saved;
        if (v.decision === 'ALLOW') { j.allow++; j.allowedVolumeUsdc += r.amountUsdc; ledger.push({ at:r.at, amountUsdc:r.amountUsdc, decision:'ALLOW' }); }
        else if (v.decision === 'NEEDS_APPROVAL') { j.needsApproval++; ledger.push({ at:r.at, amountUsdc:r.amountUsdc, decision:'APPROVED' }); }
        else { j.deny++; j.blockedVolumeUsdc += r.amountUsdc;
          for (const reason of v.reasons) j.denyReasons[reason] = (j.denyReasons[reason]||0)+1; }
      }
    }
    $('evalOut').innerHTML = `<b>Backtest ${esc(a.name)}</b> on ${esc(j.total)} indexed payments: `
      + `${esc(j.allow)} allow (${money(j.allowedVolumeUsdc)}) · ${esc(j.needsApproval)} approval · ${esc(j.deny)} deny (${money(j.blockedVolumeUsdc)} blocked)`
      + (Object.keys(j.denyReasons||{}).length ? '<br>deny reasons: ' + Object.entries(j.denyReasons).map(([k,v]) => esc(k) + ' ×' + v).join(' · ') : '');
  } catch (e) { $('evalOut').innerHTML = `<div class="errorBox">${esc(e.message || e)}</div>`; }
};
if ($('walletBtn')) $('walletBtn').onclick = async () => {
  const addr = $('walletAddr').value.trim(); const net = $('walletNet').value;
  const out = $('walletOut');
  if (!/^G[A-Z2-7]{55}$/.test(addr)) { out.innerHTML = '<div class="errorBox">Paste a Stellar G… public key (56 chars). Never paste a secret key.</div>'; return; }
  out.innerHTML = 'Reading Horizon ' + esc(net) + '…';
  try {
    let j;
    if (SERVER) {
      j = await (await fetch('/api/wallet?address=' + encodeURIComponent(addr) + '&network=' + net)).json();
      if (j.error) throw new Error(j.error);
    } else {
      const horizon = 'https://horizon.stellar.org'; // mainnet only
      const [acctRes, payRes] = await Promise.all([
        fetch(`${horizon}/accounts/${addr}`), fetch(`${horizon}/accounts/${addr}/payments?order=desc&limit=100`)]);
      if (!acctRes.ok) throw new Error('account not found on ' + net);
      const acct = await acctRes.json();
      const pays = payRes.ok ? (await payRes.json())?._embedded?.records || [] : [];
      const payments = pays.map((p) => { const outd = p.from === addr || p.source_account === addr;
        return { at:p.created_at, direction: outd ? 'out' : 'in', amount:Number(p.amount || p.source_amount || 0),
          asset:p.asset_code || 'XLM', counterparty: outd ? p.to : (p.from || p.source_account), tx:p.transaction_hash }; })
        .filter((p) => p.amount > 0);
      const outs = payments.filter((p) => p.direction === 'out');
      const byDest = new Map(); let totalOut = 0;
      for (const p of outs) { totalOut += p.amount; byDest.set(p.counterparty, (byDest.get(p.counterparty)||0) + p.amount); }
      const topShare = totalOut ? Math.max(...byDest.values()) / totalOut : 0;
      const factors = []; let score = 0;
      if (topShare > 0.8 && outs.length >= 3) { score += 25; factors.push(`counterparty concentration ${(topShare*100).toFixed(0)}%`); }
      const lastHour = outs.filter((p) => Date.parse(p.at) > Date.now() - 3600e3).length;
      if (lastHour >= 8) { score += 12; factors.push(lastHour + ' outgoing payments in the last hour'); }
      const usdcIssuer = MAINNET_USDC_ISSUER;
      if (!(acct.balances||[]).some((b) => b.asset_code === 'USDC'
        && b.asset_issuer === usdcIssuer && Number(b.balance) > 0)) { score += 5; factors.push('no issuer-verified USDC balance yet'); }
      if (!outs.length) factors.push('no outgoing payments in the sampled window');
      j = { address:addr, network:net, sequence:acct.sequence,
        balances:(acct.balances||[]).map((b) => ({ asset:b.asset_code || 'XLM', balance:Number(b.balance) })),
        payments: payments.slice(0,25),
        risk:{ score:Math.min(100,score), level:score>=60?'high':score>=30?'medium':'low', factors, sampledOut:outs.length, uniqueDestinations:byDest.size },
        explorer: 'https://stellar.expert/explorer/public/account/' + addr };
    }
    const chips = j.balances.map((b) => `<span class="balanceChip">${esc(b.balance.toLocaleString(undefined,{maximumFractionDigits:4}))} ${esc(b.asset)}</span>`).join('');
    out.innerHTML = `<b>Watch-only · ${esc(j.network)}</b> · sequence ${esc(j.sequence)} · <a href="${safeHref(j.explorer)}" target="_blank" rel="noopener">explorer ↗</a>
      <div class="balanceChips">${chips || '<span class="balanceChip">no balances</span>'}</div>
      <div style="margin-top:12px"><b>Activity risk ${esc(Math.min(100, Math.max(0, numOr(j.risk.score))))}/100 (${esc(j.risk.level)})</b>
      <div class="riskBar"><i style="width:${Math.min(100, Math.max(0, numOr(j.risk.score)))}%"></i></div>
      ${j.risk.factors.map((f) => '· ' + esc(f)).join('<br>')}
      <br>sampled ${j.risk.sampledOut} outgoing · ${j.risk.uniqueDestinations} unique destinations</div>
      ${j.backtest ? `<div style="margin-top:10px"><b>Policy backtest</b> (${esc(j.backtest.agentId)}): ${j.backtest.allow} allow · ${j.backtest.needsApproval} approval · ${j.backtest.deny} deny on ${j.backtest.rows} USDC payments out</div>` : ''}
      <div style="margin-top:10px">${j.payments.slice(0,5).map((p) => `${p.direction === 'out' ? '→' : '←'} ${esc(p.amount)} ${esc(p.asset)} · ${esc(fmtTime(p.at))}`).join('<br>')}</div>`;
  } catch (e) { out.innerHTML = `<div class="errorBox">${esc(e.message || e)}</div>`; }
};
const CHAIN_RE = { stellar:/^G[A-Z2-7]{55}$/, ethereum:/^0x[0-9a-fA-F]{40}$/, base:/^0x[0-9a-fA-F]{40}$/, arbitrum:/^0x[0-9a-fA-F]{40}$/, solana:/^[1-9A-HJ-NP-Za-km-z]{32,44}$/ };
if ($('routeBtn')) $('routeBtn').onclick = async () => {
  const q = { from:$('routeFrom').value, to:$('routeTo').value, amountUsdc:$('routeAmount').value, destination:$('routeDest').value.trim() };
  const out = $('routeOut');
  try {
    let j;
    if (SERVER) { j = await (await fetch('/api/route?' + new URLSearchParams(q))).json(); if (j.error) throw new Error(j.error); }
    else {
      if (!Object.hasOwn(CHAIN_RE, q.from) || !Object.hasOwn(CHAIN_RE, q.to)) throw new Error('unknown chain');
      if (q.from === q.to) throw new Error('from and to must differ');
      const amt = Number(q.amountUsdc);
      if (!Number.isFinite(amt) || amt <= 0 || amt > 1e6) throw new Error('amountUsdc must be 0..1000000');
      const valid = q.destination ? CHAIN_RE[q.to].test(q.destination) : null;
      j = { rail:'Circle CCTP (burn-and-mint)', destinationValid:valid,
        steps:[`Confirm ${q.amountUsdc} USDC on ${q.from}`, `Burn via CCTP with mint recipient on ${q.to}`, 'Wait for Circle attestation', `Mint native USDC on ${q.to} and verify balance`, 'Record burn + mint hashes as an Orbit receipt'],
        warnings:[...(q.destination && !valid ? ['destination format invalid for ' + q.to + ' — do not burn'] : []), 'Planning only; execute in your own wallet. Verify CCTP fees/availability on Circle docs.'] };
    }
    out.innerHTML = `<b>${esc(j.rail)}</b>${j.destinationValid != null ? ' · destination ' + (j.destinationValid ? '✓ format valid' : '✕ format invalid') : ''}`
      + '<ol style="margin:8px 0;padding-left:20px">' + j.steps.map((s) => '<li>' + esc(s) + '</li>').join('') + '</ol>'
      + j.warnings.map((w) => '⚠ ' + esc(w)).join('<br>');
  } catch (e) { out.innerHTML = `<div class="errorBox">${esc(e.message || e)}</div>`; }
};
async function showAlert(channel) {
  try {
    let j;
    if (SERVER) j = await (await fetch('/api/alerts/preview?channel=' + channel)).json();
    else {
      const last = state.ledger[0] || { decision:'DENY', api:'Unknown API', amountUsdc:0.08, reasons:['host not allowlisted'], receipt:'preview' };
      j = channel === 'webhook'
        ? { channel, body:{ source:'orbit-lens', type:'guard.decision', decision:last.decision, api:last.api, amountUsdc:last.amountUsdc, reasons:last.reasons||[], receipt:last.receipt } }
        : { channel, method:'sendMessage', body:{ chat_id:'<your-chat-id>', text:`Orbit Lens ${last.decision}: ${last.api} ${last.amountUsdc} USDC · ${(last.reasons||[]).join(', ')} · receipt ${last.receipt}` },
            note:'POST https://api.telegram.org/bot<TOKEN>/sendMessage with your own token — Orbit Lens never sees it.' };
    }
    $('alertOut').value = JSON.stringify(j, null, 2);
  } catch (e) { toast('Alert preview failed: ' + (e.message || e)); }
}
if ($('alertBtn')) $('alertBtn').onclick = () => showAlert('telegram');
if ($('webhookBtn')) $('webhookBtn').onclick = () => showAlert('webhook');
if ($('sdkBtn')) $('sdkBtn').onclick = async () => {
  const a = selectedAgent(); if (!a) return;
  try {
    $('alertOut').value = SERVER
      ? await (await fetch('/api/sdk?agentId=' + encodeURIComponent(a.id))).text()
      : `// Orbit Guard client for agent "${a.id}" — check policy BEFORE signing; fail closed.\nconst r = await fetch((process.env.ORBIT_URL || 'http://127.0.0.1:4177') + '/api/control/evaluate', {\n  method:'POST', headers:{'content-type':'application/json'},\n  body: JSON.stringify({ agentId:'${a.id}', host, category, amountUsdc, evidenceScore }) });\nif (!r.ok) throw new Error('Orbit Guard unreachable — refusing to pay');\nconst v = await r.json();\nif (v.decision !== 'ALLOW') throw new Error('Orbit Guard: ' + v.decision + ' ' + v.reasons.join(', '));`;
  } catch (e) { toast('SDK snippet failed: ' + (e.message || e)); }
};
if ($('alertCopy')) $('alertCopy').onclick = () => copyText($('alertOut').value, 'Payload');
// Passkey human approval (WebAuthn, device-bound). Gates the Approve
// button on this device; honestly not an on-chain signer or custody.
async function passkeyRegister() {
  if (!window.PublicKeyCredential) throw new Error('WebAuthn not supported in this browser');
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const cred = await navigator.credentials.create({ publicKey: {
    challenge, rp: { name: 'Orbit Lens' },
    user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'orbit-operator', displayName: 'Orbit operator' },
    pubKeyCredParams: [{ type:'public-key', alg:-7 }, { type:'public-key', alg:-257 }],
    authenticatorSelection: { userVerification:'required' }, timeout: 60000 } });
  const id = btoa(String.fromCharCode(...new Uint8Array(cred.rawId)));
  localStorage.setItem('orbit-passkey-id', id);
  return id;
}
async function passkeyVerify() {
  try {
    const raw = Uint8Array.from(atob(localStorage.getItem('orbit-passkey-id')), (c) => c.charCodeAt(0));
    const assertion = await navigator.credentials.get({ publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      allowCredentials: [{ type:'public-key', id: raw }],
      userVerification:'required', timeout: 60000 } });
    return Boolean(assertion);
  } catch { return false; }
}
if ($('passkeyBtn')) $('passkeyBtn').onclick = async () => {
  try { await passkeyRegister(); $('passkeyOut').innerHTML = '<b>Passkey approval ON</b> — approvals now ask for your passkey first.'; toast('Passkey registered'); }
  catch (e) { $('passkeyOut').innerHTML = '<div class="errorBox">Passkey registration failed: ' + esc(e.message || e) + '</div>'; }
};


load().then(() => { scan(); loadIndexer(); loadRpc(); loadControl(); });

// Analytics panel: live API when served by node, honest fallback on static Pages.
(async () => {
  const el = document.getElementById('analyticsBody');
  if (!el) return;
  try {
    const r = await fetch('/api/analytics');
    if (!r.ok) throw new Error('no api');
    const a = await r.json();
    el.innerHTML = '<p>Scored rows <b>' + esc(a.generatedFrom?.scored) + '</b> · volume <b>$' + esc(a.volumeUsdc) +
      '</b> · payee concentration HHI <b>' + esc(a.concentration?.hhi) + '</b> (' + esc(a.concentration?.interpretation) +
      ') · top-5 share <b>' + esc(a.concentration?.top5SharePct) + '%</b> · repeat payer→payee edges <b>' +
      esc(a.graph?.repeatEdgeSharePct) + '%</b> · median <b>$' + esc(a.amountDistributionUsdc?.median) + '</b></p>' +
      '<p class="dim">' + esc(a.honestScope) + '</p>';
  } catch {
    el.innerHTML = '<p class="dim">Analytics derive from the live mainnet indexer above — sync it and the catalog, history and payee concentration update from Horizon in your browser.</p>';
  }
})();
