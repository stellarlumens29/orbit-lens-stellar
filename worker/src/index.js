// Orbit Lens public paid endpoint — x402 exact on Stellar MAINNET.
// Cloudflare Worker (free tier). GET without payment -> 402 with mainnet
// USDC terms. GET with a valid PAYMENT-SIGNATURE -> facilitator verify +
// settle on pubnet (facilitator sponsors fees, capped per day), then 200
// with the paid payload. Forged and replayed payloads are rejected;
// replay fingerprints persist in KV, burned BEFORE settle so a crash can
// never make a landed payment reusable.
//
// Secrets: FACILITATOR_SECRET lives only in the Cloudflare secret store.
// The facilitator account holds a small XLM balance by design; the daily
// settle cap bounds fee exposure to a few hundredths of an XLM per day.
//
// Replay/cap/rate guard: KV get-check-put is NOT atomic, so when the
// ORBIT_GUARD Durable Object binding is present (see
// scripts/deploy-paid-worker.py metadata: durable_object_namespace +
// sqlite migration), every claim is serialised through one DO instance
// and is atomic (worker/src/guard.js). Without the binding the worker
// falls back to KV best-effort checks — concurrent duplicates could
// both pass the pre-check, with the on-chain Soroban auth nonce as the
// backstop that still prevents a second settlement. KV failures
// (quota/outage) fail closed as 503, never an unhandled 500.
import { createEd25519Signer } from '@x402/stellar';
import { ExactStellarScheme } from '@x402/stellar/exact/facilitator';
import {
  emptyGuardState, guardRate, guardReserve, guardRelease, guardCommit,
  fingerprintMaterial, canonicalJson,
} from './guard.js';

const NETWORK = 'stellar:pubnet';
const RPC = 'https://mainnet.sorobanrpc.com';
const HORIZON = 'https://horizon.stellar.org';
const USDC_SAC = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75';
const USDC_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const MERCHANT = 'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL';
const FACILITATOR = 'GBGEGVP3YMCJJZLYG4AT6VZPJWC52TWULR637HMS7SQP3DZQ6IDU7446';
const GUARD_CONTRACT = 'CCK5PKUXLMPMWMKNBODSLXVBW7TWJMTUOY743B2LJNAHJGGRKMFWTC4I';
const PRICE_USDC = 0.01;
const AMOUNT = String(Math.round(PRICE_USDC * 1e7)); // 7 decimals
const DAILY_SETTLE_CAP = 25; // fee exposure ~0.0012 XLM/settle
const IP_RATE_PER_MIN = 30;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, OPTIONS',
  'access-control-allow-headers': 'content-type, payment-signature',
  'access-control-expose-headers': 'payment-required, payment-response',
};

function json(status, body, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...CORS, ...extra },
  });
}

function terms(resourceUrl) {
  return {
    x402Version: 2,
    resource: {
      url: resourceUrl,
      description: 'Orbit Lens mainnet evidence snapshot (x402 exact, Stellar pubnet USDC)',
      mimeType: 'application/json',
    },
    accepts: [{
      scheme: 'exact',
      network: NETWORK,
      amount: AMOUNT,
      asset: USDC_SAC,
      payTo: MERCHANT,
      maxTimeoutSeconds: 120,
      extra: { areFeesSponsored: true },
    }],
  };
}

const b64encode = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));
function b64decode(s) {
  const bin = atob(s);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

const isPlainObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function decodePayload(header) {
  if (!header || typeof header !== 'string' || header.length > 65536) return null;
  try {
    const payload = JSON.parse(b64decode(header));
    if (!isPlainObj(payload) || payload.x402Version !== 2
      || !isPlainObj(payload.accepted) || !isPlainObj(payload.payload)) return null;
    // Depth guard before the recursive canonicaliser walks it.
    const stack = [[payload, 0]];
    while (stack.length) {
      const [cur, d] = stack.pop();
      if (d > 32) return null;
      if (cur && typeof cur === 'object') {
        for (const child of Object.values(cur)) stack.push([child, d + 1]);
      }
    }
    return payload;
  } catch { return null; }
}

async function fingerprint(payload) {
  // Signed auth material only: mutable wrapper fields (resource,
  // accepted extras) must not mint a fresh replay fingerprint.
  const digest = await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(canonicalJson(fingerprintMaterial(payload))));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Durable Object guard: one instance serialises rate/reserve/release/
// commit so check-and-claim is atomic (KV cannot do this). State is
// persisted to DO storage after every mutation.
export class OrbitGuard {
  constructor(state) {
    this.storage = state.storage;
    this.chain = Promise.resolve();
    this.data = null;
  }
  async fetch(request) {
    const body = await request.json().catch(() => ({}));
    const run = this.chain.then(async () => {
      if (!this.data) {
        this.data = (await this.storage.get('guard')) || emptyGuardState();
      }
      const now = Date.now();
      let out;
      if (body.op === 'rate') out = guardRate(this.data, String(body.ip || 'unknown'), IP_RATE_PER_MIN, now);
      else if (body.op === 'reserve') out = guardReserve(this.data, body.fp, body.day, DAILY_SETTLE_CAP, now);
      else if (body.op === 'release') out = guardRelease(this.data, body.fp);
      else if (body.op === 'commit') out = guardCommit(this.data, body.fp, body.day, now);
      else out = { ok: false, reason: 'unknown op' };
      await this.storage.put('guard', this.data);
      return out;
    });
    this.chain = run.then(() => {}, () => {});
    try {
      return json(200, await run);
    } catch {
      return json(503, { ok: false, reason: 'guard storage unavailable' });
    }
  }
}

async function guardCall(env, body) {
  const stub = env.ORBIT_GUARD.get(env.ORBIT_GUARD.idFromName('orbit-guard'));
  const r = await stub.fetch('https://orbit-guard/guard', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error('guard unavailable: HTTP ' + r.status);
  return r.json();
}

let schemeCache = null;
function getScheme(env) {
  if (!schemeCache) {
    const signer = createEd25519Signer(env.FACILITATOR_SECRET, NETWORK);
    schemeCache = new ExactStellarScheme([signer], {
      rpcConfig: { url: RPC, horizonUrl: HORIZON },
    });
  }
  return schemeCache;
}

// Returns true when limited. Throws on guard/KV failure so the caller
// fails closed with 503 instead of crashing or waving traffic through.
async function rateLimited(env, ip) {
  if (env.ORBIT_GUARD) {
    const r = await guardCall(env, { op: 'rate', ip });
    return Boolean(r.limited);
  }
  if (!env.ORBIT_KV) return false;
  const key = `rl:${ip}:${Math.floor(Date.now() / 60000)}`;
  const n = Number(await env.ORBIT_KV.get(key) || 0) + 1;
  await env.ORBIT_KV.put(key, String(n), { expirationTtl: 120 });
  return n > IP_RATE_PER_MIN;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method !== 'GET') return json(405, { error: 'method not allowed' });

    if (url.pathname === '/' || url.pathname === '/health') {
      return json(200, {
        service: 'orbit-lens-paid-endpoint',
        network: NETWORK,
        paidResource: '/api/paid/orbit-snapshot',
        priceUsdc: PRICE_USDC,
        asset: USDC_SAC,
        usdcIssuer: USDC_ISSUER,
        payTo: MERCHANT,
        facilitator: FACILITATOR,
        guardContract: GUARD_CONTRACT,
        live: 'https://stellarlumens29.github.io/orbit-lens-stellar/',
      });
    }
    if (url.pathname !== '/api/paid/orbit-snapshot') return json(404, { error: 'not found' });

    const ip = request.headers.get('cf-connecting-ip') || 'unknown';
    try {
      if (await rateLimited(env, ip)) return json(429, { error: 'rate limited' });
    } catch {
      return json(503, { error: 'guard storage unavailable, retry later' });
    }

    const t = terms(url.origin + url.pathname);
    const requirements = t.accepts[0];
    const signature = request.headers.get('payment-signature');
    if (!signature) {
      return json(402, {
        error: 'payment required',
        x402Version: 2,
        accepts: t.accepts,
        resource: t.resource,
      }, { 'payment-required': b64encode(JSON.stringify(t)) });
    }

    const payload = decodePayload(signature);
    if (!payload) return json(400, { error: 'malformed PAYMENT-SIGNATURE' });
    const a = payload.accepted;
    if (a.scheme !== requirements.scheme || a.network !== requirements.network
      || String(a.amount) !== String(requirements.amount)
      || a.asset !== requirements.asset || a.payTo !== requirements.payTo
      || ('maxTimeoutSeconds' in a && a.maxTimeoutSeconds !== requirements.maxTimeoutSeconds)
      || (isPlainObj(a.extra) && 'areFeesSponsored' in a.extra
        && a.extra.areFeesSponsored !== requirements.extra.areFeesSponsored)) {
      return json(400, { error: 'payment terms do not match issued requirements' });
    }
    if (!env.FACILITATOR_SECRET || (!env.ORBIT_GUARD && !env.ORBIT_KV)) {
      return json(503, { error: 'facilitator not configured' });
    }

    // Atomic claim (DO) or best-effort pre-check (KV fallback): replay
    // fingerprint + one daily-cap slot, reserved before verify so two
    // concurrent copies of the same signed payment cannot both settle.
    const day = new Date().toISOString().slice(0, 10);
    const capKey = `settles:${day}`;
    const fp = await fingerprint(payload);
    let settledToday = 0;
    const release = async () => {
      if (env.ORBIT_GUARD) {
        try { await guardCall(env, { op: 'release', fp }); } catch { /* reservation expires */ }
      }
    };
    try {
      if (env.ORBIT_GUARD) {
        const claim = await guardCall(env, { op: 'reserve', fp, day });
        if (!claim.ok && claim.reason === 'replay') {
          return json(409, { error: 'payment payload already used (replay)' });
        }
        if (!claim.ok) return json(503, { error: 'daily settle cap reached, try tomorrow' });
      } else {
        settledToday = Number(await env.ORBIT_KV.get(capKey) || 0);
        if (settledToday >= DAILY_SETTLE_CAP) {
          return json(503, { error: 'daily settle cap reached, try tomorrow' });
        }
        if (await env.ORBIT_KV.get(`replay:${fp}`)) {
          return json(409, { error: 'payment payload already used (replay)' });
        }
      }
    } catch {
      return json(503, { error: 'guard storage unavailable, retry later' });
    }

    let scheme;
    try {
      scheme = getScheme(env);
    } catch {
      await release();
      return json(503, { error: 'facilitator not configured' });
    }
    let verified;
    try {
      verified = await scheme.verify(payload, requirements);
    } catch (e) {
      await release(); // nothing settled; payload may be retried
      return json(402, { error: 'facilitator verify failed: ' + String(e.message || e).slice(0, 160) });
    }
    if (!verified?.isValid) {
      await release();
      return json(402, { error: 'facilitator verify failed: ' + (verified?.invalidReason || 'invalid payment') });
    }

    // Burn before settle (persisted): a landed transfer must never be
    // reusable even if this request dies mid-settle. If the burn cannot
    // be persisted, fail closed and do not settle at all.
    try {
      if (env.ORBIT_GUARD) {
        const committed = await guardCall(env, { op: 'commit', fp, day });
        if (!committed.ok) {
          return json(409, { error: 'payment payload already used (replay)' });
        }
      } else {
        await env.ORBIT_KV.put(`replay:${fp}`, String(Date.now()), { expirationTtl: 86400 * 30 });
        await env.ORBIT_KV.put(capKey, String(settledToday + 1), { expirationTtl: 86400 * 2 });
      }
    } catch {
      return json(503, { error: 'guard storage unavailable, refusing to settle' });
    }

    let settled;
    try {
      settled = await scheme.settle(payload, requirements);
    } catch (e) {
      return json(502, { error: 'facilitator settle failed: ' + String(e.message || e).slice(0, 160) });
    }
    if (!settled?.success || !/^[0-9a-f]{64}$/.test(String(settled.transaction || ''))) {
      return json(502, { error: 'facilitator settle failed: ' + (settled?.errorReason || 'no transaction hash returned') });
    }

    const paymentResponse = b64encode(JSON.stringify({
      success: true,
      transaction: settled.transaction,
      network: NETWORK,
      payer: settled.payer || verified.payer || null,
    }));
    return json(200, {
      paid: true,
      network: NETWORK,
      amountUsdc: PRICE_USDC,
      payer: settled.payer || verified.payer || null,
      payTo: MERCHANT,
      facilitator: FACILITATOR,
      txHash: settled.transaction,
      explorer: `https://stellar.expert/explorer/public/tx/${settled.transaction}`,
      snapshot: {
        guardContract: GUARD_CONTRACT,
        guardExplorer: `https://stellar.expert/explorer/public/contract/${GUARD_CONTRACT}`,
        live: 'https://stellarlumens29.github.io/orbit-lens-stellar/',
        note: 'Orbit Guard policy contract and x402 USDC settlement both live on Stellar mainnet; this response was unlocked by a real mainnet USDC payment verified and settled by the Orbit facilitator.',
        at: new Date().toISOString(),
      },
    }, { 'payment-response': paymentResponse });
  },
};
