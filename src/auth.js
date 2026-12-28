// Auth for the state-changing POST endpoints (/api/policy, /api/agent/run,
// /api/approve). Those can rewrite the firewall and trigger real testnet
// settlement, so they are never silently exposed:
//
//   ORBIT_TOKEN set (>= 16 chars)  -> token required on those POSTs, always,
//                                     even from loopback. API clients send
//                                     `Authorization: Bearer <token>` or
//                                     `X-Orbit-Token: <token>`.
//   ORBIT_TOKEN unset + loopback   -> open, so `npm start` and the dashboard
//                                     just work for a local judge. The bind
//                                     address is the protection.
//   ORBIT_TOKEN unset + non-loopback bind (HOST=0.0.0.0, a LAN IP, ...)
//                                  -> fail closed: refuse to start.
//
// We deliberately do NOT auto-generate-and-print a token when unset: the
// dashboard has no token prompt, so a generated token would either break
// every judge click or have to be served to the browser, which would defeat
// it. Loopback-open locally + explicit token to expose is the honest split.
// Public observatory GETs stay open; operator-state GETs (/api/state,
// /api/control — policy, ledger, approvals, agent usage) require the
// token whenever one is set. /api/paid/* is gated by the x402 payment
// itself, not by this token.
import { createHash, timingSafeEqual } from 'node:crypto';

export const MIN_TOKEN_LENGTH = 16;

export function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === 'localhost.' || h === '::1') return true;
  const m = /^(?:::ffff:)?127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.?$/.exec(h);
  return Boolean(m) && m.slice(1).every((o) => Number(o) <= 255 && String(Number(o)) === o);
}

// Returns { required, token, mode } or throws (caller must fail closed).
export function resolveAuthConfig({ host, token } = {}) {
  const t = typeof token === 'string' ? token.trim() : '';
  if (t) {
    if (Buffer.byteLength(t, 'utf8') < MIN_TOKEN_LENGTH
      || new Set(t).size < 8) {
      throw new Error(
        `ORBIT_TOKEN is too weak (${t.length} chars, minimum ${MIN_TOKEN_LENGTH} bytes and 8 distinct characters). `
        + 'Generate one with: openssl rand -hex 32');
    }
    return { required: true, token: t, mode: 'token' };
  }
  if (isLoopbackHost(host)) return { required: false, token: null, mode: 'loopback-open' };
  throw new Error(
    `refusing to start: HOST=${host} is not loopback and ORBIT_TOKEN is not set. `
    + 'The POST endpoints (/api/policy, /api/agent/run, /api/approve) can change '
    + 'policy and trigger settlement, so exposing them unauthenticated is not '
    + 'allowed. Set ORBIT_TOKEN (openssl rand -hex 32) or bind loopback '
    + '(HOST=127.0.0.1).');
}

// Constant-time compare. Both sides are hashed first so timingSafeEqual
// never throws on length mismatch and length is not leaked by timing.
export function tokenMatches(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string'
    || !provided || !expected) return false;
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

export function extractToken(headers = {}) {
  const auth = headers.authorization;
  if (typeof auth === 'string') {
    const m = /^Bearer[ \t]+(.+)$/i.exec(auth.trim());
    if (m) return m[1].trim();
  }
  const header = headers['x-orbit-token'];
  return typeof header === 'string' && header.trim() ? header.trim() : null;
}

export function isAuthorized(headers, config) {
  if (!config?.required) return true;
  return tokenMatches(extractToken(headers), config.token);
}
