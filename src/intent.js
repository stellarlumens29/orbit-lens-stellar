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
import { evaluateAgent } from './control.js';
import { isValidStrKey, KNOWN_SAC_CONTRACTS } from './evidence.js';

const ACCOUNT_RE = /^[GC][A-Z2-7]{55}$/;
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
// Resource must belong to the bound host: an absolute path (never
// protocol-relative //host or /\host, which browsers resolve to a
// foreign origin), or an http(s) URL on exactly `host` with no
// embedded credentials. Shared by normalizeIntent and the shape
// re-validation in verifyIntentBinding — a self-computed id over a
// foreign resource must not verify.
function resourceBindingError(resource, host) {
  if (resource.startsWith('//') || resource.startsWith('/\\')) {
    return 'resource must not be protocol-relative';
  }
  if (resource.startsWith('/')) return null;
  let u = null;
  try { u = new URL(resource); } catch { /* not a URL */ }
  if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:')
    || u.hostname.toLowerCase() !== host || u.username || u.password) {
    return 'resource must be an absolute path or an http(s) URL on the bound host without credentials';
  }
  return null;
}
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
  if (!ACCOUNT_RE.test(agent) || !isValidStrKey(agent)) return { error: 'agent must be a checksum-valid Stellar G/C account' };
  if (!ACCOUNT_RE.test(payee) || !isValidStrKey(payee)) return { error: 'payee must be a checksum-valid Stellar G/C account' };
  if (agent === payee) return { error: 'agent and payee must differ (self-payment)' };
  // Strict numeric types: Number('0x10') === 16 and Number([0.05])
  // === 0.05 would attest an amount the caller never wrote as a
  // number. The bound amount must be exactly the supplied number.
  const amount = raw.amountUsdc;
  if (typeof amount !== 'number'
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
  const resourceError = resourceBindingError(resource, host);
  if (resourceError) return { error: resourceError };
  const method = String(raw.method || 'GET').trim().toUpperCase();
  if (!METHODS.has(method)) return { error: 'method must be a standard HTTP method' };
  const nonce = String(raw.nonce || '').trim();
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(nonce)) {
    return { error: 'nonce must be 8..128 chars [A-Za-z0-9_-]' };
  }
  if (raw.ttlSec !== undefined && typeof raw.ttlSec !== 'number') return { error: 'ttlSec must be an integer' };
  const ttlSec = raw.ttlSec === undefined ? 300 : raw.ttlSec;
  if (!Number.isInteger(ttlSec) || ttlSec < 10 || ttlSec > MAX_INTENT_TTL_SEC) {
    return { error: `ttlSec must be an integer 10..${MAX_INTENT_TTL_SEC}` };
  }
  if (raw.evidenceScore !== undefined && typeof raw.evidenceScore !== 'number') {
    return { error: 'evidenceScore must be 0..100 or omitted' };
  }
  const evidenceScore = raw.evidenceScore === undefined ? null : raw.evidenceScore;
  if (evidenceScore !== null
    && (!Number.isFinite(evidenceScore) || evidenceScore < 0 || evidenceScore > 100)) {
    return { error: 'evidenceScore must be 0..100 or omitted' };
  }
  // No silent truncation: a >64 category truncated could dodge a
  // blockedCategories entry or collide with a different category.
  const category = String(raw.category || 'api').trim().toLowerCase();
  if (!/^[a-z0-9_-]{1,64}$/.test(category)) return { error: 'category must be [a-z0-9_-] <=64 chars' };
  const issuedAt = new Date(now).toISOString();
  const expiresAt = new Date(now + ttlSec * 1000).toISOString();
  return {
    intent: {
      version: INTENT_VERSION, agent, payee,
      amountUsdc: +amount.toFixed(7), asset: 'USDC', network: 'stellar:pubnet',
      assetContract: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
      issuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
      host, resource, method, category, nonce, evidenceScore, issuedAt, expiresAt,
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
  const variantEntries = variants && typeof variants === 'object' && !Array.isArray(variants)
    ? Object.entries(variants) : [];
  for (const [name, patch] of variantEntries.slice(0, 8)) {
    if (!/^[a-z0-9_-]{1,32}$/i.test(name)) continue;
    const { policy: p, error } = validatePolicyPatch(
      { ...policy, allowlist: [...policy.allowlist] }, patch || {});
    rows.push(error ? { name, decision: 'INVALID', reasons: [error] } : run(name, p));
  }
  // Smallest single change that flips the current decision, named
  // explicitly instead of leaving the operator to binary-search caps.
  const cur = rows[0];
  let flip = null;
  if (cur.decision === 'DENY') {
    // Name EVERY blocking reason with its minimal change — claiming a
    // single flip when four reasons block is a false counterfactual.
    const parts = [];
    for (const r of cur.reasons) {
      if (r === 'per-call cap exceeded') parts.push(`raise perCallCapUsdc to at least ${intent.amountUsdc}`);
      else if (r === 'daily cap exceeded') parts.push(`raise dailyCapUsdc to at least ${+(spentToday + intent.amountUsdc).toFixed(7)} or wait for the daily window`);
      else if (r === 'host not allowlisted') parts.push(`allowlist host ${intent.host} after verifying the seller`);
      else if (r === 'category blocked') parts.push(`unblock category ${intent.category} (operator decision)`);
      else parts.push(`resolve: ${r}`);
    }
    flip = 'all blocking reasons must change: ' + parts.join('; ');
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
  // Registered-agent binding: when the agent declares a wallet, the
  // intent's agent account must BE that wallet — otherwise a decision
  // under agent X's caps could attest a payment from account Y.
  if (opts.agent?.wallet && intent.agent !== opts.agent.wallet) {
    return { error: 'intent agent does not match the registered agent wallet' };
  }
  const policy = opts.policy || DEFAULT_POLICY;
  // When a registered agent is supplied, the decision MUST go through
  // evaluateAgent (kill switch, pause, expiry, active hours, denylist,
  // blocked categories, velocity + call-count caps, evidence floor) with
  // that agent's own usage — never the bare policy evaluator, which
  // would ALLOW a killed/denylisted agent under its evidence floor.
  const decision = opts.agent
    ? evaluateAgent(opts.agent, opts.usage || { spentToday: opts.spentToday || 0 },
      { host: intent.host, category: intent.category,
        amountUsdc: intent.amountUsdc, evidenceScore: intent.evidenceScore })
    : evaluate(policy, opts.spentToday || 0,
      { host: intent.host, category: intent.category, amountUsdc: intent.amountUsdc });
  return {
    intent, intentId: intentId(intent), decision,
    risk: intentRisk(intent, { ...opts,
      spentToday: opts.usage?.spentToday ?? opts.spentToday ?? 0,
      velocityLastHour: Math.max(Number(opts.velocityLastHour) || 0,
        Number(opts.usage?.callsHour) || 0) }),
    counterfactual: (() => { const cf = counterfactual(intent,
      { ...opts, spentToday: opts.usage?.spentToday ?? opts.spentToday ?? 0 });
      if (opts.agent) {
        cf.rows[0] = { ...cf.rows[0], ...decision,
          note: 'current row is the registered-agent verdict (kill/denylist/velocity/evidence floor included)' };
        // smallestFlip was computed from the bare-policy row; when the
        // agent verdict differs (killed/paused/denylisted/velocity/
        // evidence floor) it must describe the AGENT decision, never
        // claim "already allowed" for a killed agent.
        if (decision.decision === 'DENY') {
          cf.smallestFlip = 'registered-agent decision is DENY: '
            + decision.reasons.join('; ')
            + ' — resolve every listed reason (operator action) before this intent can allow';
        } else if (decision.decision === 'NEEDS_APPROVAL') {
          cf.smallestFlip = 'human approval, or raise approvalAboveUsdc (not recommended silently)';
        } else {
          cf.smallestFlip = 'already allowed under the registered agent policy; strict preset shows the tighter alternative';
        }
      }
      return cf; })(),
    binding: 'sha256 over canonical intent (agent,payee,amount,asset,network,host,resource,category,nonce,evidenceScore,issuedAt,expiresAt); any field change = different intentId',
    honestScope: 'off-chain attestation + policy simulation; does not move USDC and is not a signature',
  };
}

// Exact field set normalizeIntent emits. A presented intent with
// extra/missing keys was never attested by normalizeIntent, whatever
// id it carries.
const INTENT_KEYS = ['version', 'agent', 'payee', 'amountUsdc', 'asset',
  'network', 'assetContract', 'issuer', 'host', 'resource', 'method',
  'category', 'nonce', 'evidenceScore', 'issuedAt', 'expiresAt'];

// Re-validate every field of a presented intent to the same shapes
// normalizeIntent enforces (strict types, no coercion: the attested
// form is already normalised, so a string amount, an uppercase host
// or a padded resource is a crafted intent, not an attested one).
// Returns a reason string, or null when the intent is well-formed.
// This matters because the binding is a hash, not a signature:
// anyone can self-compute an id over a crafted intent (expiry years
// out, negative/string amount, agent == payee, wrong asset/network,
// extra keys), so verify must not trust fields just because the id
// matches them.
function intentShapeError(intent) {
  const keys = Object.keys(intent);
  if (keys.length !== INTENT_KEYS.length
    || !INTENT_KEYS.every((k) => Object.hasOwn(intent, k))) {
    return 'intent must carry exactly the attested field set';
  }
  if (intent.version !== INTENT_VERSION) return 'unknown intent version';
  if (typeof intent.agent !== 'string' || !isValidStrKey(intent.agent)) {
    return 'agent must be a checksum-valid Stellar G/C account';
  }
  if (typeof intent.payee !== 'string' || !isValidStrKey(intent.payee)) {
    return 'payee must be a checksum-valid Stellar G/C account';
  }
  if (intent.agent === intent.payee) return 'agent and payee must differ (self-payment)';
  const amount = intent.amountUsdc;
  if (typeof amount !== 'number' || !Number.isFinite(amount)
    || amount <= 0 || amount > 1_000_000) {
    return 'amountUsdc must be a finite number in (0, 1000000]';
  }
  if (Math.abs(amount * 1e7 - Math.round(amount * 1e7)) > 1e-6) {
    return 'amountUsdc exceeds Stellar 7-decimal precision';
  }
  if (intent.asset !== 'USDC') return 'asset must be USDC';
  if (intent.network !== 'stellar:pubnet') return 'network must be stellar:pubnet';
  if (intent.assetContract !== 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75'
    || intent.issuer !== 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN') {
    return 'assetContract/issuer must be Circle USDC on pubnet (impostor USDC rejected)';
  }
  if (typeof intent.method !== 'string' || !METHODS.has(intent.method)) {
    return 'method must be a standard HTTP method';
  }
  if (typeof intent.host !== 'string' || intent.host !== intent.host.toLowerCase()
    || !HOST_RE.test(intent.host)) {
    return 'host must be a valid lowercase hostname';
  }
  if (typeof intent.resource !== 'string' || intent.resource !== intent.resource.trim()
    || !intent.resource || intent.resource.length > 512
    || /[\s\u0000-\u001f]/.test(intent.resource)) {
    return 'resource must be a non-empty string <=512 chars, no whitespace/control';
  }
  const resourceError = resourceBindingError(intent.resource, intent.host);
  if (resourceError) return resourceError;
  if (typeof intent.category !== 'string'
    || !/^[a-z0-9_-]{1,64}$/.test(intent.category)) {
    return 'category must be [a-z0-9_-] <=64 chars';
  }
  if (typeof intent.nonce !== 'string'
    || !/^[A-Za-z0-9_-]{8,128}$/.test(intent.nonce)) {
    return 'nonce must be 8..128 chars [A-Za-z0-9_-]';
  }
  if (intent.evidenceScore !== null
    && (typeof intent.evidenceScore !== 'number'
      || !Number.isFinite(intent.evidenceScore)
      || intent.evidenceScore < 0 || intent.evidenceScore > 100)) {
    return 'evidenceScore must be 0..100 or null';
  }
  for (const field of ['issuedAt', 'expiresAt']) {
    const t = typeof intent[field] === 'string' ? Date.parse(intent[field]) : NaN;
    // Canonical ISO only (what normalizeIntent emits via toISOString):
    // loose date strings that parse differently across runtimes must
    // not smuggle a different window than the one that was bound.
    if (!Number.isFinite(t) || new Date(t).toISOString() !== intent[field]) {
      return field + ' must be a canonical ISO timestamp';
    }
  }
  const ttlMs = Date.parse(intent.expiresAt) - Date.parse(intent.issuedAt);
  if (!(ttlMs > 0) || ttlMs > MAX_INTENT_TTL_SEC * 1000) {
    return `intent window must be in (0, ${MAX_INTENT_TTL_SEC}] seconds`;
  }
  return null;
}

// Verify a presented intent still matches its attested id and window.
// A settlement path calls this immediately before paying: if the amount,
// payee, resource or expiry drifted since the decision, it fails closed.
// Fields are re-validated first (see intentShapeError): a self-computed
// id over a crafted intent proves nothing, because a hash binding is
// tamper-evidence, not a signature.
export function verifyIntentBinding(intent, claimedId, { now = Date.now() } = {}) {
  if (!intent || typeof intent !== 'object' || Array.isArray(intent)) {
    return { ok: false, reason: 'intent missing' };
  }
  const shapeError = intentShapeError(intent);
  if (shapeError) return { ok: false, reason: 'invalid intent: ' + shapeError };
  if (!/^[0-9a-f]{64}$/.test(String(claimedId || ''))) return { ok: false, reason: 'claimedId must be 64-hex' };
  const actual = intentId(intent);
  if (actual !== claimedId) return { ok: false, reason: 'binding mismatch: intent fields changed after attestation', actual };
  const exp = Date.parse(intent.expiresAt);
  if (now > exp) return { ok: false, reason: 'intent expired' };
  const issued = Date.parse(intent.issuedAt);
  if (issued > now + 60_000) return { ok: false, reason: 'intent issued in the future' };
  return { ok: true, intentId: actual };
}

// One-shot nonce registry (bounded): the same nonce+agent cannot attest
// twice, so a captured attestation cannot be replayed for a second pay.
export function createNonceRegistry({ max = 10000, initial = [] } = {}) {
  const seen = new Map();
  // Restore persisted claims (restart must not resurrect a nonce inside
  // its TTL). Only well-shaped, unexpired entries are restored.
  const bootNow = Date.now();
  for (const e of (Array.isArray(initial) ? [...initial].sort((a, b) => (b?.exp || 0) - (a?.exp || 0)).slice(0, max) : [])) {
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
    // Undo a claim whose persistence failed before any attestation was
    // answered: the client got a 503, so the nonce must be retryable,
    // not burned by a decision nobody received.
    release(agent, nonce) { return seen.delete(`${agent}:${nonce}`); },
    size: () => seen.size,
  };
}
