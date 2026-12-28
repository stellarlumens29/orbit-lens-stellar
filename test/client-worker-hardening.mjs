// Standalone hardening tests: client token scope / URL / resource /
// timeout / body cap, worker OpenAPI / HEAD / x-request-id / error
// sanitization. Run: node test/client-worker-hardening.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { OrbitLensClient } from '../src/client.js';

const jsonRes = (body = { ok: true }, status = 200, headers = {}) => ({
  status,
  headers: new Headers(headers),
  text: async () => JSON.stringify(body),
});

function recordingClient(opts = {}) {
  const calls = [];
  const client = new OrbitLensClient({
    baseUrl: 'https://paid.example.test',
    guardUrl: 'https://guard.example.test',
    token: 'operator-secret-token',
    fetchFn: async (url, init) => { calls.push([url, init]); return jsonRes(); },
    ...opts,
  });
  return { client, calls };
}
const authOf = (call) => call[1].headers.authorization;

// --- Token scope: guard only, never base/discovery/terms/pricing-on-base
{
  const { client, calls } = recordingClient();
  await client.discovery();
  await client.paymentTerms();
  await client.evaluateSpend({ host: 'api.weather.example', amountUsdc: 0.05 });
  await client.attestIntent({ agent: 'A' });
  await client.pricing({ callsPerDay: 10 }); // guard configured -> guard pricing
  assert.equal(authOf(calls[0]), undefined, 'discovery must not carry token');
  assert.equal(authOf(calls[1]), undefined, 'paymentTerms must not carry token');
  assert.equal(authOf(calls[2]), 'Bearer operator-secret-token', 'evaluateSpend carries token to guard');
  assert.equal(authOf(calls[3]), 'Bearer operator-secret-token', 'attestIntent carries token to guard');
  assert.match(calls[4][0], /^https:\/\/guard\.example\.test\/api\/pricing/);
  assert.equal(authOf(calls[4]), 'Bearer operator-secret-token');
  // Pricing without a guard falls back to base and must drop the token
  const baseOnly = recordingClient({ guardUrl: null });
  await baseOnly.client.pricing();
  assert.match(baseOnly.calls[0][0], /^https:\/\/paid\.example\.test\/api\/pricing/);
  assert.equal(authOf(baseOnly.calls[0]), undefined, 'pricing-on-base must not carry token');
  // Caller cannot smuggle auth onto a base call via opts
  await assert.rejects(() => client.discovery({ auth: true }),
    (e) => e.code === 'orbit_token_scope');
}

// --- URL validation: https or loopback http, no credentials/schemes
{
  const fetchFn = async () => jsonRes();
  const bad = [
    { baseUrl: 'http://paid.example.test' },               // plaintext remote
    { guardUrl: 'http://guard.example', token: 't' },      // plaintext remote + token
    { baseUrl: 'https://user:pass@paid.example.test' },    // embedded credentials
    { baseUrl: 'ftp://paid.example.test' },                // non-http scheme
    { baseUrl: 'javascript:alert(1)' },
    { baseUrl: 'not a url' },
    { guardUrl: 'https://guard.example.test#frag' },
  ];
  for (const opts of bad) {
    assert.throws(() => new OrbitLensClient({ fetchFn, ...opts }),
      (e) => /^orbit_(invalid|insecure)_url$/.test(e.code), JSON.stringify(opts));
  }
  // Loopback http is the local operator-server path (example uses it)
  for (const guardUrl of ['http://127.0.0.1:4177', 'http://localhost:4177',
    'http://[::1]:4177', 'http://127.5.0.9:4177']) {
    assert.ok(new OrbitLensClient({ guardUrl, token: 't', fetchFn }), guardUrl);
  }
  // Explicit opt-in is the only way to plaintext remote
  assert.ok(new OrbitLensClient({
    guardUrl: 'http://guard.example', token: 't', fetchFn, allowInsecureHttp: true,
  }));
  // Option bounds
  for (const opts of [{ timeoutMs: 0 }, { timeoutMs: -5 }, { timeoutMs: NaN },
    { timeoutMs: 999_999 }, { maxResponseBytes: 10 }, { maxResponseBytes: 99_000_000 },
    { token: 'has space' }, { token: '' }]) {
    assert.throws(() => new OrbitLensClient({ fetchFn, ...opts }),
      (e) => e.code === 'orbit_invalid_option', JSON.stringify(opts));
  }
}

// --- paymentTerms resource: same-origin absolute path only
{
  const { client, calls } = recordingClient();
  for (const resource of [
    'https://evil.example.test/api/paid/x', '//evil.example.test/x',
    '/\\evil.example.test', 'api/paid/x', '', '/api/../secret',
    '/api/%2e%2e/secret', '/api/%2f..%2fsecret', '/api/pa id',
    '/api/paid/x#frag', '/api\\paid\\x', '/api/\u0007x', 42, null,
  ]) {
    await assert.rejects(() => client.paymentTerms(resource),
      (e) => e.code === 'orbit_invalid_resource', String(resource));
  }
  assert.equal(calls.length, 0, 'rejected resources never reach fetch');
  await client.paymentTerms('/api/paid/orbit-snapshot?probe=1');
  assert.equal(calls[0][0], 'https://paid.example.test/api/paid/orbit-snapshot?probe=1');
  assert.equal(authOf(calls[0]), undefined);
}

// --- Timeout fires (classified), caller signal aborts (classified)
{
  // Keepalive timer stands in for a real fetch socket handle:
  // AbortSignal.timeout alone does not hold the event loop open.
  const hang = (url, init) => new Promise((_, reject) => {
    const keepalive = setTimeout(() => {}, 5_000);
    init.signal.addEventListener('abort', () => {
      clearTimeout(keepalive);
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    });
  });
  const slow = new OrbitLensClient({
    baseUrl: 'https://paid.example.test', fetchFn: hang, timeoutMs: 30,
  });
  await assert.rejects(() => slow.discovery(), (e) => e.code === 'orbit_timeout');
  // Per-call timeout override is validated too
  await assert.rejects(() => slow.discovery({ timeoutMs: 1 }),
    (e) => e.code === 'orbit_invalid_option');
  const patient = new OrbitLensClient({
    baseUrl: 'https://paid.example.test', fetchFn: hang, timeoutMs: 60_000,
  });
  const ac = new AbortController();
  const pending = patient.discovery({ signal: ac.signal });
  ac.abort();
  await assert.rejects(pending, (e) => e.code === 'orbit_aborted');
}

// --- Response body cap: content-length, streamed, and text() paths
{
  const capped = (fetchFn) => new OrbitLensClient({
    baseUrl: 'https://paid.example.test', fetchFn, maxResponseBytes: 1024,
  });
  await assert.rejects(
    () => capped(async () => jsonRes({ ok: true }, 200, { 'content-length': '999999' })).discovery(),
    (e) => e.code === 'orbit_response_too_large');
  await assert.rejects(
    () => capped(async () => ({
      status: 200, headers: new Headers(),
      text: async () => 'x'.repeat(4096),
    })).discovery(),
    (e) => e.code === 'orbit_response_too_large');
  const streamed = new Response('y'.repeat(4096), { status: 200 });
  await assert.rejects(
    () => capped(async () => streamed).discovery(),
    (e) => e.code === 'orbit_response_too_large');
  const ok = await capped(async () => new Response('{"ok":true}', { status: 200 })).discovery();
  assert.deepEqual(ok.body, { ok: true });
}

// --- Worker: OpenAPI 3.1 shape, x402 manifest intact, HEAD, request id
const { default: worker } = await import('../worker/src/index.js');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
{
  const res = await worker.fetch(new Request('https://x.example/openapi.json'), {});
  assert.equal(res.status, 200);
  assert.match(res.headers.get('x-request-id'), UUID);
  const doc = await res.json();
  assert.equal(doc.openapi, '3.1.0');
  assert.ok(doc.info.title && doc.info.version);
  assert.equal(doc.servers[0].url, 'https://x.example');
  for (const p of ['/.well-known/x402', '/health', '/api/paid/orbit-snapshot']) {
    assert.ok(doc.paths[p]?.get, 'openapi path ' + p);
    assert.ok(doc.paths[p].get.responses['200'], p + ' 200');
  }
  const paid = doc.paths['/api/paid/orbit-snapshot'].get;
  for (const status of ['402', '409', '429', '503']) {
    assert.ok(paid.responses[status], 'paid response ' + status);
  }
  assert.ok(paid.responses['402'].headers['payment-required']);
  const scheme = doc.components.securitySchemes.paymentSignature;
  assert.deepEqual(
    { type: scheme.type, in: scheme.in, name: scheme.name },
    { type: 'apiKey', in: 'header', name: 'PAYMENT-SIGNATURE' });
  assert.ok(paid.security.some((s) => 'paymentSignature' in s));
  assert.match(doc.info['x-honest-scope'], /does not itself move USDC/);

  // /.well-known/x402 keeps the x402 manifest (not OpenAPI)
  const disc = await worker.fetch(new Request('https://x.example/.well-known/x402'), {});
  assert.equal(disc.status, 200);
  assert.match(disc.headers.get('x-request-id'), UUID);
  const manifest = await disc.json();
  assert.equal(manifest.x402Version, 2);
  assert.equal(manifest.resources[0].priceUsdc, 0.01);
  assert.equal(manifest.resources[0].network, 'stellar:pubnet');
  assert.match(manifest.honestScope, /External users claimed: none yet/);

  // HEAD mirrors GET headers/status with an empty body on free routes
  for (const p of ['/', '/health', '/.well-known/x402', '/openapi.json']) {
    const get = await worker.fetch(new Request('https://x.example' + p), {});
    const getText = await get.text();
    const head = await worker.fetch(
      new Request('https://x.example' + p, { method: 'HEAD' }), {});
    assert.equal(head.status, get.status, 'HEAD ' + p);
    assert.equal(await head.text(), '', 'HEAD body empty ' + p);
    assert.equal(head.headers.get('content-length'),
      String(new TextEncoder().encode(getText).byteLength), 'HEAD length ' + p);
    assert.match(head.headers.get('x-request-id'), UUID);
    assert.equal(head.headers.get('x-content-type-options'), 'nosniff');
  }
  // Unpaid HEAD on the paid route mirrors unpaid GET: 402 + terms
  // header, empty body, and no guard/env needed (no slot consumed).
  const headPaid = await worker.fetch(
    new Request('https://x.example/api/paid/orbit-snapshot', { method: 'HEAD' }), {});
  assert.equal(headPaid.status, 402, 'unpaid HEAD mirrors GET 402');
  assert.ok(headPaid.headers.get('payment-required'), 'HEAD 402 carries terms header');
  assert.equal(await headPaid.text(), '', 'HEAD paid body empty');
  assert.match(headPaid.headers.get('x-request-id'), UUID);
  // HEAD with a payment signature never settles: 405 + Allow.
  const headSigned = await worker.fetch(
    new Request('https://x.example/api/paid/orbit-snapshot',
      { method: 'HEAD', headers: { 'payment-signature': 'AAAA' } }), {});
  assert.equal(headSigned.status, 405, 'signed HEAD never settles');
  assert.match(headSigned.headers.get('allow') || '', /GET, HEAD, OPTIONS/);
  const post = await worker.fetch(
    new Request('https://x.example/health', { method: 'POST' }), {});
  assert.equal(post.status, 405);
  assert.match(post.headers.get('allow') || '', /GET, HEAD, OPTIONS/);
  const options = await worker.fetch(
    new Request('https://x.example/health', { method: 'OPTIONS' }), {});
  assert.equal(options.status, 204);
  assert.match(options.headers.get('x-request-id'), UUID);
  assert.match(options.headers.get('access-control-allow-methods'), /HEAD/);
  const missing = await worker.fetch(new Request('https://x.example/nope'), {});
  assert.equal(missing.status, 404);
  assert.match(missing.headers.get('x-request-id'), UUID);
  const headMissing = await worker.fetch(
    new Request('https://x.example/nope', { method: 'HEAD' }), {});
  assert.equal(headMissing.status, 404, 'HEAD mirrors GET 404');
  assert.equal(await headMissing.text(), '');
}

// --- Worker error sanitization: no raw facilitator exception text
{
  const src = fs.readFileSync(new URL('../worker/src/index.js', import.meta.url), 'utf8');
  assert.ok(!src.includes('e.message'), 'raw exception message must never be echoed');
  assert.match(src, /sanitizeReason\(verified\?\.invalidReason/);
  assert.match(src, /sanitizeReason\(settled\?\.errorReason/);
  assert.match(src, /code: 'verify_failed'/);
  assert.match(src, /code: 'settle_failed'/);
  // Handler level: malformed signature is a classified generic 400,
  // and a well-shaped payload with no facilitator configured is a
  // generic 503 — neither echoes payload or upstream detail.
  const env = {
    ORBIT_GUARD: {
      idFromName: () => 'id',
      get: () => ({
        fetch: async () => new Response(JSON.stringify({ ok: true, limited: false }),
          { status: 200, headers: { 'content-type': 'application/json' } }),
      }),
    },
  };
  const malformed = await worker.fetch(new Request(
    'https://x.example/api/paid/orbit-snapshot',
    { headers: { 'payment-signature': 'not-base64-json!!!' } }), env);
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: 'malformed PAYMENT-SIGNATURE' });
  const payload = Buffer.from(JSON.stringify({
    x402Version: 2,
    accepted: {
      scheme: 'exact', network: 'stellar:pubnet', amount: '100000',
      asset: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
      payTo: 'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL',
      maxTimeoutSeconds: 120, extra: { areFeesSponsored: true },
    },
    payload: { probe: true },
  })).toString('base64');
  const unconfigured = await worker.fetch(new Request(
    'https://x.example/api/paid/orbit-snapshot',
    { headers: { 'payment-signature': payload } }), env);
  assert.equal(unconfigured.status, 503);
  assert.deepEqual(await unconfigured.json(), { error: 'facilitator not configured' });
}

console.log('client-worker-hardening: all assertions passed');
