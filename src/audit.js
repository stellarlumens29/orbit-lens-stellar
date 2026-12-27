// Security primitives: key-separation guard + tamper-evident audit chain.
//
// The known minus was one hot key acting as facilitator + contract admin
// + deployer. Code cannot rotate a live key by itself (that needs the
// owner + funds), but it CAN refuse to run in that shape: when the
// operator declares the role public keys, any reuse across roles is a
// classified failure, and ORBIT_REQUIRE_KEY_SEPARATION=1 makes startup
// fail closed unless facilitator/contractAdmin/merchant are all
// declared valid and pairwise distinct — undeclared roles prove
// nothing, so required mode must not pass on an empty declaration.
//
// The audit chain hash-links every policy decision to the previous one,
// so deleting or editing a past decision breaks verification at that
// link — the same tamper-evidence pattern as the indexer prune chain,
// applied to operator decisions.
import { createHash } from 'node:crypto';
import { isValidStrKey } from './evidence.js';

const ACCOUNT_RE = /^[GC][A-Z2-7]{55}$/;
// Role shapes: facilitator/merchant/deployer are classic G accounts;
// contractAdmin may be a G account or C contract admin. A checksum-
// invalid declaration proves nothing and counts as invalid.
const ROLE_VERSIONS = {
  facilitator: [48], merchant: [48], deployer: [48], contractAdmin: [48, 16],
};
export const KEY_ROLES = ['facilitator', 'contractAdmin', 'deployer', 'merchant'];
// Roles that must be declared (valid + pairwise distinct) before
// required mode may pass. deployer is optional — a deployment may not
// know it — but if declared it must also differ from every other role.
export const REQUIRED_KEY_ROLES = ['facilitator', 'contractAdmin', 'merchant'];

export function checkKeySeparation(roles = {}) {
  const src = roles && typeof roles === 'object' ? roles : {};
  const present = {};
  const invalid = [];
  for (const role of KEY_ROLES) {
    const v = src[role];
    if (v === undefined || v === null || v === '') continue;
    if (!ACCOUNT_RE.test(String(v)) || !isValidStrKey(String(v), ROLE_VERSIONS[role])) {
      invalid.push(role); continue;
    }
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
  if (required) {
    // Fail closed on the unproven shape too, not just proven reuse:
    // required mode with no (or partial) pubkeys declared previously
    // passed, so ORBIT_REQUIRE_KEY_SEPARATION=1 started up having
    // proven nothing. facilitator/contractAdmin/merchant must all be
    // declared valid and pairwise distinct; deployer, when declared,
    // must be valid and distinct as well (shared/invalid cover it).
    const missing = REQUIRED_KEY_ROLES
      .filter((role) => !r.declaredRoles.includes(role) && !r.invalid.includes(role));
    if (missing.length || !r.ok) {
      const parts = [];
      if (missing.length) parts.push('undeclared required role(s): ' + missing.join(', '));
      if (r.invalid.length) parts.push('invalid role key: ' + r.invalid.join(', '));
      if (r.shared.length) {
        parts.push('shared key across roles: '
          + r.shared.map((s) => s.roles.join('+')).join(', '));
      }
      const e = new Error('key separation required but not proven (' + parts.join('; ') + ')');
      e.code = 'key_separation_violation';
      throw e;
    }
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
// Nesting beyond this depth is truncated to a marker before hashing,
// so a secret buried deep in an entry can never ride into the chain
// raw; nesting beyond AUDIT_MAX_DEPTH (or a cycle) is rejected
// outright with a classified error instead of crashing canonical().
const AUDIT_STRIP_DEPTH = 8;
export const AUDIT_MAX_DEPTH = 32;
const SECRET_KEY = /secret|private|seed|password|passwd|token|authorization|api[-_]?key|credential|mnemonic|bearer/i;
// Secrets never enter the chain: strip secret-shaped keys by name at
// every depth (a nested {auth:{token}} must not ride in under a clean
// top-level key). Beyond the strip depth the value is replaced by a
// truncation marker — NEVER returned raw, which is how a deeply
// nested secret previously leaked into the persisted chain.
// Secret-shaped VALUES under innocent keys ({note: 'S…'}) are redacted
// too: key-name stripping alone lets a pasted secret ride into the
// persisted chain.
const SECRET_VALUE = /S[A-Z2-7]{55}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/;
function stripSecrets(v, depth = 0) {
  if (depth > AUDIT_STRIP_DEPTH) return '[truncated:depth]';
  if (typeof v === 'string') return SECRET_VALUE.test(v) ? '[redacted:secret-shaped]' : v;
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => stripSecrets(x, depth + 1));
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    if (SECRET_KEY.test(k)) continue;
    // Assigning out['__proto__'] would set the copy's prototype
    // instead of storing data; drop the key outright at every depth.
    if (k === '__proto__') continue;
    out[k] = stripSecrets(x, depth + 1);
  }
  return out;
}

const isPlainObj = (v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

// Iterative pre-scan: reject cyclic entries (canonical() would recurse
// until stack exhaustion), entries nested beyond AUDIT_MAX_DEPTH, and
// values JSON cannot round-trip (undefined/function/symbol/bigint,
// non-finite numbers, class instances) — those would either crash
// hashing or silently change shape on persistence and then read as
// tampering. Shared (non-cyclic) references are fine: JSON duplicates
// them, so only ancestors count as a cycle. Returns a reason or null.
function auditEntryError(entry) {
  const ancestors = new Set();
  const stack = [[entry, 0, false]];
  while (stack.length) {
    const [v, depth, exiting] = stack.pop();
    if (exiting) { ancestors.delete(v); continue; }
    if (depth > AUDIT_MAX_DEPTH) return 'entry nested beyond depth ' + AUDIT_MAX_DEPTH;
    if (v === null || typeof v === 'string' || typeof v === 'boolean') continue;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) return 'entry contains a non-finite number';
      continue;
    }
    if (Array.isArray(v) || isPlainObj(v)) {
      if (ancestors.has(v)) return 'entry is cyclic';
      ancestors.add(v);
      stack.push([v, depth, true]);
      const children = Array.isArray(v) ? v : Object.values(v);
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push([children[i], depth + 1, false]);
      }
      continue;
    }
    return 'entry contains a non-JSON value (' + typeof v + ')';
  }
  return null;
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
  const entryError = auditEntryError(entry);
  if (entryError) {
    const e = new Error('audit entry rejected: ' + entryError);
    e.code = 'audit_entry_invalid';
    throw e;
  }
  const clean = stripSecrets(entry);
  // seq/prev/hash are chain-owned: an entry carrying its own must not
  // override the link it is appended as (body was {seq, prev, ...clean},
  // so a crafted entry rewrote its own sequence/prev) nor pollute the
  // hashed body with a forged hash key.
  delete clean.seq;
  delete clean.prev;
  delete clean.hash;
  const prev = chain.length ? chain[chain.length - 1].hash : GENESIS;
  const body = { ...clean, seq: chain.length, prev };
  const hash = createHash('sha256').update(canonical(body)).digest('hex');
  const record = { ...body, hash };
  chain.push(record);
  return record;
}

// expectedHead/expectedLength: pin the head you last saw (e.g. from
// /api/security). Without a pinned head, deleting TAIL entries leaves
// a valid shorter chain — hash links prove edits/deletions in the
// middle, only an external head proves nothing was truncated.
export function auditVerify(chain, { expectedHead = null, expectedLength = null } = {}) {
  if (!Array.isArray(chain)) return { ok: false, reason: 'chain must be an array' };
  let prev = GENESIS;
  for (let i = 0; i < chain.length; i++) {
    const r = chain[i];
    if (!r || r.seq !== i || r.prev !== prev || !/^[0-9a-f]{64}$/.test(r.hash || '')) {
      return { ok: false, at: i, reason: 'sequence/prev/hash shape broken' };
    }
    // A persisted/crafted record nested beyond the append cap (or
    // cyclic, in-memory) must fail verification, not crash canonical().
    if (auditEntryError(r)) {
      return { ok: false, at: i, reason: 'entry too deep, cyclic or non-JSON' };
    }
    const { hash, ...body } = r;
    const actual = createHash('sha256').update(canonical(body)).digest('hex');
    if (actual !== hash) return { ok: false, at: i, reason: 'entry edited after append' };
    prev = hash;
  }
  if (expectedLength !== null && chain.length !== expectedLength) {
    return { ok: false, at: chain.length, reason: 'chain length differs from pinned length (truncation or extension)' };
  }
  if (expectedHead !== null && prev !== expectedHead) {
    return { ok: false, at: chain.length, reason: 'chain head differs from pinned head (truncation or extension)' };
  }
  return { ok: true, entries: chain.length, head: prev };
}
