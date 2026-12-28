import { createHash } from 'node:crypto';

export const DEFAULT_POLICY = {
  dailyCapUsdc: 5, perCallCapUsdc: 0.5, approvalAboveUsdc: 0.25,
  allowlist: ['api.weather.example', 'api.prices.example', 'api.translate.example'],
  blockedCategories: ['gambling', 'adult'], requireReceipt: true,
};

const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

// Validate + normalise a policy patch. Returns {policy} or {error}.
// Caps must be finite, non-negative and internally consistent so a bad
// patch can never silently disable the firewall (negative/NaN caps,
// approval threshold above the per-call cap, allowlist as a bare string).
export function validatePolicyPatch(current, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { error: 'policy patch must be an object' };
  }
  const next = { ...current,
    allowlist: Array.isArray(current?.allowlist) ? [...current.allowlist] : [],
    blockedCategories: Array.isArray(current?.blockedCategories) ? [...current.blockedCategories] : [] };
  for (const k of ['dailyCapUsdc', 'perCallCapUsdc', 'approvalAboveUsdc']) {
    if (k in patch) {
      // Number(null)/Number(true) are 0/1: a null/boolean cap must be
      // rejected, never silently coerced into a firewall setting.
      // Strict JSON numbers only: hex/exponent/whitespace strings are
      // not caps the operator wrote in decimal.
      if (typeof patch[k] !== 'number') {
        return { error: `${k} must be a finite number between 0 and 1000000` };
      }
      const v = patch[k];
      if (!Number.isFinite(v) || v < 0 || v > 1_000_000) {
        return { error: `${k} must be a finite number between 0 and 1000000` };
      }
      next[k] = v;
    }
  }
  if (next.approvalAboveUsdc > next.perCallCapUsdc) {
    return { error: 'approvalAboveUsdc cannot exceed perCallCapUsdc' };
  }
  if (next.perCallCapUsdc > next.dailyCapUsdc) { // 0 = deny-all, never unlimited
    return { error: 'perCallCapUsdc cannot exceed dailyCapUsdc' };
  }
  for (const k of ['allowlist', 'blockedCategories']) {
    if (k in patch) {
      if (!Array.isArray(patch[k]) || patch[k].length > 200
        || patch[k].some((x) => typeof x !== 'string' || !x.trim() || x.length > 253)) {
        return { error: `${k} must be an array of up to 200 non-empty strings` };
      }
      next[k] = [...new Set(patch[k].map((x) => x.trim().toLowerCase()))];
    }
  }
  if (next.allowlist.some((h) => !HOST_RE.test(h))) {
    return { error: 'allowlist entries must be valid hostnames' };
  }
  if ('requireReceipt' in patch) {
    if (typeof patch.requireReceipt !== 'boolean') {
      return { error: 'requireReceipt must be a boolean' };
    }
    next.requireReceipt = patch.requireReceipt;
  }
  return { policy: next };
}

export function evaluate(policy, spentToday, req) {
  if (typeof req?.amountUsdc !== 'number') return { decision: 'DENY', reasons: ['invalid amount'] };
  const reasons = [];
  // Fail closed on a malformed policy/spent figure: NaN caps compare
  // false against every amount, which would otherwise ALLOW anything.
  const capsOk = policy && ['dailyCapUsdc', 'perCallCapUsdc', 'approvalAboveUsdc']
    .every((k) => typeof policy[k] === 'number' && Number.isFinite(policy[k])
      && policy[k] >= 0 && policy[k] <= 1_000_000)
    && Array.isArray(policy.allowlist) && Array.isArray(policy.blockedCategories);
  if (!capsOk) return { decision: 'DENY', reasons: ['invalid policy (fail closed)'] };
  const spentNum = spentToday === undefined ? 0 : spentToday;
  if (typeof spentNum !== 'number') {
    return { decision: 'DENY', reasons: ['invalid spent-today figure (fail closed)'] };
  }
  if (!Number.isFinite(spentNum) || spentNum < 0) {
    return { decision: 'DENY', reasons: ['invalid spent-today figure (fail closed)'] };
  }
  const amount = Number(req?.amountUsdc);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { decision: 'DENY', reasons: ['invalid amount'] };
  }
  const normList = (v) => v.filter((x) => typeof x === 'string')
    .map((x) => x.trim().toLowerCase());
  if (!normList(policy.allowlist).includes(String(req?.host || '').trim().toLowerCase())) {
    reasons.push('host not allowlisted');
  }
  if (normList(policy.blockedCategories).includes(String(req?.category || '').trim().toLowerCase())) {
    reasons.push('category blocked');
  }
  // Integer stroop math (7dp): float 0.3+0.2>0.5 must not deny an
  // exact-boundary spend, and a sub-stroop amount ceils to 1 stroop
  // so it can never slip under a cap uncounted. Caps floor.
  const stroops = (v, ceil) => (ceil ? Math.ceil(v * 1e7 - 1e-6) : Math.floor(v * 1e7 + 1e-6));
  const amtS = stroops(amount, true);
  if (amtS > stroops(policy.perCallCapUsdc, false)) reasons.push('per-call cap exceeded');
  if (stroops(spentNum, true) + amtS > stroops(policy.dailyCapUsdc, false)) reasons.push('daily cap exceeded');
  if (reasons.length) return { decision: 'DENY', reasons };
  if (amtS > stroops(policy.approvalAboveUsdc, false)) {
    return { decision: 'NEEDS_APPROVAL', reasons: ['above approval threshold'] };
  }
  return { decision: 'ALLOW', reasons: ['within policy'] };
}

// SHA-256 over a canonical (sorted-key) serialisation, truncated to 16 hex
// chars so `orbitlens:<receipt>` still fits Stellar's 28-byte text memo.
// Replaces the old 32-bit FNV hash, which collided far too easily to anchor
// a payment decision.
function canonicalStringify(v, depth = 0, ancestors = new Set(), budget = { nodes: 0 }) {
  if (depth > 32) throw new Error('receipt object too deeply nested');
  if (++budget.nodes > 4096) throw new Error('receipt object too large');
  if (v === null || typeof v !== 'object') {
    const out = JSON.stringify(v) ?? 'null';
    if (out.length > 100000) throw new Error('receipt value too large');
    return out;
  }
  if (ancestors.has(v)) throw new Error('receipt object is cyclic');
  ancestors.add(v);
  try {
    const out = Array.isArray(v)
      ? '[' + v.map((x) => canonicalStringify(x, depth + 1, ancestors, budget)).join(',') + ']'
      : '{' + Object.keys(v).sort()
        .map((k) => JSON.stringify(k) + ':' + canonicalStringify(v[k], depth + 1, ancestors, budget)).join(',') + '}';
    if (out.length > 262144) throw new Error('receipt object too large');
    return out;
  } finally { ancestors.delete(v); }
}
export function receiptHash(r) {
  const canonical = canonicalStringify(r);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}
