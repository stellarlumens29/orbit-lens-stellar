// Atomic guard core for the public paid endpoint: replay reservation,
// daily settle cap and per-IP rate limit as pure state transitions.
//
// Why: Cloudflare KV get-check-put is not atomic — two concurrent
// requests can both read "not replayed / under cap / under rate" and
// both proceed. The Durable Object in index.js serialises every guard
// operation through one instance and persists this state, so
// check-and-claim is atomic. This module is dependency-free so the
// exact transitions the DO runs are unit-tested in test/run.mjs.
//
// Two-phase replay claim:
//   reserve(fp)  — atomically claim the fingerprint + one cap slot
//                  (reserved counts against the daily cap). A second
//                  concurrent request with the same signed payment
//                  gets 'replay', never a second settle.
//   release(fp)  — verify failed: nothing settled, auth nonce unused,
//                  so the reservation is dropped and the client may
//                  retry the same payload.
//   commit(fp)   — verify passed, called BEFORE settle: reservation
//                  becomes a permanent burn (30 days) and the cap slot
//                  becomes a counted settle. If commit cannot run, the
//                  caller must fail closed and not settle. A settle
//                  that then fails still leaves the payload burned —
//                  it may have landed on-chain.
// The on-chain Soroban auth nonce is the backstop behind all of this:
// even if guard state were lost, the same signed auth cannot settle
// twice on-chain.

export const RESERVATION_TTL_MS = 15 * 60e3;
export const BURN_TTL_MS = 30 * 86400e3;

export function emptyGuardState() {
  return { replay: {}, settles: {}, rates: {} };
}

function prune(state, now) {
  for (const [fp, e] of Object.entries(state.replay)) {
    const ttl = e.status === 'burned' ? BURN_TTL_MS : RESERVATION_TTL_MS;
    if (!e || !Number.isFinite(e.at) || now - e.at > ttl) delete state.replay[fp];
  }
  const today = new Date(now).toISOString().slice(0, 10);
  for (const day of Object.keys(state.settles)) {
    if (day < today && Date.parse(day) < now - 2 * 86400e3) delete state.settles[day];
  }
  const minute = Math.floor(now / 60000);
  for (const key of Object.keys(state.rates)) {
    if (Number(key.split(':').pop()) < minute - 1) delete state.rates[key];
  }
}

// Returns { limited, count }. Counts this request.
export function guardRate(state, ip, limit, now = Date.now()) {
  prune(state, now);
  const key = `${ip}:${Math.floor(now / 60000)}`;
  const count = (Number(state.rates[key]) || 0) + 1;
  state.rates[key] = count;
  return { limited: count > limit, count };
}

function reservedOn(state, day) {
  let n = 0;
  for (const e of Object.values(state.replay)) {
    if (e.status === 'reserved' && e.day === day) n++;
  }
  return n;
}

// Returns { ok:true } or { ok:false, reason:'replay'|'cap' }.
export function guardReserve(state, fp, day, cap, now = Date.now()) {
  prune(state, now);
  if (state.replay[fp]) return { ok: false, reason: 'replay' };
  const used = (Number(state.settles[day]) || 0) + reservedOn(state, day);
  if (used >= cap) return { ok: false, reason: 'cap' };
  state.replay[fp] = { status: 'reserved', at: now, day };
  return { ok: true };
}

export function guardRelease(state, fp) {
  if (state.replay[fp]?.status === 'reserved') delete state.replay[fp];
  return { ok: true };
}

// Returns { ok:true } or { ok:false, reason:'replay'|'cap' }.
// A reserved fingerprint already holds its cap slot, so committing it
// converts reservation -> settle without a second cap check. A MISSING
// reservation (expired during a slow verify, or commit called without
// reserve) must re-check the cap: settles + live reservations for the
// day must be under cap, otherwise repeated unreserved commits would
// walk straight past the daily cap (PoC: cap=1, 3 commits, 3 settles).
export function guardCommit(state, fp, day, cap, now = Date.now()) {
  prune(state, now);
  const e = state.replay[fp];
  if (e?.status === 'burned') return { ok: false, reason: 'replay' };
  if (e?.status !== 'reserved') {
    if (!Number.isFinite(cap) || cap < 1) return { ok: false, reason: 'cap' };
    const used = (Number(state.settles[day]) || 0) + reservedOn(state, day);
    if (used >= cap) return { ok: false, reason: 'cap' };
  }
  // Burn now, before settle, and count the cap slot on the day the
  // reservation was made (a verify crossing UTC midnight still counts
  // against the day whose slot it held).
  const countDay = e?.status === 'reserved' && e.day ? e.day : day;
  state.replay[fp] = { status: 'burned', at: now, day: countDay };
  state.settles[countDay] = (Number(state.settles[countDay]) || 0) + 1;
  return { ok: true };
}

// Canonical form of a base64 transaction string: whitespace/newlines
// stripped, urlsafe alphabet (-_) normalised to standard (+/),
// missing padding restored, then decode + re-encode so every
// re-encoding of the same signed XDR collides on one fingerprint.
// Non-base64 strings (bad alphabet, internal/excess padding, core
// length % 4 === 1) are returned raw — fail-safe and distinct.
// Cloudflare Workers have no Buffer, so this uses atob/btoa; it must
// produce the identical form as src/facilitator.js
// canonicalTransaction (test/run.mjs cross-checks both).
export function canonicalTransaction(tx) {
  if (typeof tx !== 'string') return tx;
  const stripped = tx.replace(/\s+/g, '');
  const m = /^([A-Za-z0-9+/_\-]+)(=*)$/.exec(stripped);
  if (!m) return tx;
  const core = m[1].replace(/-/g, '+').replace(/_/g, '/');
  const pads = m[2].length;
  const rem = core.length % 4;
  if (rem === 1 || pads > 2 || (pads > 0 && pads !== (4 - rem) % 4)) return tx;
  const padded = core + '='.repeat((4 - rem) % 4);
  try {
    const bytes = atob(padded);
    if (bytes.length === 0) return tx;
    return btoa(bytes);
  } catch { return tx; }
}

// Signed auth material only (Stellar exact: payload.payload.transaction).
// Mutable wrapper fields must not mint a fresh fingerprint — same rule
// as src/facilitator.js paymentFingerprint.
export function fingerprintMaterial(payload) {
  const inner = payload && typeof payload === 'object'
    && payload.payload && typeof payload.payload === 'object'
    && !Array.isArray(payload.payload) ? payload.payload : payload;
  return typeof inner?.transaction === 'string'
    ? { transaction: canonicalTransaction(inner.transaction) } : inner;
}

export function canonicalJson(v) {
  return v === null || typeof v !== 'object' ? JSON.stringify(v)
    : Array.isArray(v) ? '[' + v.map(canonicalJson).join(',') + ']'
    : '{' + Object.keys(v).sort()
      .map((k) => JSON.stringify(k) + ':' + canonicalJson(v[k])).join(',') + '}';
}
