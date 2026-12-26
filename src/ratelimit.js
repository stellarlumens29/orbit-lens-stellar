// Per-IP token-bucket rate limiting for /api/*.
//
// Three buckets per client IP, strictest where abuse costs money or state:
//   read  GET observatory endpoints        burst 120, refill 2/s   (120/min)
//   write POST policy/agent/approve        burst 30,  refill 0.5/s (30/min)
//   paid  /api/paid/* (facilitator settle) burst 20,  refill 1/3s  (20/min)
// Expensive upstream reads cost extra tokens (a 500-op Horizon scan is not
// the same as a cached state read). Static files are not limited.
//
// The client IP is the socket address only. X-Forwarded-For is NOT trusted:
// there is no configured trusted proxy, so honouring it would let any client
// mint a fresh bucket per request by spoofing the header.

export const DEFAULT_LIMITS = {
  read: { capacity: 120, refillPerSec: 2 },
  write: { capacity: 30, refillPerSec: 0.5 },
  paid: { capacity: 20, refillPerSec: 1 / 3 },
};

const MAX_BUCKETS = 8192; // bound memory under IP-spray

export function classifyRequest(method, pathname) {
  if (pathname.startsWith('/api/paid/')) return 'paid';
  if (method === 'POST') return 'write';
  return 'read';
}

export function requestCost(pathname) {
  if (pathname === '/api/scan') return 10; // up to 5 upstream Horizon pages + evidence grading
  if (pathname === '/api/evidence' || pathname === '/api/verify'
    || pathname === '/api/bundle' || pathname === '/api/wallet') return 3; // upstream Horizon fetches
  if (pathname === '/api/rpc/events') return 5; // Soroban RPC cursor walk
  if (pathname === '/api/horizon' || pathname === '/api/account') return 2;
  if (pathname === '/api/analytics' || pathname === '/api/export'
    || pathname === '/api/indexer' || pathname === '/api/catalog'
    || pathname === '/api/backtest') return 2; // full-index derivations
  return 1;
}

export function clientIp(req) {
  const raw = req?.socket?.remoteAddress || 'unknown';
  return raw.startsWith('::ffff:') ? raw.slice('::ffff:'.length) : raw;
}

export function createRateLimiter({ limits = DEFAULT_LIMITS, now = Date.now } = {}) {
  const buckets = new Map(); // `${cls}:${ip}` -> { tokens, updatedAt }

  function sweep(t) {
    // Drop buckets that have refilled to full and gone idle; they are
    // indistinguishable from a fresh bucket anyway.
    for (const [key, b] of buckets) {
      const cls = key.slice(0, key.indexOf(':'));
      const lim = limits[cls];
      if (lim && b.tokens + ((t - b.updatedAt) / 1000) * lim.refillPerSec >= lim.capacity) {
        buckets.delete(key);
      }
    }
  }

  // Returns { allowed, limit, remaining, retryAfterSec }.
  function check(ip, cls, cost = 1) {
    const lim = limits[cls];
    if (!lim) return { allowed: true, limit: Infinity, remaining: Infinity, retryAfterSec: 0 };
    const t = now();
    if (buckets.size > MAX_BUCKETS) sweep(t);
    const key = `${cls}:${ip}`;
    let b = buckets.get(key);
    if (!b) {
      // Hard memory bound under IP spray: evict oldest buckets (Map
      // insertion order) when sweeping full buckets was not enough.
      while (buckets.size >= MAX_BUCKETS) {
        buckets.delete(buckets.keys().next().value);
      }
      b = { tokens: lim.capacity, updatedAt: t }; buckets.set(key, b);
    } else {
      buckets.delete(key); buckets.set(key, b); // LRU touch
    }
    const elapsedSec = Math.max(0, (t - b.updatedAt) / 1000);
    b.tokens = Math.min(lim.capacity, b.tokens + elapsedSec * lim.refillPerSec);
    b.updatedAt = t;
    if (b.tokens >= cost) {
      b.tokens -= cost;
      return { allowed: true, limit: lim.capacity, remaining: Math.floor(b.tokens), retryAfterSec: 0 };
    }
    const deficit = cost - b.tokens;
    return {
      allowed: false,
      limit: lim.capacity,
      remaining: Math.floor(b.tokens),
      retryAfterSec: Math.max(1, Math.ceil(deficit / lim.refillPerSec)),
    };
  }

  return { check, limits, size: () => buckets.size };
}
