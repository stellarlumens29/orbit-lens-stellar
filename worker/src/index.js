// Orbit Lens public paid endpoint — x402 exact on Stellar MAINNET.
// Cloudflare Worker (free tier). GET without payment -> 402 with mainnet
// USDC terms. GET with a valid PAYMENT-SIGNATURE -> facilitator verify +
// settle on pubnet (facilitator sponsors fees, capped per day), then 200
// with the paid payload. Forged and replayed payloads are rejected;
// replay fingerprints persist in the guard DO, burned BEFORE settle so a crash can
// never make a landed payment reusable.
//
// Secrets: FACILITATOR_SECRET lives only in the Cloudflare secret store.
// The facilitator account holds a small XLM balance by design; the daily
// settle cap bounds fee exposure to a few hundredths of an XLM per day.
//
// Replay/cap/rate guard: KV get-check-put is NOT atomic, so the
// ORBIT_GUARD Durable Object binding is REQUIRED (see
// scripts/deploy-paid-worker.py metadata: durable_object_namespace +
// sqlite migration). Every claim is serialised through one DO instance
// and is atomic (worker/src/guard.js). Without the binding the paid
// path fails closed as 503 — it never silently downgrades a money
// endpoint to racy KV checks. The on-chain Soroban auth nonce remains
// the backstop against a second settlement. Guard storage failures
// fail closed as 503, never an unhandled 500.
import { createEd25519Signer } from '@x402/stellar';
import { ExactStellarScheme } from '@x402/stellar/exact/facilitator';
import {
  emptyGuardState, normalizeGuardState, guardRate, guardReserve, guardRelease, guardCommit,
  fingerprintMaterial, canonicalJson,
} from './guard.js';
import { validateBoundRecord, parseBoundHeaders, fetchBoundRecord } from './bound.js';

const NETWORK = 'stellar:pubnet';
const RPC = 'https://mainnet.sorobanrpc.com';
const HORIZON = 'https://horizon.stellar.org';
const USDC_SAC = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75';
const USDC_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const MERCHANT = 'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL';
const FACILITATOR = 'GBLIFPUXIGNVJUELQ544VQAR5XEUKGBZ53KL5IHMFIRISQWS4C7IJV7I';
const GUARD_CONTRACT = 'CCFXBVBFVSDC7F56SNNH574JNYM2HCLLU52XUZSJ2QZ3G46GZS3P4LZ7';
const PRICE_USDC = 0.01;
const AMOUNT = String(Math.round(PRICE_USDC * 1e7)); // 7 decimals
const DAILY_SETTLE_CAP = 25; // fee exposure ~0.0012 XLM/settle
const IP_RATE_PER_MIN = 30;

const SECURITY = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'cross-origin-resource-policy': 'cross-origin',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
};
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, OPTIONS',
  'access-control-allow-headers': 'content-type, payment-signature, x-orbit-bound-nonce, x-orbit-bound-agent, x-orbit-bound-intent-hash',
  'access-control-expose-headers': 'payment-required, payment-response, x-request-id',
};

function json(status, body, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json', ...SECURITY, ...CORS,
      'x-request-id': crypto.randomUUID(), ...extra,
    },
  });
}

// Facilitator reasons are untrusted strings: they can carry RPC URLs,
// account ids or secret-shaped material from deep in the stack. Only a
// short, plain, code-like reason is ever echoed; anything else becomes
// a generic classified error. Raw exception messages never leave.
function sanitizeReason(reason, fallback) {
  if (typeof reason !== 'string') return fallback;
  const clean = reason.trim();
  if (!clean || clean.length > 120) return fallback;
  if (!/^[A-Za-z0-9][A-Za-z0-9 _.:/-]*$/.test(clean)) return fallback;
  if (/S[A-Z2-7]{55}/.test(clean) || /[A-Za-z0-9+/=_-]{40,}/.test(clean)) return fallback;
  return clean;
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

const HONEST_SCOPE = 'authorize_bound records exact terms on mainnet; this endpoint re-reads the bound record and refuses settle on missing/mismatch when bound headers are sent or ORBIT_REQUIRE_BOUND=1. Contract does not itself move USDC. External users claimed: none yet.';

// x402 discovery manifest (/.well-known/x402). Machine terms first:
// price, asset, payTo, facilitator, and the honest scope.
function discoveryManifest(origin) {
  return {
    x402Version: 2,
    service: 'orbit-lens',
    description: 'Evidence-and-policy layer for agent payments on Stellar',
    network: NETWORK,
    resources: [{
      url: origin + '/api/paid/orbit-snapshot', method: 'GET', scheme: 'exact', network: NETWORK,
      priceUsdc: PRICE_USDC, amount: AMOUNT, asset: USDC_SAC,
      usdcIssuer: USDC_ISSUER, payTo: MERCHANT,
      facilitator: FACILITATOR, feesSponsored: true,
      unpaid: '402 with PAYMENT-REQUIRED header',
      replay: '409', rateLimited: '429', dailyCapReached: '503',
    }],
    guardContract: GUARD_CONTRACT,
    honestScope: HONEST_SCOPE,
    docs: 'https://github.com/stellarlumens29/orbit-lens-stellar',
    live: 'https://stellarlumens29.github.io/orbit-lens-stellar/',
  };
}

// Real OpenAPI 3.1 document (/openapi.json) so generic agent tooling
// and API catalogues can consume the endpoint without x402 knowledge.
// The x402 manifest stays at /.well-known/x402; this describes the
// same surface in OpenAPI terms, including the payment header scheme
// and every classified failure status the paid route can return.
function openApiDoc(origin) {
  const errorSchema = {
    type: 'object', required: ['error'],
    properties: { error: { type: 'string' } },
  };
  const jsonContent = (schema) => ({ 'application/json': { schema } });
  const requestIdHeader = {
    description: 'Per-response correlation id',
    schema: { type: 'string', format: 'uuid' },
  };
  return {
    openapi: '3.1.0',
    info: {
      title: 'Orbit Lens paid endpoint',
      version: '1.0.0',
      description: 'Evidence-and-policy layer for agent payments on Stellar. '
        + 'One x402 exact paid resource on Stellar pubnet USDC; discovery and health are free.',
      'x-honest-scope': HONEST_SCOPE,
    },
    servers: [{ url: origin }],
    paths: {
      '/.well-known/x402': {
        get: {
          operationId: 'x402Discovery',
          summary: 'x402 discovery manifest (price, asset, payTo, facilitator, honest scope)',
          responses: {
            200: {
              description: 'Discovery manifest',
              headers: { 'x-request-id': requestIdHeader },
              content: jsonContent({ $ref: '#/components/schemas/DiscoveryManifest' }),
            },
          },
        },
      },
      '/health': {
        get: {
          operationId: 'health',
          summary: 'Service identity and live mainnet terms',
          responses: {
            200: {
              description: 'Service is up; terms for the paid resource',
              headers: { 'x-request-id': requestIdHeader },
              content: jsonContent({ $ref: '#/components/schemas/Health' }),
            },
          },
        },
      },
      '/api/paid/orbit-snapshot': {
        get: {
          operationId: 'paidOrbitSnapshot',
          summary: 'Paid evidence snapshot (x402 exact, Stellar pubnet USDC)',
          description: 'Unpaid: 402 with PAYMENT-REQUIRED terms for your own x402 signer. '
            + 'Paid: send PAYMENT-SIGNATURE (base64 x402 v2 payload); the facilitator '
            + 'verifies and settles on pubnet, then returns the snapshot.',
          security: [{}, { paymentSignature: [] }],
          responses: {
            200: {
              description: 'Payment settled; snapshot unlocked',
              headers: {
                'x-request-id': requestIdHeader,
                'payment-response': {
                  description: 'Base64 x402 settlement receipt (success, transaction, network, payer)',
                  schema: { type: 'string' },
                },
              },
              content: jsonContent({ $ref: '#/components/schemas/PaidSnapshot' }),
            },
            400: {
              description: 'Malformed PAYMENT-SIGNATURE or terms do not match issued requirements',
              headers: { 'x-request-id': requestIdHeader },
              content: jsonContent(errorSchema),
            },
            402: {
              description: 'Payment required (unpaid probe) or facilitator verify failed',
              headers: {
                'x-request-id': requestIdHeader,
                'payment-required': {
                  description: 'Base64 x402 v2 payment requirements',
                  schema: { type: 'string' },
                },
              },
              content: jsonContent({ $ref: '#/components/schemas/PaymentRequired' }),
            },
            409: {
              description: 'Payment payload already used (replay)',
              headers: { 'x-request-id': requestIdHeader },
              content: jsonContent(errorSchema),
            },
            429: {
              description: 'Rate limited',
              headers: { 'x-request-id': requestIdHeader },
              content: jsonContent(errorSchema),
            },
            502: {
              description: 'Facilitator settle failed (classified, no raw upstream error)',
              headers: { 'x-request-id': requestIdHeader },
              content: jsonContent(errorSchema),
            },
            503: {
              description: 'Daily settle cap reached, guard storage unavailable, or facilitator not configured (fails closed)',
              headers: { 'x-request-id': requestIdHeader },
              content: jsonContent(errorSchema),
            },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        paymentSignature: {
          type: 'apiKey', in: 'header', name: 'PAYMENT-SIGNATURE',
          description: 'Base64-encoded x402 v2 exact-scheme payment payload for Stellar pubnet USDC. '
            + 'Omit it to receive 402 terms; signing stays in the payer wallet.',
        },
      },
      schemas: {
        DiscoveryManifest: {
          type: 'object',
          properties: {
            x402Version: { type: 'integer', const: 2 },
            service: { type: 'string' },
            description: { type: 'string' },
            network: { type: 'string', const: NETWORK },
            resources: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  url: { type: 'string', format: 'uri' },
                  method: { type: 'string', const: 'GET' },
                  scheme: { type: 'string', const: 'exact' },
                  network: { type: 'string', const: NETWORK },
                  priceUsdc: { type: 'number', const: PRICE_USDC },
                  amount: { type: 'string', description: 'Atomic units (7 decimals)' },
                  asset: { type: 'string', const: USDC_SAC },
                  usdcIssuer: { type: 'string', const: USDC_ISSUER },
                  payTo: { type: 'string', const: MERCHANT },
                  facilitator: { type: 'string', const: FACILITATOR },
                  feesSponsored: { type: 'boolean' },
                },
              },
            },
            guardContract: { type: 'string', const: GUARD_CONTRACT },
            honestScope: { type: 'string' },
          },
        },
        Health: {
          type: 'object',
          properties: {
            service: { type: 'string' },
            network: { type: 'string', const: NETWORK },
            paidResource: { type: 'string', const: '/api/paid/orbit-snapshot' },
            priceUsdc: { type: 'number', const: PRICE_USDC },
            asset: { type: 'string', const: USDC_SAC },
            usdcIssuer: { type: 'string', const: USDC_ISSUER },
            payTo: { type: 'string', const: MERCHANT },
            facilitator: { type: 'string', const: FACILITATOR },
            guardContract: { type: 'string', const: GUARD_CONTRACT },
          },
        },
        PaymentRequired: {
          type: 'object',
          properties: {
            error: { type: 'string' },
            x402Version: { type: 'integer', const: 2 },
            accepts: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  scheme: { type: 'string', const: 'exact' },
                  network: { type: 'string', const: NETWORK },
                  amount: { type: 'string' },
                  asset: { type: 'string', const: USDC_SAC },
                  payTo: { type: 'string', const: MERCHANT },
                  maxTimeoutSeconds: { type: 'integer' },
                },
              },
            },
            resource: {
              type: 'object',
              properties: {
                url: { type: 'string', format: 'uri' },
                description: { type: 'string' },
                mimeType: { type: 'string' },
              },
            },
          },
        },
        PaidSnapshot: {
          type: 'object',
          properties: {
            paid: { type: 'boolean', const: true },
            network: { type: 'string', const: NETWORK },
            amountUsdc: { type: 'number', const: PRICE_USDC },
            payer: { type: ['string', 'null'] },
            payTo: { type: 'string', const: MERCHANT },
            facilitator: { type: 'string', const: FACILITATOR },
            txHash: { type: 'string', pattern: '^[0-9a-f]{64}$' },
            explorer: { type: 'string', format: 'uri' },
            snapshot: { type: 'object', properties: {
              guardContract: { type: 'string', const: GUARD_CONTRACT },
              guardExplorer: { type: 'string', format: 'uri' },
              live: { type: 'string', format: 'uri' },
              latestLedger: { type: ['integer', 'null'] },
              latestLedgerClosedAt: { type: ['string', 'null'] },
              merchantUsdcBalance: { type: ['string', 'null'] },
              evidence: { type: 'object' },
              note: { type: 'string' }, at: { type: 'string', format: 'date-time' },
            } },
          },
        },
      },
    },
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
  // Strict base64, same rule as src/facilitator.js: atob tolerates
  // whitespace/junk placement a malformed header must not survive.
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(header.trim()) || header.trim().length % 4 === 1) return null;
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
    const parsed = await request.json().catch(() => null);
    const body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    const run = this.chain.then(async () => {
      if (!this.data) {
        this.data = normalizeGuardState(await this.storage.get('guard'));
      }
      const now = Date.now();
      let out;
      if (body.op === 'rate') out = guardRate(this.data, String(body.ip || 'unknown'), IP_RATE_PER_MIN, now);
      else if (body.op === 'reserve') out = guardReserve(this.data, body.fp, body.day, DAILY_SETTLE_CAP, now);
      else if (body.op === 'release') out = guardRelease(this.data, body.fp);
      else if (body.op === 'commit') out = guardCommit(this.data, body.fp, body.day, DAILY_SETTLE_CAP, now);
      else return { ok: false, reason: 'unknown op' }; // no storage write for junk ops
      try {
        await this.storage.put('guard', this.data);
      } catch (e) {
        // The mutation above was never persisted: drop the cached copy
        // so the next op reloads durable state instead of acting on a
        // burn/reservation that exists only in this isolate's memory.
        this.data = null;
        throw e;
      }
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
  const out = await r.json().catch(() => null);
  if (!out || typeof out !== 'object' || Array.isArray(out)
    || (typeof out.ok !== 'boolean' && typeof out.limited !== 'boolean')) {
    throw new Error('guard unavailable: malformed response');
  }
  return out;
}

let schemeCache = null;
function getScheme(env) {
  if (!schemeCache) {
    const signer = createEd25519Signer(env.FACILITATOR_SECRET, NETWORK);
    // Derive-and-compare: a mismatched secret must fail closed, never
    // sponsor fees from an unexpected account.
    const derived = signer.address || signer.publicKey || null;
    if (derived !== FACILITATOR) {
      throw new Error('facilitator secret does not match facilitator account');
    }
    schemeCache = new ExactStellarScheme([signer], {
      rpcConfig: { url: RPC, horizonUrl: HORIZON },
    });
  }
  return schemeCache;
}

// Returns true when limited. Throws on guard/KV failure so the caller
// fails closed with 503 instead of crashing or waving traffic through.
async function rateLimited(env, ip) {
  // DO required: no KV fallback (see header). Missing binding throws,
  // caller fails closed 503 — including for the unpaid 402 path, so a
  // misconfigured deploy never advertises terms it cannot guard.
  if (!env.ORBIT_GUARD) throw new Error('ORBIT_GUARD binding required');
  const r = await guardCall(env, { op: 'rate', ip });
  return Boolean(r.limited);
}

// Real paid payload: live Horizon reads (latest ledger + merchant USDC
// balance) fetched after settlement, bounded and fail-soft — a Horizon
// hiccup degrades fields to null, it never un-pays a settled payment.
// The dated indexer evidence summary is labelled with its as-of time.
async function liveSnapshot() {
  const get = async (path) => {
    try {
      const r = await fetch(HORIZON + path, { signal: AbortSignal.timeout(4000) });
      return r.ok ? await r.json() : null;
    } catch { return null; }
  };
  const [ledgers, account] = await Promise.all([
    get('/ledgers?order=desc&limit=1'),
    get('/accounts/' + MERCHANT),
  ]);
  const records = Array.isArray(ledgers?._embedded?.records) ? ledgers._embedded.records : [];
  const latest = records[0] && typeof records[0] === 'object' ? records[0] : null;
  const balances = Array.isArray(account?.balances) ? account.balances : [];
  const usdc = balances.find((b) => b && typeof b === 'object'
    && b.asset_code === 'USDC' && b.asset_issuer === USDC_ISSUER
    && typeof b.balance === 'string' && /^\d+(\.\d{1,7})?$/.test(b.balance));
  return {
    guardContract: GUARD_CONTRACT,
    guardExplorer: `https://stellar.expert/explorer/public/contract/${GUARD_CONTRACT}`,
    live: 'https://stellarlumens29.github.io/orbit-lens-stellar/',
    latestLedger: Number.isSafeInteger(latest?.sequence) ? latest.sequence : null,
    latestLedgerClosedAt: typeof latest?.closed_at === 'string'
      && !Number.isNaN(Date.parse(latest.closed_at))
      ? new Date(latest.closed_at).toISOString() : null,
    merchantUsdcBalance: usdc ? usdc.balance : null,
    evidence: {
      asOf: '2026-12-26T02:35:00Z',
      operationsSeenCumulative: 233154, retainedRows: 12478,
      candidateEnvelopesGraded: 211, verified: 0, strongSacTransfer: 1,
      counterEvidenceDemotions: 210, possible: 2267, catalogPayees: 1,
      scope: 'dated indexer snapshot (public/indexer-proof.json); live ledger/balance above are fetched at payment time',
    },
    note: 'Unlocked by a real mainnet USDC payment verified and settled by the Orbit facilitator; latestLedger and merchantUsdcBalance are live Horizon reads, evidence counts are the dated snapshot labelled asOf.',
    at: new Date().toISOString(),
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: { ...SECURITY, ...CORS, 'x-request-id': crypto.randomUUID() },
      });
    }
    // HEAD mirrors GET (same status/headers, no body). On the paid
    // route an UNPAID HEAD mirrors the unpaid GET: 402 + terms in the
    // PAYMENT-REQUIRED header, so discovery/uptime tooling sees the
    // real status instead of a misleading 405 — without consuming a
    // guard/rate slot. A HEAD carrying PAYMENT-SIGNATURE is 405: it
    // must never settle, burn a replay fingerprint, or unlock data.
    const isHead = request.method === 'HEAD';
    const respond = async (res) => {
      if (!isHead) return res;
      const text = await res.text();
      const headers = new Headers(res.headers);
      headers.set('content-length', String(new TextEncoder().encode(text).byteLength));
      return new Response(null, { status: res.status, headers });
    };
    if (request.method !== 'GET' && !isHead) {
      return json(405, { error: 'method not allowed' }, { allow: 'GET, HEAD, OPTIONS' });
    }
    if (isHead && url.pathname === '/api/paid/orbit-snapshot') {
      if (request.headers.get('payment-signature')) {
        return respond(json(405, { error: 'method not allowed: HEAD never settles; use GET with PAYMENT-SIGNATURE' },
          { allow: 'GET, HEAD, OPTIONS' }));
      }
      const t = terms(url.origin + url.pathname);
      return respond(json(402, {
        error: 'payment required',
        x402Version: 2,
        accepts: t.accepts,
        resource: t.resource,
      }, { 'payment-required': b64encode(JSON.stringify(t)) }));
    }

    // Machine discovery: an agent should find price, terms and the
    // honest scope without reading a README or signing up. Free,
    // read-only, no guard slot consumed. /.well-known/x402 is the
    // x402 manifest; /openapi.json is a real OpenAPI 3.1 document.
    if (url.pathname === '/.well-known/x402') {
      return respond(json(200, discoveryManifest(url.origin)));
    }
    if (url.pathname === '/openapi.json') {
      return respond(json(200, openApiDoc(url.origin)));
    }
    if (url.pathname === '/' || url.pathname === '/health') {
      return respond(json(200, {
        service: 'orbit-lens-paid-endpoint',
        network: NETWORK,
        paidResource: '/api/paid/orbit-snapshot',
        priceUsdc: PRICE_USDC,
        asset: USDC_SAC,
        usdcIssuer: USDC_ISSUER,
        payTo: MERCHANT,
        facilitator: FACILITATOR,
        guardContract: GUARD_CONTRACT,
        boundEnforcement: env.ORBIT_REQUIRE_BOUND === '1' ? 'required' : 'opt-in-header',
        build: 'bound-enforcement-v1',
        live: 'https://stellarlumens29.github.io/orbit-lens-stellar/',
      }));
    }
    if (url.pathname !== '/api/paid/orbit-snapshot') return respond(json(404, { error: 'not found' }));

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
      || ('extra' in a && a.extra !== undefined && !isPlainObj(a.extra))
      || (isPlainObj(a.extra) && 'areFeesSponsored' in a.extra
        && a.extra.areFeesSponsored !== requirements.extra.areFeesSponsored)) {
      return json(400, { error: 'payment terms do not match issued requirements' });
    }
    if (!env.FACILITATOR_SECRET || !env.ORBIT_GUARD) {
      return json(503, { error: 'facilitator not configured' });
    }

    // Atomic claim via the required DO: replay fingerprint + one
    // daily-cap slot, reserved before verify so two concurrent copies
    // of the same signed payment cannot both settle.
    const day = new Date().toISOString().slice(0, 10);
    const fp = await fingerprint(payload);
    const release = async () => {
      try { await guardCall(env, { op: 'release', fp }); } catch { /* reservation expires */ }
    };
    try {
      const claim = await guardCall(env, { op: 'reserve', fp, day });
      if (!claim.ok && claim.reason === 'replay') {
        return json(409, { error: 'payment payload already used (replay)' });
      }
      if (!claim.ok) return json(503, { error: 'daily settle cap reached, try tomorrow' });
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
    } catch {
      await release(); // nothing settled; payload may be retried
      return json(402, { error: 'facilitator verify failed', code: 'verify_failed' });
    }
    if (!verified?.isValid) {
      await release();
      return json(402, { error: 'facilitator verify failed: '
        + sanitizeReason(verified?.invalidReason, 'invalid payment'), code: 'verify_failed' });
    }

    // Payment-bound enforcement (same decision logic as src/bound.js):
    // required when ORBIT_REQUIRE_BOUND=1, or opted into by bound
    // headers. Re-read authorize_bound from chain; missing/mismatched
    // record refuses settle BEFORE the replay burn, so the agent can
    // authorize first and retry the same signed payment.
    const boundHeaders = parseBoundHeaders((n) => request.headers.get(n));
    if (boundHeaders?.error) { await release(); return json(400, { error: boundHeaders.error, code: 'bound_malformed' }); }
    if (env.ORBIT_REQUIRE_BOUND === '1' || boundHeaders) {
      const payer = /^[GC][A-Z2-7]{55}$/.test(String(verified.payer || '')) ? verified.payer : null;
      if (!payer) { await release(); return json(402, { error: 'bound check failed: payer unknown', code: 'bound_payer_unknown' }); }
      if (boundHeaders?.agent && boundHeaders.agent !== payer) {
        await release(); return json(402, { error: 'bound agent does not match payment payer', code: 'bound_agent_mismatch' });
      }
      if (!boundHeaders || boundHeaders.nonce === undefined) {
        await release(); return json(402, { error: 'bound record required: send x-orbit-bound-nonce', code: 'bound_missing' });
      }
      let fetched;
      try {
        fetched = await fetchBoundRecord({
          rpcUrl: RPC, contractId: GUARD_CONTRACT, agent: payer,
          nonce: boundHeaders.nonce,
          networkPassphrase: 'Public Global Stellar Network ; September 2015',
        });
      } catch {
        await release(); return json(503, { error: 'bound record unreadable, refusing to settle', code: 'bound_unreadable' });
      }
      const check = validateBoundRecord(fetched?.record ?? null, {
        payee: requirements.payTo, amount: requirements.amount,
        asset: requirements.asset, intentHash: boundHeaders.intentHash ?? null,
        latestLedger: fetched?.latestLedger,
      });
      if (!check.ok) { await release(); return json(402, { error: check.error, code: check.code }); }
    }

    // Burn before settle (persisted): a landed transfer must never be
    // reusable even if this request dies mid-settle. If the burn cannot
    // be persisted, fail closed and do not settle at all.
    try {
      const committed = await guardCall(env, { op: 'commit', fp, day });
      if (!committed.ok && committed.reason === 'cap') {
        return json(503, { error: 'daily settle cap reached, try tomorrow' });
      }
      if (!committed.ok) {
        return json(409, { error: 'payment payload already used (replay)' });
      }
    } catch {
      return json(503, { error: 'guard storage unavailable, refusing to settle' });
    }

    let settled;
    try {
      settled = await scheme.settle(payload, requirements);
    } catch {
      return json(502, { error: 'facilitator settle failed', code: 'settle_failed' });
    }
    if (!settled?.success || !/^[0-9a-f]{64}$/.test(String(settled.transaction || ''))) {
      return json(502, { error: 'facilitator settle failed: '
        + sanitizeReason(settled?.errorReason, 'no transaction hash returned'), code: 'settle_failed' });
    }

    const acct = (v) => typeof v === 'string' && /^[GC][A-Z2-7]{55}$/.test(v) ? v : null;
    const verifiedPayer = acct(verified.payer);
    const settledPayer = acct(settled.payer);
    if (verifiedPayer && settledPayer && verifiedPayer !== settledPayer) {
      return json(502, { error: 'facilitator settle failed: payer mismatch', code: 'settle_failed' });
    }
    const payer = settledPayer || verifiedPayer;
    const paymentResponse = b64encode(JSON.stringify({
      success: true,
      transaction: settled.transaction,
      network: NETWORK,
      payer,
    }));
    return json(200, {
      paid: true,
      network: NETWORK,
      amountUsdc: PRICE_USDC,
      payer,
      payTo: MERCHANT,
      facilitator: FACILITATOR,
      txHash: settled.transaction,
      explorer: `https://stellar.expert/explorer/public/tx/${settled.transaction}`,
      snapshot: await liveSnapshot().catch(() => null),
    }, { 'payment-response': paymentResponse });
  },
};
