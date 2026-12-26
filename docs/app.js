// Orbit Lens dashboard. Two modes, honestly labelled in the UI:
//  - server mode (npm start): /api/*, allowed payments settle for real on
//    Stellar testnet when a local key exists.
//  - static mode (GitHub Pages): Horizon scan + policy gate run client-side,
//    settlement proof is read from proof.json.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => '$' + (Math.abs(Number(n || 0)) > 0 && Math.abs(Number(n || 0)) < 0.01 ? Number(n).toFixed(4) : Number(n || 0).toFixed(2));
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
const KNOWN_STABLE_ISSUERS = {
  USDC: [
    'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
    'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
  ],
};
const STABLE_CODES = ['USDC', 'EURC', 'USDT0', 'USDE', 'MGUSD', 'YLDS', 'PYUSD'];
const code = (c) => (c || '').toUpperCase();
const isStableCode = (c) => STABLE_CODES.includes(code(c));
const isKnownStable = (c, issuer) =>
  (KNOWN_STABLE_ISSUERS[code(c)] || []).includes(issuer || '');

function assetParts(asset) {
  const [c, issuer] = String(asset || '').split(':');
  return { code: c, issuer };
}

function classifyOp(op) {
  const reasons = [];
  let score = 0;
  const changes = op.asset_balance_changes || [];
  const knownChanges = changes.filter((c) => isKnownStable(c.asset_code, c.asset_issuer));
  const codeOnlyChanges = changes.filter(
    (c) => isStableCode(c.asset_code) && !isKnownStable(c.asset_code, c.asset_issuer),
  );

  const classicKnown = [];
  const classicCodeOnly = [];
  const pushClassic = (c, issuer, amount) => {
    if (isKnownStable(c, issuer)) classicKnown.push(amount);
    else if (isStableCode(c)) classicCodeOnly.push(amount);
  };
  if (op.type === 'payment') pushClassic(op.asset_code, op.asset_issuer, op.amount);
  if (op.type === 'path_payment_strict_receive' || op.type === 'path_payment_strict_send') {
    pushClassic(op.asset_code, op.asset_issuer, op.amount);
    pushClassic(op.source_asset_code, op.source_asset_issuer, op.source_amount);
    if (classicKnown.length) { score += 1; reasons.push('path payment into issuer-verified stablecoin'); }
  }
  if (op.type === 'create_claimable_balance') {
    const a = assetParts(op.asset);
    pushClassic(a.code, a.issuer, op.amount);
    if (classicKnown.length) { score += 1; reasons.push('claimable balance in issuer-verified stablecoin'); }
  }

  const knownAmounts = [...knownChanges.map((c) => c.amount), ...classicKnown]
    .map((a) => Math.abs(parseFloat(a || '0'))).filter(Boolean);
  const codeOnlyAmounts = [...codeOnlyChanges.map((c) => c.amount), ...classicCodeOnly]
    .map((a) => Math.abs(parseFloat(a || '0'))).filter(Boolean);

  if (knownAmounts.length) { score += 4; reasons.push('issuer-verified stablecoin moved'); }
  else if (codeOnlyAmounts.length) {
    score += 1; reasons.push('stablecoin code moved but issuer unverified (spoofable)');
  }

  if (op.type === 'invoke_host_function' && knownAmounts.length) {
    score += 2; reasons.push('Soroban invoke settling issuer-verified stablecoin (SEP-41 shape)');
  }
  if (op.type === 'claim_claimable_balance' && knownAmounts.length) {
    score += 1; reasons.push('claimable stablecoin balance claimed');
  }
  if (op.type === 'payment' && knownAmounts.length) {
    score += 1; reasons.push('classic stablecoin payment');
  }

  const amt = knownAmounts.length ? Math.max(...knownAmounts)
    : codeOnlyAmounts.length ? Math.max(...codeOnlyAmounts) : 0;
  if (knownAmounts.length && amt > 0 && amt <= 1) { score += 2; reasons.push('micropayment <= $1'); }
  else if (knownAmounts.length && amt > 1 && amt <= 25) { score += 1; reasons.push('small payment <= $25'); }
  else if (amt > 1000) { score -= 2; reasons.push('treasury-size move > $1000 (not agent-like)'); }

  score = Math.max(0, Math.min(10, score));
  const label = score >= 7 ? 'LIKELY_AGENT_PAYMENT'
    : score >= 5 ? 'POSSIBLE_AGENT_PAYMENT' : 'OTHER';
  const confidence = label === 'LIKELY_AGENT_PAYMENT' ? 'high'
    : label === 'POSSIBLE_AGENT_PAYMENT' ? 'medium' : 'low';
  return { score, maxScore: 10, label, confidence, reasons, amountUsdc: amt || null };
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
      rows = ops.map((op) => ({ at: op.created_at, type: op.type, tx: op.transaction_hash, ...classifyOp(op) }));
      summary = { total: ops.length, likely: rows.filter((r) => r.label === 'LIKELY_AGENT_PAYMENT').length, possible: rows.filter((r) => r.label === 'POSSIBLE_AGENT_PAYMENT').length, usdcVolume: +rows.filter((r) => r.label === 'LIKELY_AGENT_PAYMENT').reduce((a, r) => a + (r.amountUsdc || 0), 0).toFixed(4) };
    }
    const possible = summary.possible ?? rows.filter((r) => r.label === 'POSSIBLE_AGENT_PAYMENT').length;
    $('kpiScanned').textContent = summary.total;
    $('kpiLikely').textContent = summary.likely;
    $('kpiVolume').textContent = money(summary.usdcVolume);
    $('scanMeta').textContent = `${network} · scanned ${fmtTime(scannedAt)} · ${summary.total} operations · heuristic score /10, issuer-verified, reasons on every row`;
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
            <div class="scoreBadge ${cls}"><b>${r.score}/10</b><small>${cls.toUpperCase()}</small>
              <div class="scoreBar"><i style="width:${(r.score / 10) * 100}%"></i></div></div>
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



// --- persistent indexer + live catalog ---
// Server mode reads /api/indexer (index persisted on disk, auto-syncing).
// Static mode runs the same indexer in the browser against free public
// Horizon and persists cursor + rows in localStorage, so the hosted page
// also accumulates real history instead of forgetting every scan.
const IDX_KEY = 'orbit-index-v1';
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
    payee: extractPayee(op), score: c.score, label: c.label,
    amountUsdc: c.amountUsdc, reasons: c.reasons };
}
function buildCatalog(rows) {
  const byPayee = new Map();
  for (const r of rows) {
    if (r.label === 'OTHER' || !r.payee || r.payee === r.source) continue;
    let e = byPayee.get(r.payee);
    if (!e) { e = { payee: r.payee, payments: 0, likely: 0, possible: 0, volumeMicro: 0,
      amounts: [], payers: new Set(), scoreSum: 0, firstSeen: r.at, lastSeen: r.at, sampleTx: r.tx };
      byPayee.set(r.payee, e); }
    e.payments++;
    if (r.label === 'LIKELY_AGENT_PAYMENT') e.likely++; else e.possible++;
    // Median/volume are likely-only: a possible swap leg must not skew the price hint.
    if (r.amountUsdc && r.label === 'LIKELY_AGENT_PAYMENT') { e.volumeMicro += Math.round(r.amountUsdc * 1e6); e.amounts.push(r.amountUsdc); }
    if (r.source) e.payers.add(r.source);
    e.scoreSum += r.score;
    if (r.at < e.firstSeen) e.firstSeen = r.at;
    if (r.at > e.lastSeen) { e.lastSeen = r.at; e.sampleTx = r.tx; }
  }
  const median = (xs) => { const a = [...xs].sort((x, y) => x - y); const m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };
  return [...byPayee.values()].filter((e) => e.likely > 0).map((e) => ({
    payee: e.payee, payments: e.payments, likely: e.likely, possible: e.possible,
    volumeUsdc: +(e.volumeMicro / 1e6).toFixed(4),
    medianUsdc: e.amounts.length ? +median(e.amounts).toFixed(4) : null,
    uniquePayers: e.payers.size, avgScore: +(e.scoreSum / e.payments).toFixed(1),
    firstSeen: e.firstSeen, lastSeen: e.lastSeen, sampleTx: e.sampleTx,
  })).sort((a, b) => b.likely - a.likely || b.payments - a.payments || b.volumeUsdc - a.volumeUsdc);
}
function idxLoadLocal() {
  try {
    const j = JSON.parse(localStorage.getItem(IDX_KEY) || 'null');
    if (j && Array.isArray(j.rows)) return j;
  } catch { /* corrupted local index starts fresh */ }
  return { cursor: null, backfillCursor: null, seenTotal: 0, lastSyncAt: null, rows: [] };
}
function idxSnapshotLocal(d) {
  const catalog = buildCatalog(d.rows);
  const likely = d.rows.filter((r) => r.label === 'LIKELY_AGENT_PAYMENT');
  return {
    stats: { network: 'mainnet', horizon: 'https://horizon.stellar.org',
      indexedTotal: d.seenTotal, retained: d.rows.length, likely: likely.length,
      possible: d.rows.filter((r) => r.label === 'POSSIBLE_AGENT_PAYMENT').length,
      likelyVolumeUsdc: likely.reduce((a, r) => a + Math.round((r.amountUsdc || 0) * 1e6), 0) / 1e6,
      catalogSize: catalog.length, cursor: d.cursor,
      newestAt: d.rows[0]?.at || null, oldestAt: d.rows[d.rows.length - 1]?.at || null,
      lastSyncAt: d.lastSyncAt, persistent: true },
    catalog: catalog.slice(0, 50),
    recent: d.rows.filter((r) => r.label !== 'OTHER').slice(0, 50),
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
  d.lastSyncAt = new Date().toISOString();
  try { localStorage.setItem(IDX_KEY, JSON.stringify(d)); } catch { /* quota: keep in-memory */ }
  return { ...idxSnapshotLocal(d), added };
}
function renderIndexer(snap) {
  const st = snap.stats;
  $('idxMeta').textContent = `${st.network} · ${st.horizon} · cursor ${st.cursor || '—'}`
    + ` · last sync ${st.lastSyncAt ? fmtTime(st.lastSyncAt) : 'never'}`
    + ` · window ${st.oldestAt ? fmtTime(st.oldestAt) : '—'} → ${st.newestAt ? fmtTime(st.newestAt) : '—'}`
    + (SERVER ? ' · persisted on disk, auto-syncing' : ' · persisted in your browser');
  const lo=$('loopObserve'); if(lo) lo.textContent=Number(st.indexedTotal).toLocaleString()+' ops indexed · '+st.catalogSize+' catalog payees';
  $('idxStats').innerHTML = `<div class="scanSummary">
    <span class="sumChip"><b>${Number(st.indexedTotal).toLocaleString()}</b> operations indexed</span>
    <span class="sumChip likely"><b>${st.likely}</b> likely agent payments</span>
    <span class="sumChip possible"><b>${st.possible}</b> possible</span>
    <span class="sumChip"><b>${st.catalogSize}</b> catalog payees</span>
    <span class="sumChip"><b>${money(st.likelyVolumeUsdc)}</b> likely volume indexed</span>
  </div>`;
  $('idxCatalog').innerHTML = snap.catalog.length ? snap.catalog.slice(0, 9).map((c) => `
    <div class="idxCard">
      <span class="idxPayee">${esc(c.payee)}</span>
      <div class="idxPrice">${c.medianUsdc != null ? money(c.medianUsdc) : '—'} <small>median payment</small></div>
      <div class="idxMeta"><b>${c.likely}</b> likely · ${c.payments} payments · ${money(c.volumeUsdc)} likely volume<br>
      ${c.uniquePayers} unique payer${c.uniquePayers === 1 ? '' : 's'} · avg score ${c.avgScore}/10<br>
      last seen ${esc(fmtTime(c.lastSeen))}</div>
      <a href="https://stellar.expert/explorer/public/tx/${esc(c.sampleTx)}" target="_blank" rel="noopener">verify sample tx ↗</a>
    </div>`).join('')
    : '<div class="empty">No likely agent payments indexed yet — sync again or backfill older history.</div>';
  $('idxRecent').innerHTML = snap.recent.length ? snap.recent.slice(0, 8).map((r) => `
    <div class="idxRecentRow">
      <span class="scoreBadge ${r.label === 'LIKELY_AGENT_PAYMENT' ? 'likely' : 'possible'}"><b>${r.score}/10</b></span>
      <span class="grow"><b>${esc(r.type.replaceAll('_', ' '))}${r.amountUsdc ? ' · ' + money(r.amountUsdc) : ''}</b>
      ${r.payee ? ' → <code>' + esc(r.payee.slice(0, 10)) + '…' + esc(r.payee.slice(-6)) + '</code>' : ''}
      <br>${esc((r.reasons || []).join(' · '))}</span>
      <span>${esc(fmtTime(r.at))}<br><a href="https://stellar.expert/explorer/public/tx/${esc(r.tx)}" target="_blank" rel="noopener">tx ${esc(shortTx(r.tx))} ↗</a></span>
    </div>`).join('')
    : '<div class="empty">Nothing scored yet in the indexed window.</div>';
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
