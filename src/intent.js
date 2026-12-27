// Payment Intent Attestation + counterfactual policy replay.
//
// Innovation surface: before an agent pays, Orbit Lens binds the whole
// intent (agent, payee, amount, asset, resource, expiry, nonce, evidence
// grade) into one deterministic id, explains the risk factor by factor,
// and replays the SAME intent under alternative policies so an operator
// sees the smallest policy change that would flip the decision — instead
// of a bare ALLOW/DENY. The binding is the security surface too: changing
// any bound field after attestation is a detectable mismatch, expiry is
// enforced, and a nonce can only attest once per registry.
//
// Honest scope: this is an off-chain attestation + simulation layer. It
// does not move USDC, does not replace the Soroban policy contract, and
// a hash binding is not a signature — whoever holds the intent can
// recompute it. Its value is tamper-evidence between the decision point
// and the settlement point, plus explainable counterfactuals.
import { createHash } from 'node:crypto';
import { evaluate, validatePolicyPatch, DEFAULT_POLICY } from './policy.js';

const ACCOUNT_RE = /^[GC][A-Z2-7]{55}$/;
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;
export const INTENT_VERSION = 'orbit-intent/v1';
export const MAX_INTENT_TTL_SEC = 3600;

function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  return '{' + Object.keys(v).sort()
    .map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}
export const sha256Hex = (s) => createHash('sha256').update(s).digest('hex');

// Validate + normalise an intent. Returns {intent} or {error}; every
// field that moves money or names a resource is required and bounded,
// so a malformed intent can never attest as a clean one.
export function normalizeIntent(raw, { now = Date.now() } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'intent must be an object' };
  }
  const agent = String(raw.agent || '').trim();
  const payee = String(raw.payee || '').trim();
  if (!ACCOUNT_RE.test(agent)) return { error: 'agent must be a Stellar G/C account' };
  if (!ACCOUNT_RE.test(payee)) return { error: 'payee must be a Stellar G/C account' };
  if (agent === payee) return { error: 'agent and payee must differ (self-payment)' };
  const amount = Number(raw.amountUsdc);
  if (raw.amountUsdc === null || typeof raw.amountUsdc === 'boolean'
    || !Number.isFinite(amount) || amount <= 0 || amount > 1_000_000) {
    return { error: 'amountUsdc must be a finite number in (0, 1000000]' };
  }
  // Stellar amounts carry 7 decimal places; more precision is a bug or
  // an attempt to make the bound amount differ from the settled amount.
  if (Math.abs(amount * 1e7 - Math.round(amount * 1e7)) > 1e-6) {
    return { error: 'amountUsdc exceeds Stellar 7-decimal precision' };
  }
  const host = String(raw.host || '').trim().toLowerCase();
  if (!HOST_RE.test(host)) return { error: 'host must be a valid hostname' };
  const resource = String(raw.resource || '').trim();
  if (!resource || resource.length > 512 || /[\s\u0000-\u001f]/.test(resource)) {
    return { error: 'resource must be a non-empty string <=512 chars, no whitespace/control' };
  }
  const nonce = String(raw.nonce || '').trim();
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(nonce)) {
    return { error: 'nonce must be 8..128 chars [A-Za-z0-9_-]' };
  }
  if (typeof raw.ttlSec === 'boolean') return { error: 'ttlSec must be an integer' };
  const ttlSec = raw.ttlSec === undefined ? 300 : Number(raw.ttlSec);
  if (!Number.isInteger(ttlSec) || ttlSec < 10 || ttlSec > MAX_INTENT_TTL_SEC) {
    return { error: `ttlSec must be an integer 10..${MAX_INTENT_TTL_SEC}` };
  }
  if (typeof raw.evidenceScore === 'boolean') {
    return { error: 'evidenceScore must be 0..100 or omitted' };
  }
  const evidenceScore = raw.evidenceScore === undefined ? null : Number(raw.evidenceScore);
  if (evidenceScore !== null
    && (!Number.isFinite(evidenceScore) || evidenceScore < 0 || evidenceScore > 100)) {
    return { error: 'evidenceScore must be 0..100 or omitted' };
  }
  const category = String(raw.category || 'api').trim().toLowerCase().slice(0, 64);
  if (!/^[a-z0-9_-]+$/.test(category)) return { error: 'category must be [a-z0-9_-]' };
  const issuedAt = new Date(now).toISOString();
  const expiresAt = new Date(now + ttlSec * 1000).toISOString();
  return {
    intent: {
      version: INTENT_VERSION, agent, payee,
      amountUsdc: +amount.toFixed(7), asset: 'USDC', network: 'stellar:pubnet',
      host, resource, category, nonce, evidenceScore, issuedAt, expiresAt,
    },
  };
}

export function intentId(intent) {
  return sha256Hex(canonical(intent));
}

// Explainable risk: every point is a named factor with its weight, so a
// judge/operator can disagree with a factor instead of trusting a score.
export function intentRisk(intent, { policy = DEFAULT_POLICY, spentToday = 0,
  payeeSeen = false, velocityLastHour = 0 } = {}) {
  const factors = [];
  const add = (name, points, detail) => factors.push({ name, points, detail });
  if (intent.evidenceScore === null) add('evidence-ungraded', 20, 'no evidence grade supplied');
  else if (intent.evidenceScore < 50) add('evidence-weak', 25, `evidence ${intent.evidenceScore}/100`);
  else if (intent.evidenceScore < 80) add('evidence-moderate', 10, `evidence ${intent.evidenceScore}/100`);
  else add('evidence-strong', 0, `evidence ${intent.evidenceScore}/100`);
  const perCall = Number(policy?.perCallCapUsdc) || 0;
  if (perCall > 0 && intent.amountUsdc > perCall) add('over-per-call-cap', 30, `${intent.amountUsdc} > cap ${perCall}`);
  else if (perCall > 0 && intent.amountUsdc > perCall * 0.8) add('near-per-call-cap', 10, `${intent.amountUsdc} within 20% of cap ${perCall}`);
  else add('within-per-call-cap', 0, `${intent.amountUsdc} USDC`);
  const daily = Number(policy?.dailyCapUsdc) || 0;
  if (daily > 0 && spentToday + intent.amountUsdc > daily) add('over-daily-cap', 30, `spent ${spentToday} + ${intent.amountUsdc} > ${daily}`);
  else add('within-daily-cap', 0, `spent ${spentToday} USDC today`);
  if (!payeeSeen) add('payee-first-seen', 15, 'payee not in observed catalog/history');
  else add('payee-known', 0, 'payee previously observed');
  if (velocityLastHour >= 20) add('velocity-high', 15, `${velocityLastHour} payments in last hour`);
  else if (velocityLastHour >= 5) add('velocity-elevated', 5, `${velocityLastHour} payments in last hour`);
  else add('velocity-normal', 0, `${velocityLastHour} payments in last hour`);
  const score = Math.min(100, factors.reduce((a, f) => a + f.points, 0));
  return {
    score, band: score >= 60 ? 'high' : score >= 30 ? 'medium' : 'low',
    factors,
    scope: 'explainable heuristic over supplied inputs; not a probability of fraud',
  };
}

const PRESETS = {
  strict: { perCallCapUsdc: 0.1, dailyCapUsdc: 1, approvalAboveUsdc: 0.05 },
  balanced: { perCallCapUsdc: 0.5, dailyCapUsdc: 5, approvalAboveUsdc: 0.25 },
  permissive: { perCallCapUsdc: 5, dailyCapUsdc: 50, approvalAboveUsdc: 2 },
};

// Replay one intent under the live policy + presets + caller variants.
// Each variant is validated through the same policy validator as the
// real firewall, so a counterfactual can never use an invalid policy.
export function counterfactual(intent, { policy = DEFAULT_POLICY, spentToday = 0,
  variants = {} } = {}) {
  const req = { host: intent.host, category: intent.category, amountUsdc: intent.amountUsdc };
  const run = (name, pol) => ({ name, ...evaluate(pol, spentToday, req),
    caps: { perCallCapUsdc: pol.perCallCapUsdc, dailyCapUsdc: pol.dailyCapUsdc,
      approvalAboveUsdc: pol.approvalAboveUsdc } });
  const rows = [run('current', policy)];
  for (const [name, patch] of Object.entries(PRESETS)) {
    const { policy: p, error } = validatePolicyPatch(
      { ...policy, allowlist: [...policy.allowlist] }, patch);
    if (!error) rows.push(run(name, p));
  }
  for (const [name, patch] of Object.entries(variants || {}).slice(0, 8)) {
    if (!/^[a-z0-9_-]{1,32}$/i.test(name)) continue;
    const { policy: p, error } = validatePolicyPatch(
      { ...policy, allowlist: [...policy.allowlist] }, patch || {});
    rows.push(error ? { name, decision: 'INVALID', reasons: [error] } : run(name, p));
  }
  // Smallest single change that flips the current decision, named
  // explicitly instead of leaving the operator to binary-search caps.
  const cur = rows[0];
  let flip = null;
  if (cur.decision === 'DENY' && cur.reasons.includes('per-call cap exceeded')) {
    flip = `raise perCallCapUsdc to at least ${intent.amountUsdc} (and dailyCapUsdc to at least ${+(spentToday + intent.amountUsdc).toFixed(7)})`;
  } else if (cur.decision === 'DENY' && cur.reasons.includes('host not allowlisted')) {
    flip = `allowlist host ${intent.host} after verifying the seller`;
  } else if (cur.decision === 'DENY' && cur.reasons.includes('daily cap exceeded')) {
    flip = `raise dailyCapUsdc to at least ${+(spentToday + intent.amountUsdc).toFixed(7)} or wait for the daily window`;
  } else if (cur.decision === 'NEEDS_APPROVAL') {
    flip = 'human approval, or raise approvalAboveUsdc (not recommended silently)';
  } else if (cur.decision === 'ALLOW') {
    flip = 'already allowed under current policy; strict preset shows the tighter alternative';
  }
  return { rows, smallestFlip: flip };
}

export function attestIntent(raw, opts = {}) {
  const { intent, error } = normalizeIntent(raw, opts);
  if (error) return { error };
  const policy = opts.policy || DEFAULT_POLICY;
  const decision = evaluate(policy, opts.spentToday || 0,
    { host: intent.host, category: intent.category, amountUsdc: intent.amountUsdc });
  return {
    intent, intentId: intentId(intent), decision,
    risk: intentRisk(intent, opts),
    counterfactual: counterfactual(intent, opts),
    binding: 'sha256 over canonical intent (agent,payee,amount,asset,network,host,resource,category,nonce,evidenceScore,issuedAt,expiresAt); any field change = different intentId',
    honestScope: 'off-chain attestation + policy simulation; does not move USDC and is not a signature',
  };
}

// Verify a presented intent still matches its attested id and window.
// A settlement path calls this immediately before paying: if the amount,
// payee, resource or expiry drifted since the decision, it fails closed.
export function verifyIntentBinding(intent, claimedId, { now = Date.now() } = {}) {
  if (!intent || typeof intent !== 'object') return { ok: false, reason: 'intent missing' };
  if (intent.version !== INTENT_VERSION) return { ok: false, reason: 'unknown intent version' };
  if (!/^[0-9a-f]{64}$/.test(String(claimedId || ''))) return { ok: false, reason: 'claimedId must be 64-hex' };
  const actual = intentId(intent);
  if (actual !== claimedId) return { ok: false, reason: 'binding mismatch: intent fields changed after attestation', actual };
  const exp = Date.parse(intent.expiresAt);
  if (!Number.isFinite(exp) || now > exp) return { ok: false, reason: 'intent expired' };
  const issued = Date.parse(intent.issuedAt);
  if (!Number.isFinite(issued) || issued > now + 60_000) return { ok: false, reason: 'intent issued in the future' };
  return { ok: true, intentId: actual };
}

// One-shot nonce registry (bounded): the same nonce+agent cannot attest
// twice, so a captured attestation cannot be replayed for a second pay.
export function createNonceRegistry({ max = 10000, initial = [] } = {}) {
  const seen = new Map();
  // Restore persisted claims (restart must not resurrect a nonce inside
  // its TTL). Only well-shaped, unexpired entries are restored.
  const bootNow = Date.now();
  for (const e of Array.isArray(initial) ? initial.slice(0, max) : []) {
    if (e && typeof e.key === 'string' && Number.isFinite(e.exp)
      && e.exp > bootNow && e.exp <= bootNow + (MAX_INTENT_TTL_SEC + 300) * 1000
      && /^[GC][A-Z2-7]{55}:[A-Za-z0-9_-]{8,128}$/.test(e.key)) {
      seen.set(e.key, e.exp);
    }
  }
  return {
    // Snapshot for persistence: [{key, exp}] unexpired only.
    entries(now = Date.now()) {
      return [...seen.entries()].filter(([, exp]) => exp > now)
        .map(([key, exp]) => ({ key, exp }));
    },
    claim(agent, nonce, expiresAt, now = Date.now()) {
      for (const [k, exp] of seen) if (exp < now) seen.delete(k);
      const key = `${agent}:${nonce}`;
      if (seen.has(key)) return false;
      if (seen.size >= max) return false; // fail closed, never evict live nonces
      seen.set(key, Date.parse(expiresAt) || now + 300_000);
      return true;
    },
    size: () => seen.size,
  };
}
