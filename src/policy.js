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
  const next = { ...current };
  for (const k of ['dailyCapUsdc', 'perCallCapUsdc', 'approvalAboveUsdc']) {
    if (k in patch) {
      const v = Number(patch[k]);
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
  return { policy: next };
}

export function evaluate(policy, spentToday, req) {
  const reasons = [];
  const amount = Number(req.amountUsdc);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { decision: 'DENY', reasons: ['invalid amount'] };
  }
  if (!policy.allowlist.includes(String(req.host || '').toLowerCase())) {
    reasons.push('host not allowlisted');
  }
  if (policy.blockedCategories.includes(String(req.category || '').toLowerCase())) {
    reasons.push('category blocked');
  }
  if (amount > policy.perCallCapUsdc) reasons.push('per-call cap exceeded');
  const spent = Number.isFinite(Number(spentToday)) && Number(spentToday) > 0 ? Number(spentToday) : 0;
  if (spent + amount > policy.dailyCapUsdc) reasons.push('daily cap exceeded');
  if (reasons.length) return { decision: 'DENY', reasons };
  if (amount > policy.approvalAboveUsdc) {
    return { decision: 'NEEDS_APPROVAL', reasons: ['above approval threshold'] };
  }
  return { decision: 'ALLOW', reasons: ['within policy'] };
}

// SHA-256 over a canonical (sorted-key) serialisation, truncated to 16 hex
// chars so `orbitlens:<receipt>` still fits Stellar's 28-byte text memo.
// Replaces the old 32-bit FNV hash, which collided far too easily to anchor
// a payment decision.
function canonicalStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonicalStringify).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonicalStringify(v[k])).join(',') + '}';
}
export function receiptHash(r) {
  const canonical = canonicalStringify(r);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}
