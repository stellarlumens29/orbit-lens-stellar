// Security primitives: key-separation guard + tamper-evident audit chain.
//
// The known minus was one hot key acting as facilitator + contract admin
// + deployer. Code cannot rotate a live key by itself (that needs the
// owner + funds), but it CAN refuse to run in that shape: when the
// operator declares the role public keys, any reuse across roles is a
// classified failure, and ORBIT_REQUIRE_KEY_SEPARATION=1 makes startup
// fail closed instead of silently operating with a shared key.
//
// The audit chain hash-links every policy decision to the previous one,
// so deleting or editing a past decision breaks verification at that
// link — the same tamper-evidence pattern as the indexer prune chain,
// applied to operator decisions.
import { createHash } from 'node:crypto';

const ACCOUNT_RE = /^[GC][A-Z2-7]{55}$/;
export const KEY_ROLES = ['facilitator', 'contractAdmin', 'deployer', 'merchant'];

export function checkKeySeparation(roles = {}) {
  const present = {};
  const invalid = [];
  for (const role of KEY_ROLES) {
    const v = roles[role];
    if (v === undefined || v === null || v === '') continue;
    if (!ACCOUNT_RE.test(String(v))) { invalid.push(role); continue; }
    present[role] = String(v);
  }
  const byKey = new Map();
  for (const [role, key] of Object.entries(present)) {
    byKey.set(key, [...(byKey.get(key) || []), role]);
  }
  const shared = [...byKey.entries()]
    .filter(([, rs]) => rs.length > 1)
    .map(([key, rs]) => ({ key: key.slice(0, 8) + '…', roles: rs }));
  return {
    ok: shared.length === 0 && invalid.length === 0,
    declaredRoles: Object.keys(present),
    shared, invalid,
    scope: 'declared public keys only; undeclared roles are unknown, not proven separate',
  };
}

export function assertKeySeparation(roles, { required = false } = {}) {
  const r = checkKeySeparation(roles);
  if (required && !r.ok) {
    const why = r.shared.length
      ? 'shared key across roles: ' + r.shared.map((s) => s.roles.join('+')).join(', ')
      : 'invalid role key: ' + r.invalid.join(', ');
    const e = new Error('key separation required but violated (' + why + ')');
    e.code = 'key_separation_violation';
    throw e;
  }
  return r;
}

const canonical = (v) => {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  return '{' + Object.keys(v).sort()
    .map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
};
export const GENESIS = 'orbit-audit-genesis/v1';

export const AUDIT_CAP = 5000;
const SECRET_KEY = /secret|private|seed|password|token|authorization/i;
// Secrets never enter the chain: strip secret-shaped keys by name at
// every depth (a nested {auth:{token}} must not ride in under a clean
// top-level key), with a depth cap so cyclic/deep input cannot hang us.
function stripSecrets(v, depth = 0) {
  if (depth > 8 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => stripSecrets(x, depth + 1));
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    if (SECRET_KEY.test(k)) continue;
    out[k] = stripSecrets(x, depth + 1);
  }
  return out;
}

export function auditAppend(chain, entry) {
  if (!Array.isArray(chain)) throw new Error('audit chain must be an array');
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error('audit entry must be an object');
  }
  // Bounded, fail closed: silently evicting old links would break
  // verification and hide deletions, so a full chain refuses new
  // entries (operator archives + rotates) instead of growing forever.
  if (chain.length >= AUDIT_CAP) {
    const e = new Error('audit chain full (' + AUDIT_CAP + '); archive and rotate');
    e.code = 'audit_chain_full';
    throw e;
  }
  const clean = stripSecrets(entry);
  const prev = chain.length ? chain[chain.length - 1].hash : GENESIS;
  const body = { seq: chain.length, prev, ...clean };
  const hash = createHash('sha256').update(canonical(body)).digest('hex');
  const record = { ...body, hash };
  chain.push(record);
  return record;
}

export function auditVerify(chain) {
  if (!Array.isArray(chain)) return { ok: false, reason: 'chain must be an array' };
  let prev = GENESIS;
  for (let i = 0; i < chain.length; i++) {
    const r = chain[i];
    if (!r || r.seq !== i || r.prev !== prev || !/^[0-9a-f]{64}$/.test(r.hash || '')) {
      return { ok: false, at: i, reason: 'sequence/prev/hash shape broken' };
    }
    const { hash, ...body } = r;
    const actual = createHash('sha256').update(canonical(body)).digest('hex');
    if (actual !== hash) return { ok: false, at: i, reason: 'entry edited after append' };
    prev = hash;
  }
  return { ok: true, entries: chain.length, head: prev };
}
