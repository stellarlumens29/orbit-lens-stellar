// Orbit Control Plane — the wallet-competitor answer, non-custodial.
//
// Veil / Stellar Policy Pay win on wallet completeness: passkey vault,
// per-agent limits, CCTP, Telegram alerts, explorer. Orbit Lens does not
// custody keys, so it answers with the control plane around any wallet:
// watch-only live portfolio + activity risk, multi-agent policies with
// velocity limits and a kill switch, policy backtesting against real
// indexed payments, alert payloads (Telegram/webhook), cross-chain USDC
// route planning with address validation, and an SDK snippet generator.
// Everything here is pure and unit-tested; network reads stay in server.mjs
// (fixed Horizon origins only) and the browser (public Horizon).

import { isValidStrKey } from './evidence.js';

export const AGENT_STATUSES = ['active', 'paused', 'killed'];
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;
export const STELLAR_ACCOUNT_RE = /^G[A-Z2-7]{55}$/;

export const DEFAULT_AGENTS = [
  { id: 'research-agent', name: 'Research agent', wallet: null, status: 'active',
    dailyCapUsdc: 5, perCallCapUsdc: 0.5, approvalAboveUsdc: 0.25,
    hourlyCapUsdc: 1.5, weeklyCapUsdc: 20, maxCallsPerHour: 60, maxCallsPerDay: 500,
    allowlist: ['api.weather.example', 'api.prices.example', 'api.translate.example'],
    denylist: [], blockedCategories: ['gambling', 'adult'],
    activeHoursUtc: null, expiresAt: null, minEvidenceScore: 0 },
  { id: 'trading-agent', name: 'Trading agent', wallet: null, status: 'paused',
    dailyCapUsdc: 2, perCallCapUsdc: 0.2, approvalAboveUsdc: 0.1,
    hourlyCapUsdc: 0.5, weeklyCapUsdc: 8, maxCallsPerHour: 30, maxCallsPerDay: 200,
    allowlist: ['api.prices.example'], denylist: [], blockedCategories: ['gambling', 'adult'],
    activeHoursUtc: [0, 23], expiresAt: null, minEvidenceScore: 60 },
];

const num = (v, lo, hi) => v !== null && v !== '' && typeof v !== 'boolean'
  && typeof v !== 'object' && Number.isFinite(Number(v)) && Number(v) >= lo && Number(v) <= hi;

// Validate + normalise one agent (create or full replace). Fail-closed:
// any inconsistent cap ordering is rejected, never silently widened.
export function validateAgent(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'agent must be an object' };
  const FIELDS = ['id','name','wallet','status','dailyCapUsdc','perCallCapUsdc','approvalAboveUsdc','hourlyCapUsdc','weeklyCapUsdc','maxCallsPerHour','maxCallsPerDay','allowlist','denylist','blockedCategories','activeHoursUtc','expiresAt','minEvidenceScore'];
  const a = {}; for (const k of FIELDS) if (k in input) a[k] = input[k]; // whitelist: unknown/secret-like fields never persisted
  if (typeof a.id !== 'string' || !ID_RE.test(a.id)) return { error: 'id must be lowercase slug (a-z, 0-9, -, max 40)' };
  if (a.name !== undefined && typeof a.name !== 'string') return { error: 'name must be a string' };
  a.name = String(a.name || a.id).trim().slice(0, 60);
  if (!a.name) return { error: 'name required' };
  if (a.wallet != null && a.wallet !== '' && (typeof a.wallet !== 'string'
    || !STELLAR_ACCOUNT_RE.test(a.wallet) || !isValidStrKey(a.wallet, [48]))) {
    return { error: 'wallet must be a checksum-valid Stellar G… public key or null (watch-only, never a secret)' };
  }
  a.wallet = a.wallet || null;
  // An unrecognised status must never silently become 'active': a typo'd
  // pause/kill that re-activates the agent is a fail-open.
  if (a.status === undefined) a.status = 'active';
  else if (!AGENT_STATUSES.includes(a.status)) return { error: 'status must be active, paused or killed' };
  for (const k of ['dailyCapUsdc', 'perCallCapUsdc', 'approvalAboveUsdc', 'hourlyCapUsdc', 'weeklyCapUsdc']) {
    if (!num(a[k], 0, 1_000_000)) return { error: `${k} must be a finite number 0..1000000` };
    a[k] = Number(a[k]);
  }
  for (const k of ['maxCallsPerHour', 'maxCallsPerDay']) {
    if (!num(a[k], 0, 1_000_000) || !Number.isInteger(Number(a[k]))) {
      return { error: `${k} must be an integer 0..1000000` };
    }
    a[k] = Number(a[k]);
  }
  if (a.approvalAboveUsdc > a.perCallCapUsdc) return { error: 'approvalAboveUsdc cannot exceed perCallCapUsdc' };
  // Cap semantics (one rule everywhere): 0 = deny-all, never unlimited.
  if (a.perCallCapUsdc > a.dailyCapUsdc) return { error: 'perCallCapUsdc cannot exceed dailyCapUsdc' };
  if (a.hourlyCapUsdc > a.dailyCapUsdc) return { error: 'hourlyCapUsdc cannot exceed dailyCapUsdc' };
  if (a.dailyCapUsdc > a.weeklyCapUsdc) return { error: 'dailyCapUsdc cannot exceed weeklyCapUsdc' };
  for (const k of ['allowlist', 'denylist', 'blockedCategories']) {
    const v = a[k] === undefined ? [] : a[k];
    if (!Array.isArray(v) || v.length > 200 || v.some((x) => typeof x !== 'string' || !x.trim() || x.length > 253)) {
      return { error: `${k} must be an array of up to 200 non-empty strings` };
    }
    a[k] = [...new Set(v.map((x) => x.trim().toLowerCase()))];
  }
  if (a.allowlist.some((h) => !HOST_RE.test(h)) || a.denylist.some((h) => !HOST_RE.test(h))) {
    return { error: 'allowlist/denylist entries must be valid hostnames' };
  }
  if (a.activeHoursUtc != null) {
    const h = a.activeHoursUtc;
    if (!Array.isArray(h) || h.length !== 2 || h.some((x) => !Number.isInteger(x) || x < 0 || x > 23)) {
      return { error: 'activeHoursUtc must be [startHour, endHour] 0..23 or null' };
    }
  } else a.activeHoursUtc = null;
  if (a.expiresAt != null && (typeof a.expiresAt !== 'string' || Number.isNaN(Date.parse(a.expiresAt)))) return { error: 'expiresAt must be ISO date or null' };
  a.expiresAt = a.expiresAt || null;
  if (!num(a.minEvidenceScore ?? 0, 0, 100)) return { error: 'minEvidenceScore must be 0..100' };
  a.minEvidenceScore = Number(a.minEvidenceScore ?? 0);
  return { agent: a };
}

// Extended policy evaluation: kill switch / pause, expiry, active hours,
// denylist, velocity (hourly + weekly spend, call counts), evidence floor.
// usage = { spentHour, spentToday, spentWeek, callsHour, callsToday }
export function evaluateAgent(agent, usage = {}, req = {}, now = new Date()) {
  const reasons = [];
  const capsOk = agent && ['dailyCapUsdc', 'perCallCapUsdc', 'approvalAboveUsdc',
    'hourlyCapUsdc', 'weeklyCapUsdc', 'maxCallsPerHour', 'maxCallsPerDay']
    .every((k) => num(agent[k], 0, 1_000_000));
  if (!capsOk) return { decision: 'DENY', reasons: ['invalid agent policy (fail closed)'] };
  for (const k of ['spentHour', 'spentToday', 'spentWeek', 'callsHour', 'callsToday']) {
    const v = usage?.[k];
    // Strict numbers: null/true/'5' coerced by Number() would
    // under-report velocity (null -> 0 spent) and clear caps.
    if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) {
      return { decision: 'DENY', reasons: ['invalid usage figure (fail closed)'] };
    }
  }
  // Crafted expiry/active-hours/evidence-floor must fail closed:
  // Date.parse('junk') is NaN and now > NaN is false (never expires),
  // a NaN floor compares false against every score.
  if (agent?.expiresAt != null
    && (typeof agent.expiresAt !== 'string' || Number.isNaN(Date.parse(agent.expiresAt)))) {
    return { decision: 'DENY', reasons: ['invalid agent expiry (fail closed)'] };
  }
  if (agent?.activeHoursUtc != null
    && (!Array.isArray(agent.activeHoursUtc) || agent.activeHoursUtc.length !== 2
      || agent.activeHoursUtc.some((x) => !Number.isInteger(x) || x < 0 || x > 23))) {
    return { decision: 'DENY', reasons: ['invalid active hours (fail closed)'] };
  }
  if (agent?.minEvidenceScore !== undefined
    && (typeof agent.minEvidenceScore !== 'number'
      || !Number.isFinite(agent.minEvidenceScore)
      || agent.minEvidenceScore < 0 || agent.minEvidenceScore > 100)) {
    return { decision: 'DENY', reasons: ['invalid evidence floor (fail closed)'] };
  }
  // Crafted agent shapes must fail closed, never substring-match:
  // allowlist as a bare string would .includes() a shorter host, an
  // unknown status would fall through to active, a >100 evidence
  // score would clear any floor.
  if (!AGENT_STATUSES.includes(agent?.status)) return { decision: 'DENY', reasons: ['invalid agent status (fail closed)'] };
  const listOk = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');
  if ((agent.allowlist !== null && !listOk(agent.allowlist))
    || !listOk(agent.denylist ?? []) || !listOk(agent.blockedCategories ?? [])) {
    return { decision: 'DENY', reasons: ['invalid agent policy lists (fail closed)'] };
  }
  if (req.evidenceScore !== undefined && req.evidenceScore !== null
    && (typeof req.evidenceScore !== 'number' || !Number.isFinite(req.evidenceScore)
      || req.evidenceScore < 0 || req.evidenceScore > 100)) {
    return { decision: 'DENY', reasons: ['invalid evidence score (fail closed)'] };
  }
  if (typeof req.amountUsdc !== 'number') return { decision: 'DENY', reasons: ['invalid amount'] };
  const amount = Number(req.amountUsdc);
  if (!Number.isFinite(amount) || amount <= 0) return { decision: 'DENY', reasons: ['invalid amount'] };
  if (agent.status === 'killed') reasons.push('kill switch engaged');
  else if (agent.status === 'paused') reasons.push('agent paused');
  if (agent.expiresAt && now.getTime() > Date.parse(agent.expiresAt)) reasons.push('agent policy expired');
  if (agent.activeHoursUtc) {
    const [s, e] = agent.activeHoursUtc; const h = now.getUTCHours();
    const inside = s <= e ? (h >= s && h <= e) : (h >= s || h <= e);
    if (!inside) reasons.push(`outside active hours ${s}:00-${e}:59 UTC`);
  }
  const host = String(req.host || '').trim().toLowerCase();
  const normList = (v) => (v || []).map((x) => x.trim().toLowerCase());
  if (normList(agent.denylist).includes(host)) reasons.push('host denylisted');
  // Empty allowlist = deny-all (same rule as src/policy.js). Only an
  // explicit null (backtest replay, where rows have payees not hosts)
  // skips the host check.
  if (agent.allowlist !== null && !normList(agent.allowlist).includes(host)) reasons.push('host not allowlisted');
  if (normList(agent.blockedCategories).includes(String(req.category || '').trim().toLowerCase())) reasons.push('category blocked');
  const stroops = (v, ceil) => (ceil ? Math.ceil(v * 1e7 - 1e-6) : Math.floor(v * 1e7 + 1e-6));
  const amtS = stroops(amount, true);
  if (amtS > stroops(agent.perCallCapUsdc, false)) reasons.push('per-call cap exceeded');
  const u = (v) => (v === undefined ? 0 : Number(v));
  if (stroops(u(usage.spentHour), true) + amtS > stroops(agent.hourlyCapUsdc, false)) reasons.push('hourly velocity cap exceeded');
  if (stroops(u(usage.spentToday), true) + amtS > stroops(agent.dailyCapUsdc, false)) reasons.push('daily cap exceeded');
  if (stroops(u(usage.spentWeek), true) + amtS > stroops(agent.weeklyCapUsdc, false)) reasons.push('weekly cap exceeded');
  if (u(usage.callsHour) + 1 > agent.maxCallsPerHour) reasons.push('hourly call limit exceeded');
  if (u(usage.callsToday) + 1 > agent.maxCallsPerDay) reasons.push('daily call limit exceeded');
  if (agent.minEvidenceScore > 0) {
    const ev = Number(req.evidenceScore);
    if (!Number.isFinite(ev)) reasons.push(`merchant evidence missing, floor ${agent.minEvidenceScore} required (fail closed)`);
    else if (ev < agent.minEvidenceScore) reasons.push(`merchant evidence ${ev}/100 below floor ${agent.minEvidenceScore}`);
  }
  if (reasons.length) return { decision: 'DENY', reasons };
  if (amtS > stroops(agent.approvalAboveUsdc, false)) return { decision: 'NEEDS_APPROVAL', reasons: ['above approval threshold'] };
  return { decision: 'ALLOW', reasons: ['within policy'] };
}

// Usage windows from the decision ledger for one agent (or all when id null).
export function usageFromLedger(ledger, agentId, now = new Date()) {
  const t = now.getTime();
  const day = now.toISOString().slice(0, 10);
  const u = { spentHour: 0, spentToday: 0, spentWeek: 0, callsHour: 0, callsToday: 0 };
  for (const x of ledger || []) {
    if (agentId && x.agentId && x.agentId !== agentId) continue;
    if (x.decision !== 'ALLOW' && x.decision !== 'APPROVED') continue;
    const at = Date.parse(x.at || ''); if (Number.isNaN(at)) continue;
    const amt = Number(x.amountUsdc);
    if (!Number.isFinite(amt) || amt <= 0 || amt > 1_000_000) continue;
    const micro = Math.ceil(amt * 1e6 - 1e-9); // ceil: sub-micro spend still counts
    // Future-dated rows (beyond clock skew) must not occupy the rolling
    // hour/week windows forever.
    const notFuture = at <= t + 5 * 60e3;
    if (notFuture && at > t - 3600e3) { u.spentHour += micro; u.callsHour++; }
    if (String(x.at).slice(0, 10) === day) { u.spentToday += micro; u.callsToday++; }
    if (notFuture && at > t - 7 * 24 * 3600e3) u.spentWeek += micro;
  }
  for (const k of ['spentHour', 'spentToday', 'spentWeek']) u[k] = u[k] / 1e6;
  return u;
}

// Merge two usage readings (ledger-derived + persistent aggregate floor)
// taking the max per field: neither source may under-report velocity.
export function mergeUsage(a = {}, b = {}) {
  const u = {};
  for (const k of ['spentHour', 'spentToday', 'spentWeek', 'callsHour', 'callsToday']) {
    u[k] = Math.max(Number(a?.[k]) || 0, Number(b?.[k]) || 0);
  }
  return u;
}

// Backtest: replay real indexed payments (or any rows with at/amountUsdc)
// through an agent policy in time order. Answers "what would this policy
// have blocked?" before it ever guards real money.
export function backtest(agent, rows) {
  const sorted = [...(rows || [])]
    .filter((r) => r && Number.isFinite(Number(r.amountUsdc)) && Number(r.amountUsdc) > 0 && !Number.isNaN(Date.parse(r.at)))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const ledger = [];
  const out = { total: sorted.length, allow: 0, needsApproval: 0, deny: 0,
    allowedVolumeUsdc: 0, blockedVolumeUsdc: 0, approvalVolumeUsdc: 0, denyReasons: {} };
  for (const r of sorted) {
    const at = new Date(r.at);
    const usage = usageFromLedger(ledger, agent.id, at);
    // Backtest rows are on-chain payees, not demo hosts: allowlist is about
    // API hosts, so replay checks caps/velocity/evidence, labelled as such.
    const v = evaluateAgent({ ...agent, status: 'active', allowlist: null, denylist: [], activeHoursUtc: null, expiresAt: null },
      usage, { amountUsdc: Number(r.amountUsdc), category: r.category || 'data',
        evidenceScore: Number.isFinite(r.evidenceScore) ? r.evidenceScore : undefined }, at);
    const micro = Math.round(Number(r.amountUsdc) * 1e6);
    if (v.decision === 'ALLOW') { out.allow++; out.allowedVolumeUsdc += micro;
      ledger.push({ at: r.at, amountUsdc: Number(r.amountUsdc), decision: 'ALLOW', agentId: agent.id }); }
    else if (v.decision === 'NEEDS_APPROVAL') { out.needsApproval++; out.approvalVolumeUsdc += micro;
      ledger.push({ at: r.at, amountUsdc: Number(r.amountUsdc), decision: 'APPROVED', agentId: agent.id }); }
    else { out.deny++; out.blockedVolumeUsdc += micro;
      for (const reason of v.reasons) out.denyReasons[reason] = (out.denyReasons[reason] || 0) + 1; }
  }
  for (const k of ['allowedVolumeUsdc', 'blockedVolumeUsdc', 'approvalVolumeUsdc']) out[k] = out[k] / 1e6;
  out.note = 'Replay checks caps, velocity and evidence floor against real indexed payments; host allowlist, status, active hours and expiry are not replayed (on-chain rows have payees, not API hosts). Approvals are counted as approved.';
  return out;
}

// Watch-only wallet risk from Horizon activity rows (payments out).
// Transparent factors, score is a triage signal — not a credit score.
const USDC_ISSUERS = {
  mainnet: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
  testnet: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
};
export function walletRisk(payments, balances = [], network = null) {
  const outs = (payments || []).filter((p) => p && p.direction === 'out'
    && Number.isFinite(Number(p.amount)) && Number(p.amount) > 0);
  const factors = [];
  let score = 0;
  const totalOut = outs.reduce((a, p) => a + Number(p.amount), 0);
  const byDest = new Map();
  for (const p of outs) byDest.set(p.counterparty || '?', (byDest.get(p.counterparty || '?') || 0) + Number(p.amount));
  const topShare = totalOut > 0 ? Math.max(...byDest.values()) / totalOut : 0;
  if (topShare > 0.8 && outs.length >= 3) { score += 25; factors.push(`counterparty concentration ${(topShare * 100).toFixed(0)}% to one destination`); }
  else if (topShare > 0.5 && outs.length >= 3) { score += 12; factors.push(`counterparty concentration ${(topShare * 100).toFixed(0)}%`); }
  const now = Date.now();
  const lastHour = outs.filter((p) => Date.parse(p.at) > now - 3600e3).length;
  if (lastHour >= 20) { score += 25; factors.push(`${lastHour} outgoing payments in the last hour (velocity)`); }
  else if (lastHour >= 8) { score += 12; factors.push(`${lastHour} outgoing payments in the last hour`); }
  const amounts = outs.map((p) => Number(p.amount)).sort((a, b) => a - b);
  const median = amounts.length ? amounts[Math.floor(amounts.length / 2)] : 0;
  const max = amounts.length ? amounts[amounts.length - 1] : 0;
  if (median > 0 && max > median * 50) { score += 20; factors.push(`largest payment ${max} is >50x the median ${median} (outlier)`); }
  const uniqueDest = byDest.size;
  if (outs.length >= 10 && uniqueDest / outs.length > 0.9) { score += 15; factors.push('almost every payment goes to a brand-new destination'); }
  // Issuer-verified only: anyone can issue a worthless asset coded USDC.
  const issuers = network && USDC_ISSUERS[network] ? [USDC_ISSUERS[network]]
    : Object.values(USDC_ISSUERS);
  const hasUsdc = (balances || []).some((b) => b.asset_code === 'USDC'
    && issuers.includes(b.asset_issuer) && Number(b.balance) > 0);
  if (!hasUsdc) { score += 5; factors.push('no USDC balance/trustline funded — x402 exact cannot settle from this wallet yet'); }
  if (!outs.length) factors.push('no outgoing payments in the sampled window');
  score = Math.min(100, score);
  return { score, level: score >= 60 ? 'high' : score >= 30 ? 'medium' : 'low',
    factors, sampledOut: outs.length, totalOut: +totalOut.toFixed(7),
    uniqueDestinations: uniqueDest, topCounterpartySharePct: +(topShare * 100).toFixed(1),
    medianOut: median, maxOut: max, hasUsdc };
}

// Cross-chain USDC route planner (CCTP-aware, honest: planning + address
// validation only — Orbit Lens never bridges or custodies funds).
export const CHAINS = {
  stellar: { label: 'Stellar', cctp: true, re: STELLAR_ACCOUNT_RE, hint: 'G… 56 chars' },
  ethereum: { label: 'Ethereum', cctp: true, re: /^0x[0-9a-fA-F]{40}$/, hint: '0x… 42 chars' },
  base: { label: 'Base', cctp: true, re: /^0x[0-9a-fA-F]{40}$/, hint: '0x… 42 chars' },
  arbitrum: { label: 'Arbitrum', cctp: true, re: /^0x[0-9a-fA-F]{40}$/, hint: '0x… 42 chars' },
  solana: { label: 'Solana', cctp: true, re: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/, hint: 'base58 32-44 chars' },
};
export function planRoute({ from = 'stellar', to = 'base', amountUsdc, destination } = {}) {
  const f = Object.hasOwn(CHAINS, from) ? CHAINS[from] : null;
  const t = Object.hasOwn(CHAINS, to) ? CHAINS[to] : null;
  if (!f || !t) return { error: 'unknown chain; supported: ' + Object.keys(CHAINS).join(', ') };
  if (from === to) return { error: 'from and to must differ' };
  if (amountUsdc === null || amountUsdc === '' || typeof amountUsdc === 'boolean') {
    return { error: 'amountUsdc must be 0..1000000' };
  }
  const amt = Number(amountUsdc);
  if (!Number.isFinite(amt) || amt <= 0 || amt > 1_000_000) return { error: 'amountUsdc must be 0..1000000' };
  const dest = String(destination || '').trim().slice(0, 128);
  // Format alone is not validity: a Stellar address with a bad
  // checksum or the EVM zero address would burn funds to nowhere.
  const destValid = dest ? (t.re.test(dest)
    && (to !== 'stellar' || isValidStrKey(dest, [48]))
    && !/^0x0{40}$/i.test(dest)) : null;
  return {
    from, to, amountUsdc: amt, asset: 'USDC', rail: 'Circle CCTP (burn-and-mint)',
    destination: dest || null, destinationValid: destValid,
    destinationHint: t.hint,
    steps: [
      `Confirm ${amt} USDC is available on ${f.label} (check the watch-only wallet panel)`,
      `Burn USDC on ${f.label} via CCTP with mint recipient = destination on ${t.label}`,
      'Wait for Circle attestation (typically minutes; never reuse an attestation)',
      `Mint native USDC on ${t.label} and verify the destination balance before the agent spends`,
      'Record the burn + mint tx hashes as an Orbit receipt so the route is auditable',
    ],
    warnings: [
      ...(dest && !destValid ? [`destination does not match ${t.label} address format (${t.hint}) — do not burn`] : []),
      'Orbit Lens plans and validates only; it never bridges, custodies or signs. Execute in your own wallet/bridge UI.',
      'CCTP availability and fees change — verify on Circle docs before moving real funds.',
    ],
  };
}

// Alert payloads: exactly what a Telegram bot / webhook would receive.
// No bot token is ever collected or stored by Orbit Lens.
export function alertPayload(event = {}, channel = 'telegram') {
  if (!event || typeof event !== 'object') event = {};
  if (!Array.isArray(event.reasons)) event = { ...event, reasons: [] };
  const decision = String(event.decision || 'DENY').toUpperCase().slice(0, 32);
  const line = `Orbit Lens ${decision}: ${event.api || 'agent payment'} ${event.amountUsdc ?? ''} USDC`
    + `${event.agentId ? ' · agent ' + event.agentId : ''}`
    + `${event.reasons?.length ? ' · ' + event.reasons.join(', ') : ''}`
    + `${event.receipt ? ' · receipt ' + event.receipt : ''}`;
  if (channel === 'webhook') {
    return { channel, contentType: 'application/json',
      body: { source: 'orbit-lens', type: 'guard.decision', decision,
        api: event.api || null, host: event.host || null,
        amountUsdc: event.amountUsdc ?? null, agentId: event.agentId || null,
        reasons: event.reasons || [], receipt: event.receipt || null,
        at: event.at || new Date().toISOString() } };
  }
  return { channel: 'telegram', method: 'sendMessage',
    body: { chat_id: '<your-chat-id>', text: line, disable_web_page_preview: true },
    note: 'Send with your own bot token from your own server: POST https://api.telegram.org/bot<TOKEN>/sendMessage — Orbit Lens never sees the token.' };
}

// Copy-paste SDK snippet that wires this agent policy into an x402 client.
export function sdkSnippet(agent) {
  // Generated code: interpolate only validated literals, never raw
  // agent fields (a crafted id with a quote would inject into the
  // snippet an operator copy-pastes).
  const safeId = /^[a-z0-9][a-z0-9-]{0,39}$/.test(String(agent?.id || '')) ? agent.id : 'agent';
  const safeNum = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  agent = { ...agent, id: safeId, approvalAboveUsdc: safeNum(agent?.approvalAboveUsdc),
    perCallCapUsdc: safeNum(agent?.perCallCapUsdc), hourlyCapUsdc: safeNum(agent?.hourlyCapUsdc),
    dailyCapUsdc: safeNum(agent?.dailyCapUsdc) };
  return `// Orbit Guard client for agent "${agent.id}" — generated by Orbit Lens.
// Check policy BEFORE signing any x402 payment; fail closed on error.
const ORBIT = process.env.ORBIT_URL || 'http://127.0.0.1:4177';
export async function guardBeforePay({ host, category, amountUsdc, evidenceScore }) {
  const r = await fetch(ORBIT + '/api/control/evaluate', {
    method: 'POST', headers: { 'content-type': 'application/json',
      ...(process.env.ORBIT_TOKEN ? { authorization: 'Bearer ' + process.env.ORBIT_TOKEN } : {}) },
    body: JSON.stringify({ agentId: '${agent.id}', host, category, amountUsdc, evidenceScore, reserve: true }),
  });
  if (!r.ok) throw new Error('Orbit Guard unreachable — refusing to pay (fail closed)');
  const v = await r.json();
  if (v.decision === 'DENY') throw new Error('Orbit Guard denied: ' + v.reasons.join(', '));
  if (v.decision === 'NEEDS_APPROVAL') throw new Error('Orbit Guard: human approval required above ${agent.approvalAboveUsdc} USDC');
  return v; // ALLOW: caps ${agent.perCallCapUsdc}/call, ${agent.hourlyCapUsdc}/hour, ${agent.dailyCapUsdc}/day, kill switch respected
}`;
}
