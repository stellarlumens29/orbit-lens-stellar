// Orbit Lens dashboard. Two modes, honestly labelled in the UI:
//  - server mode (npm start): /api/*, allowed payments settle for real on
//    Stellar testnet when a local key exists.
//  - static mode (GitHub Pages): Horizon scan + policy gate run client-side,
//    settlement proof is read from proof.json.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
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
  if (!policy.allowlist.includes(req.host)) reasons.push('host not allowlisted');
  if (policy.blockedCategories.includes(req.category)) reasons.push('category blocked');
  if (req.amountUsdc > policy.perCallCapUsdc) reasons.push('per-call cap exceeded');
  if (spentToday + req.amountUsdc > policy.dailyCapUsdc) reasons.push('daily cap exceeded');
  if (reasons.length) return { decision: 'DENY', reasons };
  if (req.amountUsdc > policy.approvalAboveUsdc) return { decision: 'NEEDS_APPROVAL', reasons: ['above approval threshold'] };
  return { decision: 'ALLOW', reasons: ['within policy'] };
}
async function receiptHash(r) {
  const canonical = JSON.stringify(r, Object.keys(r).sort());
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
  const main = Number.isFinite(r.evidenceScore) ? r.evidenceScore + '/100' : r.score + '/10';
  const sub = TIER_LABEL[t] + (Number.isFinite(r.evidenceScore) ? ' evidence' : ' triage');
  const pct = Number.isFinite(r.evidenceScore) ? r.evidenceScore : r.score * 10;
  return `<span class="scoreBadge ${tierClass(t)}"><b>${main}</b><small>${sub}</small>`
    + `<span class="scoreBar"><i style="width:${pct}%"></i></span></span>`;
}
function evidenceDetail(r) {
  const checks = (r.checks || []).map((c) =>
    `<span class="check ${c.status}" title="${esc(c.detail)}">${c.status === 'pass' ? '✓' : c.status === 'fail' ? '✕' : '?'} ${esc(c.label)}</span>`).join('');
  const counter = (r.counterevidence || []).map((x) =>
    `<span class="reason counterReason">✕ ${esc(x)}</span>`).join('');
  const reasons = (r.reasons || []).map((x) => `<span class="reason">${esc(x)}</span>`).join('');
  const proto = r.protocol ? `<div class="protoLine">${esc(r.protocol)}${r.function ? ' · function <code>' + esc(r.function) + '</code>' : ''}${r.sponsor ? ' · sponsor <code>' + esc(r.sponsor.slice(0, 10)) + '…</code>' : ''}</div>` : '';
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
      const e = classifyEvidence(tx, { network, op: byId.get(String(row.id)) || null });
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
const shortTx = (h) => h ? h.slice(0, 10) + '…' + h.slice(-6) : '';
const fmtTime = (iso) => { try { return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); } catch { return iso || ''; } };

async function loadProof() {
  try {
    const p = SERVER && state?.proof ? state.proof : await (await fetch('proof.json')).json();
    if (!p.txHash) throw new Error('no proof');
    $('proof').innerHTML = `
      <div class="proofGrid">
        <div class="proofCell"><span>What settled</span><b>${esc(p.label)}</b></div>
        <div class="proofCell"><span>Amount</span><b>${esc(p.amountXlm)} XLM · testnet</b></div>
        <div class="proofCell"><span>Ledger</span><b>#${esc(p.ledger)}</b></div>
        <div class="proofCell"><span>Receipt memo</span><b>${esc(p.memo)}</b></div>
      </div>
      <div class="txLine"><code>${esc(p.txHash)}</code>
        <button class="copyBtn" onclick="copyText('${esc(p.txHash)}','Tx hash')">Copy tx</button>
        <a class="btn small green" href="${esc(p.explorer)}" target="_blank" rel="noopener">Verify on Horizon testnet ↗</a>
      </div>
      <div class="addrGrid">
        <div>Agent wallet<code>${esc(p.agent)}</code></div>
        <div>Merchant wallet<code>${esc(p.merchant)}</code></div>
      </div>
      <p class="hint" style="margin:12px 0 0">Settled ${esc(fmtTime(p.settledAt))} on ${esc(p.network)} · receipt hash <b>${esc(p.receipt)}</b> is anchored in the transaction memo, so the policy decision and the payment prove each other.</p>
      <div id="x402Proof"></div>`;
    fetch('x402-proof.json').then((r) => r.json()).then((x) => {
      const el = $('x402Proof'); if (!el || !x.txHash) return;
      el.innerHTML += `<p class="hint" style="margin:10px 0 0">x402 exact-scheme proof: paid <b>${esc(x.amountUsdc)} testnet USDC</b> to Stellar's official x402 demo endpoint, facilitator-settled · <a href="${esc(x.explorer)}" target="_blank" rel="noopener">tx ${esc(shortTx(x.txHash))} ↗</a></p>`;
    }).catch(() => {});
    fetch('facilitator-proof.json').then((r) => r.json()).then((x) => {
      const el = $('x402Proof'); if (!el || !x.txHash) return;
      el.innerHTML += `<p class="hint" style="margin:10px 0 0">Self-hosted facilitator proof: Orbit Lens verified + settled a <b>${esc(x.amountUsdc)} testnet USDC</b> exact-scheme payment to its own paid endpoint and rejected a forged signature · <a href="${esc(x.explorer)}" target="_blank" rel="noopener">tx ${esc(shortTx(x.txHash))} ↗</a></p>`;
    }).catch(() => {});
  } catch {
    $('proof').innerHTML = '<div class="empty">No settlement proof yet. Run <code>npm run settle</code> locally to anchor one.</div>';
  }
}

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
  $('net').textContent = SERVER ? s.mode : 'static demo · Horizon live · proof on testnet';
  $('catalog').innerHTML = s.catalog.map((c) => {
    const v = evaluate(s.policy, s.spentToday, c);
    const tag = verdictClass(v.decision);
    const tagWord = v.decision === 'ALLOW' ? 'WILL ALLOW' : v.decision === 'NEEDS_APPROVAL' ? 'NEEDS APPROVAL' : 'WILL DENY';
    return `<button class="apiCard" onclick="run('${c.id}')" aria-label="Try buying ${esc(c.label)} for ${money(c.amountUsdc)}">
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
          <button class="btn small green" onclick="approve('${a.id}',true)">✓ Approve</button>
          <button class="btn small red" onclick="approve('${a.id}',false)">✕ Reject</button>
        </span></div>`).join('')
    : '<div class="empty">Nothing waiting. Buys above your approval threshold land here first — try <b>Translate document</b>.</div>';
  $('loopGuard').textContent='cap '+money(s.policy.dailyCapUsdc)+'/day · approval above '+money(s.policy.approvalAboveUsdc);
  $('loopReceipt').textContent=s.ledger.length+' decision(s) hashed · '+s.approvals.length+' waiting';
  $('ledgerCount').textContent = s.ledger.length + (s.ledger.length === 1 ? ' decision' : ' decisions');
  $('ledger').innerHTML = s.ledger.length
    ? s.ledger.map((r) => `<div class="ledgerRow">
        <span class="ledgerIcon ${verdictClass(r.decision)}">${verdictIcon(r.decision)}</span>
        <div class="ledgerMain"><strong>${esc(r.api)} · ${money(r.amountUsdc)}</strong>
          <div class="sub">${esc((r.reasons || []).join(' · '))} · receipt <code>${esc(r.receipt)}</code>${r.txHash ? ` · <a href="${esc(r.explorer)}" target="_blank" rel="noopener">tx ${esc(shortTx(r.txHash))} ↗</a>` : ''}${r.settlement ? ` · ${esc(r.settlement)}` : ''}</div></div>
        <span class="decisionWord ${verdictClass(r.decision)}">${esc(verdictWord(r.decision))}<small>${esc(fmtTime(r.at))}</small></span>
      </div>`).join('')
    : '<div class="empty">No decisions yet. Run Orbit Guard above and every allow, approval and deny is recorded here with its receipt hash.</div>';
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
      ${rec.txHash ? `<div><span>Settled tx (testnet)</span><code><a href="${esc(rec.explorer)}" target="_blank" rel="noopener">${esc(shortTx(rec.txHash))} ↗</a></code></div>` : ''}
      ${rec.settlement ? `<div><span>Settlement</span>${esc(rec.settlement)}</div>` : ''}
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
    if (!state) state = { policy: { ...DEFAULT_POLICY }, catalog: CATALOG, ledger: [], approvals: [], spentToday: 0 };
  }
  render();
  loadProof();
  try {
    const h = SERVER
      ? await (await fetch('/api/horizon')).json()
      : await (await fetch('https://horizon-testnet.stellar.org/ledgers?order=desc&limit=1')).json()
          .then((j) => ({ live: true, ledger: j._embedded.records[0].sequence }));
    $('ledgerInfo').textContent = h.live ? '#' + Number(h.ledger).toLocaleString() : 'offline';
  } catch { $('ledgerInfo').textContent = 'offline'; }
}

function spentLocal() {
  return state.ledger.filter((x) => x.decision === 'ALLOW' || x.decision === 'APPROVED').reduce((a, x) => a + x.amountUsdc, 0);
}

async function run(id) {
  const item = (state.catalog || CATALOG).find((x) => x.id === id);
  $('out').className = 'decision';
  $('out').innerHTML = `<div class="decisionEmpty"><span class="spinner"></span><div><strong>402 challenge received.</strong><p>Policy gate is deciding${SERVER ? ' — allowed payments settle on testnet, a few seconds' : ''}…</p></div></div>`;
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
    const rec = { at: new Date().toISOString(), api: item.label, host: item.host, amountUsdc: item.amountUsdc, decision: verdict.decision, reasons: verdict.reasons, settlement: verdict.decision === 'ALLOW' ? 'static demo — run npm start for live testnet settlement' : undefined };
    rec.receipt = await receiptHash(rec);
    state.ledger.unshift(rec);
    if (verdict.decision === 'NEEDS_APPROVAL') state.approvals.unshift({ ...rec, id: rec.receipt, result: item.result });
    state.spentToday = +spentLocal().toFixed(2);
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
    if (SERVER) {
      const j = await (await fetch('/api/approve', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, ok }) })).json();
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
    if (ok) rec.settlement = 'static demo — run npm start for live testnet settlement';
    state.ledger.unshift(rec);
    state.spentToday = +spentLocal().toFixed(2);
    showDecision(rec, ok ? a.result : null);
    toast('Human decision: ' + rec.decision);
    render();
  } catch (e) { toast('Approval failed: ' + (e.message || e)); }
}
window.approve = approve;

$('save').onclick = async () => {
  const policy = { dailyCapUsdc: +$('daily').value, perCallCapUsdc: +$('percall').value, approvalAboveUsdc: +$('approval').value };
  if ([policy.dailyCapUsdc, policy.perCallCapUsdc, policy.approvalAboveUsdc].some((n) => Number.isNaN(n) || n < 0)) {
    toast('Policy values must be numbers ≥ 0'); return;
  }
  try {
    if (SERVER) await fetch('/api/policy', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(policy) });
    else state.policy = { ...state.policy, ...policy };
    $('savedNote').textContent = '✓ saved — catalog verdicts updated';
    setTimeout(() => { $('savedNote').textContent = ''; }, 3600);
    toast('Policy saved');
    await load();
  } catch (e) { toast('Save failed: ' + (e.message || e)); }
};

$('lookup').onclick = async () => {
  const id = $('acct').value.trim();
  if (!id) { $('acctOut').innerHTML = '<div class="errorBox">Paste a testnet public key first (starts with G).</div>'; return; }
  $('acctOut').innerHTML = '<div class="skeleton">Asking Horizon testnet…</div>';
  try {
    const j = SERVER
      ? await (await fetch('/api/account?id=' + encodeURIComponent(id))).json()
      : await (await fetch('https://horizon-testnet.stellar.org/accounts/' + encodeURIComponent(id))).json()
          .then((a) => ({ id: a.id, balances: a.balances, sequence: a.sequence }));
    if (!j.id) throw new Error(j.detail || j.error || 'account not found on testnet');
    const chips = (j.balances || []).map((b) => `<span class="balanceChip">${esc(Number(b.balance).toLocaleString(undefined, { maximumFractionDigits: 4 }))} ${esc(b.asset_code || 'XLM')}</span>`).join('');
    $('acctOut').innerHTML = `<div class="lookupResult"><strong>Account found on testnet</strong>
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
        url = j._links.next?.href;
      }
      ops = ops.slice(0, 500);
      rows = ops.map((op) => ({ id: op.id, at: op.created_at, type: op.type, tx: op.transaction_hash, source: op.source_account, ...classifyOp(op) }));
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
              <div class="scanTitle">${esc(r.type.replaceAll('_', ' '))}${r.amountUsdc ? ` · <span class="amt">${money(r.amountUsdc)}</span>` : ''}${r.payee ? ' → <code>' + esc(r.payee.slice(0, 10)) + '…' + esc(r.payee.slice(-6)) + '</code>' : ''}</div>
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
const IDX_CAP = 3000;
const ACCOUNT_RE = /^[GC][A-Z2-7]{55}$/;
function extractPayee(op) {
  if (op.to && ACCOUNT_RE.test(op.to)) return op.to;
  let best = null;
  for (const c of (Array.isArray(op.asset_balance_changes) ? op.asset_balance_changes : [])) {
    if (!c || !ACCOUNT_RE.test(c.to || '') || c.to === op.source_account) continue;
    const amt = Math.abs(parseFloat(c.amount || '0'));
    if (Number.isFinite(amt) && (!best || amt > best.amt)) best = { to: c.to, amt };
  }
  return best ? best.to : null;
}
function opToRow(op) {
  const c = classifyOp(op);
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
  const cell = (v) => { let t = v == null ? '' : String(v); if (/^[=+\-@\t\r]/.test(t)) t = "'" + t;
    return /[",\n\r]/.test(t) ? '"' + t.replaceAll('"', '""') + '"' : t; };
  return [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\n') + '\n';
}

function idxLoadLocal() {
  try {
    const j = JSON.parse(localStorage.getItem(IDX_KEY)
      || localStorage.getItem('orbit-index-v1') || 'null');
    if (j && Array.isArray(j.rows)) { j.rows = j.rows.map(migrateLocalRow); return j; }
  } catch { /* corrupted local index starts fresh */ }
  return { cursor: null, backfillCursor: null, seenTotal: 0, lastSyncAt: null, rows: [] };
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
      lastSyncAt: d.lastSyncAt, persistent: true },
    catalog: catalog.slice(0, 50),
    history: buildHistory(d.rows),
    recent: d.rows.filter((r) => r.label !== 'OTHER')
      .sort((a, b) => (b.evidenceScore ?? -1) - (a.evidenceScore ?? -1)).slice(0, 50),
  };
}
async function idxSyncLocal(direction) {
  const d = idxLoadLocal();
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
  d.rows = d.rows.filter((r) => (r.label === 'OTHER' ? ++other <= 2000 : ++scored <= IDX_CAP));
  d.seenTotal += added;
  if (d.rows.length) {
    d.cursor = d.rows[0].pagingToken;
    d.backfillCursor = d.rows[d.rows.length - 1].pagingToken;
  }
  const pendingRows = d.rows.filter((r) => r.evidenceStatus === 'pending').slice(0, 12);
  await gradeCandidates(pendingRows, pendingRows.map((r) => ({ id: r.id })),
    'https://horizon.stellar.org', 'mainnet', 12);
  d.lastSyncAt = new Date().toISOString();
  try { localStorage.setItem(IDX_KEY, JSON.stringify(d)); } catch { /* quota: keep in-memory */ }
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
      <div class="tableScroll"><table><thead><tr><th>Bucket</th><th>Ops</th><th>Candidate+</th><th>Possible</th><th>Volume</th><th>Median</th><th>Payers</th><th>Payees</th><th>Signal</th></tr></thead>
      <tbody>${buckets.map((b) => `<tr><td>${esc(fmtTime(b.start))}</td><td>${b.ops}</td><td>${b.likely}</td><td>${b.possible}</td><td>${money(b.volumeUsdc)}</td><td>${b.medianUsdc != null ? money(b.medianUsdc) : '—'}</td><td>${b.uniquePayers}</td><td>${b.uniquePayees}</td><td>${b.avgConfidencePct ?? '—'}%</td></tr>`).join('')}</tbody></table></div>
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
  return (snap.catalog || []).filter((c) => c.likely >= min && (!q || c.payee.toUpperCase().includes(q)))
    .sort(sorts[sort] || sorts.likely);
}
function renderIndexer(snap) {
  lastSnap = snap;
  const st = snap.stats;
  $('idxMeta').textContent = `${st.network} · ${st.horizon} · cursor ${st.cursor || '—'}`
    + ` · last sync ${st.lastSyncAt ? fmtTime(st.lastSyncAt) : 'never'}`
    + ` · window ${st.oldestAt ? fmtTime(st.oldestAt) : '—'} → ${st.newestAt ? fmtTime(st.newestAt) : '—'}`
    + (SERVER ? ' · persisted on disk, auto-syncing' : ' · persisted in your browser');
  const lo = $('loopObserve'); if (lo) lo.textContent = Number(st.indexedTotal).toLocaleString() + ' ops indexed · ' + st.catalogSize + ' catalog payees';
  $('idxStats').innerHTML = `<div class="scanSummary">
    <span class="sumChip"><b>${Number(st.indexedTotal).toLocaleString()}</b> operations indexed</span>
    <span class="sumChip verified"><b>${st.verified ?? 0}</b> verified protocol shape</span>
    <span class="sumChip strong"><b>${st.strong ?? 0}</b> strong SAC transfers</span>
    <span class="sumChip candidate"><b>${st.candidate ?? st.likely}</b> candidates</span>
    <span class="sumChip counter"><b>${st.counterevidence ?? 0}</b> counter-evidence</span>
    <span class="sumChip possible"><b>${st.possible}</b> possible</span>
    <span class="sumChip"><b>${st.catalogSize}</b> catalog payees</span>
    <span class="sumChip"><b>${money(st.likelyVolumeUsdc)}</b> candidate-or-better volume</span>
    ${st.medianLikelyUsdc != null ? `<span class="sumChip"><b>${money(st.medianLikelyUsdc)}</b> median candidate+ payment</span>` : ''}
    ${st.p95LikelyUsdc != null ? `<span class="sumChip"><b>${money(st.p95LikelyUsdc)}</b> p95 candidate+</span>` : ''}
    ${st.avgConfidencePct != null ? `<span class="sumChip"><b>${st.avgConfidencePct}/100</b> avg evidence score · ${st.evidenceGraded ?? 0} graded · ${st.evidencePending ?? 0} pending</span>` : ''}
    ${st.uniquePayees != null ? `<span class="sumChip"><b>${st.uniquePayees}</b> unique payees</span>` : ''}
  </div>`;
  renderHistory(snap);
  const cat = filteredCatalog(snap);
  $('idxCatalog').innerHTML = cat.length ? cat.slice(0, 12).map((c) => `
    <div class="idxCard">
      <span class="idxPayee">${esc(c.payee)}</span>
      <div class="idxPrice">${c.medianUsdc != null ? money(c.medianUsdc) : '—'} <small>median payment</small></div>
      <div class="confBar" role="img" aria-label="Average evidence score ${c.avgConfidencePct ?? Math.round(c.avgScore * 10)} of 100"><i style="width:${c.avgConfidencePct ?? Math.round(c.avgScore * 10)}%"></i></div>
      <div class="idxMeta"><b>${c.verified ?? 0}</b> verified · <b>${c.strong ?? 0}</b> strong · <b>${c.candidate ?? c.likely}</b> candidate · ${money(c.volumeUsdc)} volume<br>
      ${c.uniquePayers} unique payer${c.uniquePayers === 1 ? '' : 's'}${c.uniqueSponsors ? ' · ' + c.uniqueSponsors + ' sponsor' + (c.uniqueSponsors === 1 ? '' : 's') : ''} · best tier ${esc(TIER_LABEL[c.bestTier] || 'CANDIDATE')} · avg evidence ${c.avgEvidenceScore ?? 'pending'}${c.avgEvidenceScore != null ? '/100' : ''}<br>
      ${c.minUsdc != null ? `range ${money(c.minUsdc)} – ${money(c.maxUsdc)}<br>` : ''}
      first ${esc(fmtTime(c.firstSeen))} · last ${esc(fmtTime(c.lastSeen))}</div>
      <span class="idxLinks">
        <a href="https://stellar.expert/explorer/public/tx/${esc(c.sampleTx)}" target="_blank" rel="noopener">verify sample tx ↗</a>
        <a href="https://stellar.expert/explorer/public/account/${esc(c.payee)}" target="_blank" rel="noopener">payee account ↗</a>
        <button class="copyBtn" type="button" onclick="copyText('${esc(c.payee)}','Payee')">Copy payee</button>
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
      <span class="grow"><b>${esc(r.type.replaceAll('_', ' '))}${r.amountUsdc ? ' · ' + money(r.amountUsdc) : ''}</b>
      ${r.payee ? ' → <code>' + esc(r.payee.slice(0, 10)) + '…' + esc(r.payee.slice(-6)) + '</code>' : ''}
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

// --- Soroban RPC live USDC contract events (official testnet endpoint) ---
async function loadRpc() {
  const out = $('rpcOut'); if (!out) return;
  try {
    let j;
    if (SERVER) { j = await (await fetch('/api/rpc/events')).json(); if (!j.live) throw new Error(j.error || 'rpc unavailable'); }
    else {
      const call = async (method, params = {}) => {
        const r = await fetch('https://soroban-testnet.stellar.org', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
        const b = await r.json(); if (b.error) throw new Error(b.error.message); return b.result;
      };
      const latest = await call('getLatestLedger');
      // getEvents pages forward: walk the cursor so rows are the newest in
      // the window, not the oldest. Static mode has no SDK, so events are
      // labelled raw (server mode decodes topics/amounts with the SDK).
      let cursor; const all = [];
      for (let page = 0; page < 12; page++) {
        const res = await call('getEvents', { ...(cursor ? {} : { startLedger: Math.max(1, latest.sequence - 400) }), filters: [{ type: 'contract', contractIds: ['CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'] }], pagination: { limit: 100, ...(cursor ? { cursor } : {}) } });
        all.push(...(res.events || []));
        if (!res.cursor || res.cursor === cursor || (res.events || []).length < 100) break;
        cursor = res.cursor;
      }
      j = { live: true, latestLedger: latest.sequence, protocolVersion: latest.protocolVersion, decoded: false, events: all.slice(-8).map((ev) => ({ ledger: ev.ledger, at: ev.ledgerClosedAt, txHash: ev.txHash, event: 'USDC contract event' })) };
    }
    $('rpcChip').textContent = 'LIVE · ledger #' + Number(j.latestLedger).toLocaleString();
    $('rpcChip').className = 'chip ok';
    out.innerHTML = `<p class="rpcMeta">Latest testnet ledger <b>#${esc(Number(j.latestLedger).toLocaleString())}</b> · protocol ${esc(j.protocolVersion)} · ${j.events.length} recent USDC contract events ${j.decoded === false ? '(raw, static mode)' : 'decoded'}</p>` +
      (j.events.length ? j.events.map((e) => `<div class="rpcRow">
        <div class="rpcAmt">${e.amountUsdc != null ? money(e.amountUsdc) : 'USDC'}</div>
        <div class="rpcMain"><b style="color:var(--text)">${esc(e.event || 'transfer')}</b> on the testnet USDC SEP-41 contract${e.from ? `<br>from <code>${esc(e.from)}</code>` : ''}${e.to ? `<br>to <code>${esc(e.to)}</code>` : ''}</div>
        <div class="rpcSide">ledger ${esc(e.ledger)}<br>${esc(fmtTime(e.at))}<br><a href="https://horizon-testnet.stellar.org/transactions/${esc(e.txHash)}" target="_blank" rel="noopener">tx ${esc(shortTx(e.txHash))} ↗</a></div>
      </div>`).join('') : '<div class="empty">No USDC contract events in the lookback window — RPC answered, the window was quiet.</div>');
  } catch (e) {
    $('rpcChip').textContent = 'RPC offline';
    out.innerHTML = `<div class="errorBox"><strong>Soroban RPC read failed.</strong> ${esc(e.message || e)} — Horizon scan above is unaffected.</div>`;
  }
}

load().then(() => { scan(); loadIndexer(); loadRpc(); });
