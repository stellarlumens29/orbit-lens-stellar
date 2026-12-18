// Orbit Lens dashboard. Two modes, honestly labelled in the UI:
//  - server mode (npm start): /api/*, allowed payments settle for real on
//    Stellar testnet when a local key exists.
//  - static mode (GitHub Pages): Horizon scan + policy gate run client-side,
//    settlement proof is read from proof.json.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const money = (n) => '$' + Number(n || 0).toFixed(2);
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
function receiptHash(r) { let h = 2166136261; const s = JSON.stringify(r); for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(16).padStart(8, '0'); }
function classifyOp(op) {
  const reasons = []; let score = 0;
  const STABLES = ['USDC', 'EURC', 'USDT0', 'USDE', 'MGUSD', 'YLDS', 'PYUSD'];
  const isStable = (c) => STABLES.includes((c || '').toUpperCase());
  const classic = [];
  if (op.type === 'payment' && isStable(op.asset_code)) classic.push(op.amount);
  if (op.type === 'path_payment_strict_receive' || op.type === 'path_payment_strict_send') {
    if (isStable(op.asset_code)) classic.push(op.amount);
    if (isStable(op.source_asset_code)) classic.push(op.source_amount);
    if (classic.length) { score += 1; reasons.push('path payment into stablecoin'); }
  }
  if (op.type === 'create_claimable_balance' && isStable((op.asset || '').split(':')[0])) { classic.push(op.amount); score += 1; reasons.push('claimable balance created in stablecoin'); }
  if (op.type === 'claim_claimable_balance') { score += 1; reasons.push('claimable balance claimed'); }
  if (op.type === 'invoke_host_function') { score += 2; reasons.push('Soroban invoke (SEP-41 transfer shape)'); }
  const amounts = [...(op.asset_balance_changes || []).filter((c) => isStable(c.asset_code)).map((c) => c.amount), ...classic]
    .map((a) => Math.abs(parseFloat(a || '0'))).filter(Boolean);
  if (amounts.length) { score += 3; reasons.push('stablecoin balance change'); }
  const amt = amounts.length ? Math.max(...amounts) : 0;
  if (amt > 0 && amt <= 1) { score += 2; reasons.push('micropayment <= $1'); }
  else if (amt > 1 && amt <= 25) { score += 1; reasons.push('small payment <= $25'); }
  if (op.type === 'payment' && amounts.length) { score += 1; reasons.push('classic stablecoin payment'); }
  const label = score >= 6 ? 'LIKELY_AGENT_PAYMENT' : score >= 4 ? 'POSSIBLE_AGENT_PAYMENT' : 'OTHER';
  return { score, label, reasons, amountUsdc: amt || null };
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
      el.innerHTML = `<p class="hint" style="margin:10px 0 0">x402 exact-scheme proof: paid <b>${esc(x.amountUsdc)} testnet USDC</b> to Stellar's official x402 demo endpoint, facilitator-settled · <a href="${esc(x.explorer)}" target="_blank" rel="noopener">tx ${esc(shortTx(x.txHash))} ↗</a></p>`;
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
    rec.receipt = receiptHash(rec);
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
    rec.receipt = receiptHash(rec);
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
      rows = ops.map((op) => ({ at: op.created_at, type: op.type, tx: op.transaction_hash, ...classifyOp(op) }));
      summary = { total: ops.length, likely: rows.filter((r) => r.label === 'LIKELY_AGENT_PAYMENT').length, possible: rows.filter((r) => r.label === 'POSSIBLE_AGENT_PAYMENT').length, usdcVolume: +rows.reduce((a, r) => a + (r.amountUsdc || 0), 0).toFixed(2) };
    }
    const possible = summary.possible ?? rows.filter((r) => r.label === 'POSSIBLE_AGENT_PAYMENT').length;
    $('kpiScanned').textContent = summary.total;
    $('kpiLikely').textContent = summary.likely;
    $('kpiVolume').textContent = money(summary.usdcVolume);
    $('scanMeta').textContent = `${network} · scanned ${fmtTime(scannedAt)} · ${summary.total} operations · heuristic score /8, reasons on every row`;
    const shown = rows.filter((r) => r.label !== 'OTHER').sort((a, b) => b.score - a.score).slice(0, 20);
    $('scanOut').innerHTML = `
      <div class="scanSummary">
        <span class="sumChip likely"><b>${summary.likely}</b> likely agent payments</span>
        <span class="sumChip possible"><b>${possible}</b> possible</span>
        <span class="sumChip"><b>${summary.total}</b> operations scanned</span>
        <span class="sumChip"><b>${money(summary.usdcVolume)}</b> stablecoin volume in window</span>
      </div>` + (shown.length
      ? shown.map((r) => {
          const cls = r.label === 'LIKELY_AGENT_PAYMENT' ? 'likely' : 'possible';
          return `<div class="scanRow">
            <div class="scoreBadge ${cls}"><b>${r.score}/8</b><small>${cls.toUpperCase()}</small>
              <div class="scoreBar"><i style="width:${(r.score / 8) * 100}%"></i></div></div>
            <div class="scanMain">
              <div class="scanTitle">${esc(r.type.replaceAll('_', ' '))}${r.amountUsdc ? ` · <span class="amt">${money(r.amountUsdc)}</span>` : ''}</div>
              <div class="reasons">${r.reasons.map((x) => `<span class="reason">${esc(x)}</span>`).join('') || '<span class="reason">no strong signals</span>'}</div>
            </div>
            <div class="scanSide">${esc(fmtTime(r.at))}<br><code>${esc(shortTx(r.tx))}</code><br>
              <a href="https://stellar.expert/explorer/public/tx/${esc(r.tx)}" target="_blank" rel="noopener">mainnet explorer ↗</a></div>
          </div>`;
        }).join('')
      : '<div class="empty">No likely agent payments in this 500-operation window — that itself is the honest answer. Scan again in a minute; mainnet never sleeps.</div>');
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
      const res = await call('getEvents', { startLedger: Math.max(1, latest.sequence - 300), filters: [{ type: 'contract', contractIds: ['CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'] }], pagination: { limit: 8 } });
      j = { live: true, latestLedger: latest.sequence, protocolVersion: latest.protocolVersion, events: (res.events || []).map((ev) => ({ ledger: ev.ledger, at: ev.ledgerClosedAt, txHash: ev.txHash, event: 'transfer' })) };
    }
    $('rpcChip').textContent = 'LIVE · ledger #' + Number(j.latestLedger).toLocaleString();
    $('rpcChip').className = 'chip ok';
    out.innerHTML = `<p class="rpcMeta">Latest testnet ledger <b>#${esc(Number(j.latestLedger).toLocaleString())}</b> · protocol ${esc(j.protocolVersion)} · ${j.events.length} recent USDC contract events decoded</p>` +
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

load().then(() => { scan(); loadRpc(); });
