// Orbit Lens client SDK (zero-dependency, fetch-injectable) + MCP tool
// manifest. Market surface: an agent builder should integrate in minutes
// from the ecosystem they already live in — a JS client for app code and
// an MCP-shaped tool list for agent frameworks — without reading the
// whole repo. The client never holds keys and never signs: it reads
// discovery/evidence, asks the guard for a decision, and surfaces 402
// terms for the caller's own x402 signer.
//
// Hardening (operator-token hygiene):
// - The operator token is sent ONLY to guardUrl. Discovery,
//   paymentTerms and pricing-on-base never carry it, so pointing
//   baseUrl at a third-party x402 endpoint cannot leak the token.
// - baseUrl/guardUrl must be https, or http on loopback only
//   (127.0.0.0/8, ::1, localhost) for a local operator server.
//   Plaintext http to a remote host is rejected unless the caller
//   explicitly opts in with allowInsecureHttp: true — a token (or a
//   spend decision) over cleartext is a leak, not a default.
//   URLs with embedded credentials or non-http(s) schemes are rejected.
// - paymentTerms resource must be a same-origin absolute path.
// - Every request has a timeout (AbortSignal.timeout, merged with a
//   caller signal) and a capped response-body read, so a hostile or
//   broken endpoint cannot hang or OOM the agent.
export const DEFAULT_ENDPOINT = 'https://orbit-lens-paid.shocking-axolotl.workers.dev';

const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 10;
const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024; // 1 MiB
const MIN_MAX_RESPONSE_BYTES = 1024;
const MAX_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

function classified(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  // Exact localhost only: *.localhost resolution is resolver-defined
  // outside browsers, so a token must not ride plaintext http there.
  if (h === 'localhost' || h === 'localhost.' || h === '::1') return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return Boolean(m) && Number(m[1]) === 127
    && m.slice(1).every((octet) => Number(octet) <= 255);
}

function validateEndpointUrl(name, value, allowInsecureHttp) {
  let url;
  try { url = new URL(String(value)); } catch {
    throw classified('orbit_invalid_url', `${name} must be a valid absolute URL`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw classified('orbit_invalid_url', `${name} scheme must be https (or loopback http)`);
  }
  if (url.username || url.password) {
    throw classified('orbit_invalid_url', `${name} must not embed credentials`);
  }
  if (url.hash) {
    throw classified('orbit_invalid_url', `${name} must not contain a fragment`);
  }
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname) && !allowInsecureHttp) {
    throw classified('orbit_insecure_url',
      `${name} is plaintext http to a non-loopback host; use https, `
      + 'loopback http for a local server, or pass allowInsecureHttp: true explicitly');
  }
  // Normalise: keep origin + optional path prefix, drop trailing slash
  // and any query (a query on the base would corrupt path joining).
  url.search = '';
  return url.toString().replace(/\/$/, '');
}

function validateTimeoutMs(value, name = 'timeoutMs') {
  if (!Number.isFinite(value) || value < MIN_TIMEOUT_MS || value > MAX_TIMEOUT_MS) {
    throw classified('orbit_invalid_option',
      `${name} must be between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS} ms`);
  }
  return Math.round(value);
}

function validateMaxResponseBytes(value) {
  if (!Number.isFinite(value)
    || value < MIN_MAX_RESPONSE_BYTES || value > MAX_MAX_RESPONSE_BYTES) {
    throw classified('orbit_invalid_option',
      `maxResponseBytes must be between ${MIN_MAX_RESPONSE_BYTES} and ${MAX_MAX_RESPONSE_BYTES}`);
  }
  return Math.round(value);
}

// Same-origin absolute path only: no absolute URLs, no protocol-relative
// //host, no backslash tricks, no .. traversal (raw or %-encoded), no
// control chars / spaces / fragment. A query string is allowed.
function validateResourcePath(resource, baseUrl) {
  const fail = () => {
    throw classified('orbit_invalid_resource',
      'resource must be a same-origin absolute path like /api/paid/orbit-snapshot');
  };
  if (typeof resource !== 'string' || resource.length === 0 || resource.length > 2048) fail();
  if (!resource.startsWith('/') || resource.startsWith('//')) fail();
  if (/[\u0000-\u0020\u007f\\#]/.test(resource)) fail();
  const pathPart = resource.split('?')[0];
  for (const segment of pathPart.split('/')) {
    let decoded;
    try { decoded = decodeURIComponent(segment); } catch { fail(); }
    if (decoded === '..' || decoded === '.'
      || decoded.includes('/') || decoded.includes('\\')
      || /[\u0000-\u001f\u007f]/.test(decoded)) fail();
  }
  // Belt and braces: the joined URL must stay on the base origin.
  let joined;
  try { joined = new URL(resource, baseUrl + '/'); } catch { fail(); }
  if (joined.origin !== new URL(baseUrl).origin) fail();
  return resource;
}

export class OrbitLensClient {
  constructor({ baseUrl = DEFAULT_ENDPOINT, guardUrl = null, token = null,
    fetchFn = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    allowInsecureHttp = false } = {}) {
    if (typeof fetchFn !== 'function') throw new Error('fetchFn required');
    if (token !== null && token !== undefined
      && (typeof token !== 'string' || token.length === 0
        || /[\u0000-\u0020\u007f]/.test(token))) {
      throw classified('orbit_invalid_option',
        'token must be a non-empty string without whitespace or control characters');
    }
    this.baseUrl = validateEndpointUrl('baseUrl', baseUrl, allowInsecureHttp);
    this.guardUrl = guardUrl
      ? validateEndpointUrl('guardUrl', guardUrl, allowInsecureHttp) : null;
    this.token = token || null;
    this.fetchFn = fetchFn;
    this.timeoutMs = validateTimeoutMs(timeoutMs);
    this.maxResponseBytes = validateMaxResponseBytes(maxResponseBytes);
  }

  // auth=true is only ever passed for guardUrl calls. Any caller-supplied
  // authorization header is stripped first so it cannot leak to baseUrl.
  async #json(url, init = {}, { auth = false, signal = null, timeoutMs = null } = {}) {
    const headers = {};
    for (const [k, v] of Object.entries(init.headers || {})) {
      if (k.toLowerCase() !== 'authorization') headers[k] = v;
    }
    if (auth && this.token) {
      if (!this.guardUrl || !url.startsWith(this.guardUrl + '/')) {
        throw classified('orbit_token_scope',
          'refusing to send operator token to a non-guard URL');
      }
      headers.authorization = `Bearer ${this.token}`;
    }
    const limit = timeoutMs === null ? this.timeoutMs : validateTimeoutMs(timeoutMs);
    const timeoutSignal = AbortSignal.timeout(limit);
    let merged = timeoutSignal;
    if (signal) {
      if (typeof signal !== 'object' || typeof signal.addEventListener !== 'function') {
        throw classified('orbit_invalid_option', 'signal must be an AbortSignal');
      }
      merged = typeof AbortSignal.any === 'function'
        ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
    }
    let res;
    try {
      res = await this.fetchFn(url, { ...init, headers, signal: merged, redirect: 'error' });
    } catch (e) {
      if (signal?.aborted) {
        throw classified('orbit_aborted', 'request aborted by caller signal');
      }
      if (timeoutSignal.aborted || e?.name === 'TimeoutError') {
        throw classified('orbit_timeout', `request timed out after ${limit} ms`);
      }
      throw e;
    }
    let text;
    try {
      text = await this.#readCapped(res, { signal, timeoutSignal, limit });
    } catch (e) {
      if (e?.code) throw e;
      if (signal?.aborted) throw classified('orbit_aborted', 'request aborted by caller signal');
      if (timeoutSignal.aborted || e?.name === 'TimeoutError' || e?.name === 'AbortError') {
        throw classified('orbit_timeout', `request timed out after ${limit} ms`);
      }
      throw e;
    }
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text.slice(0, 500) }; }
    return { status: res.status, headers: res.headers, body };
  }

  async #readCapped(res) {
    const cap = this.maxResponseBytes;
    const tooLarge = () => classified('orbit_response_too_large',
      `response body exceeded ${cap} byte cap`);
    const declaredRaw = res.headers?.get?.('content-length');
    const declared = typeof declaredRaw === 'string' && /^\d+$/.test(declaredRaw.trim())
      ? Number(declaredRaw.trim()) : null;
    if (declared !== null && declared > cap) throw tooLarge();
    const reader = res.body?.getReader?.();
    if (reader) {
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value
          : ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
          : value instanceof ArrayBuffer ? new Uint8Array(value) : null;
        if (!chunk || !Number.isSafeInteger(chunk.byteLength)) {
          try { await reader.cancel(); } catch { /* fail closed */ }
          throw classified('orbit_malformed_response', 'response chunk is not binary data');
        }
        total += chunk.byteLength;
        if (total > cap) {
          try { await reader.cancel(); } catch { /* already failing closed */ }
          throw tooLarge();
        }
        chunks.push(chunk);
      }
      const buf = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) { buf.set(chunk, offset); offset += chunk.byteLength; }
      return new TextDecoder().decode(buf);
    }
    // Fetch doubles / non-streaming responses: cap after read.
    const text = await res.text();
    if (typeof text !== 'string') throw classified('orbit_malformed_response', 'response body is not text');
    if (new TextEncoder().encode(text).byteLength > cap) throw tooLarge();
    return text;
  }

  // Machine discovery: price, asset, payTo, facilitator, honest scope.
  // Never carries the operator token.
  discovery(opts = {}) {
    if (opts && typeof opts === 'object' && opts.auth) {
      return Promise.reject(classified('orbit_token_scope',
        'discovery never carries the operator token'));
    }
    const { signal, timeoutMs } = opts && typeof opts === 'object' ? opts : {};
    return this.#json(`${this.baseUrl}/.well-known/x402`, {}, { signal, timeoutMs });
  }

  // Unpaid probe: returns the 402 terms for the caller's x402 signer.
  // Deliberately does not pay — signing stays with the agent's wallet.
  // Never carries the operator token.
  async paymentTerms(resource = '/api/paid/orbit-snapshot', opts = {}) {
    if (opts && typeof opts === 'object' && opts.auth) {
      throw classified('orbit_token_scope',
        'paymentTerms never carries the operator token');
    }
    const path = validateResourcePath(resource, this.baseUrl);
    const { signal, timeoutMs } = opts && typeof opts === 'object' ? opts : {};
    const r = await this.#json(`${this.baseUrl}${path}`, {}, { signal, timeoutMs });
    return { status: r.status, paymentRequired: r.headers?.get?.('payment-required') || null, body: r.body };
  }

  // Ask Orbit Guard (operator server) whether an agent may spend.
  // Dry-run by default; reserve=true records budget against velocity caps.
  async evaluateSpend({ agentId, host, category, amountUsdc, evidenceScore, reserve = false } = {}, opts = {}) {
    if (!this.guardUrl) throw new Error('guardUrl required for evaluateSpend (operator server)');
    return this.#json(`${this.guardUrl}/api/control/evaluate`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentId, host, category, amountUsdc, evidenceScore, reserve }),
    }, { ...opts, auth: true });
  }

  // Attest a payment intent + counterfactual policy replay (operator server).
  async attestIntent(intent, extra = {}, opts = {}) {
    if (!this.guardUrl) throw new Error('guardUrl required for attestIntent (operator server)');
    // extra may carry agentId/variants only: spreading it after
    // `intent` would let extra.intent silently replace the intent the
    // caller meant to attest.
    const { agentId, variants } = extra && typeof extra === 'object' ? extra : {};
    return this.#json(`${this.guardUrl}/api/intent`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ intent, agentId, variants }),
    }, { ...opts, auth: true });
  }

  // Pricing model. Token only when served by the guard; pricing-on-base
  // is a public read and must not carry the operator token.
  pricing(params = {}, opts = {}) {
    const safeParams = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
    const entries = Object.entries(safeParams)
      .filter(([, v]) => typeof v === 'number' && Number.isFinite(v)
        || typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim()))
      .map(([k, v]) => [k, String(v).trim()]);
    const q = new URLSearchParams(entries);
    const onGuard = Boolean(this.guardUrl);
    if (!onGuard && opts && typeof opts === 'object' && opts.auth) {
      return Promise.reject(classified('orbit_token_scope',
        'pricing-on-base never carries the operator token'));
    }
    const base = onGuard ? this.guardUrl : this.baseUrl;
    const { signal, timeoutMs } = opts && typeof opts === 'object' ? opts : {};
    return this.#json(`${base}/api/pricing${q.size ? '?' + q : ''}`, {},
      { signal, timeoutMs, auth: onGuard });
  }
}

// MCP-shaped tool manifest: names/descriptions/input schemas an agent
// framework can register verbatim. Read/decision tools only — no tool
// here signs or spends; payment signing stays in the agent's wallet.
export const MCP_TOOLS = [
  { name: 'orbit_discovery', description: 'Read x402 discovery terms (price, asset, payTo, facilitator, honest scope) for the Orbit Lens paid endpoint.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'orbit_payment_terms', description: 'Probe the paid endpoint unpaid and return 402 PAYMENT-REQUIRED terms for your own x402 signer. Does not pay.',
    inputSchema: { type: 'object', properties: { resource: { type: 'string' } }, additionalProperties: false } },
  { name: 'orbit_evaluate_spend', description: 'Ask Orbit Guard whether an agent may spend: allowlist, per-call/daily caps, approval threshold. Dry-run unless reserve=true.',
    inputSchema: { type: 'object', required: ['host', 'amountUsdc'],
      properties: { agentId: { type: 'string' }, host: { type: 'string' },
        category: { type: 'string' }, amountUsdc: { type: 'number' },
        evidenceScore: { type: 'number' }, reserve: { type: 'boolean' } },
      additionalProperties: false } },
  { name: 'orbit_attest_intent', description: 'Bind a payment intent (agent,payee,amount,resource,expiry,nonce) into an attestation id with explainable risk and counterfactual policy replay.',
    inputSchema: { type: 'object', required: ['intent'],
      properties: { intent: { type: 'object' }, agentId: { type: 'string' },
        variants: { type: 'object' } }, additionalProperties: false } },
  { name: 'orbit_pricing', description: 'Unit-economics model: seller net, facilitator revenue, guard break-even at a given volume/price. Model only, live price 0.01 USDC/call.',
    inputSchema: { type: 'object',
      properties: { callsPerDay: { type: 'number' }, priceUsdc: { type: 'number' } },
      additionalProperties: false } },
];

export function mcpManifest() {
  return {
    name: 'orbit-lens', version: '1.0.0',
    description: 'Evidence-and-policy layer for agent payments on Stellar. Decision/read tools only; no signing, no custody.',
    tools: MCP_TOOLS,
    honestScope: 'stdio MCP server (src/mcp-server.mjs) + client in public repo (git dependency or clone-and-import; npm package not published, no hosted MCP endpoint); external users claimed: none yet',
  };
}
