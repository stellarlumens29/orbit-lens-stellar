#!/usr/bin/env node
// Judge smoke: read-only, no keys, nothing spent. Checks the live
// unpaid 402 terms EXACTLY (network, scheme, amount, asset, payTo,
// timeout) plus discovery + OpenAPI (live since the 27 Dec 2026
// worker redeploy, verified 200). Any drift fails the smoke — terms
// a judge cannot trust are worse than no smoke at all.
const rawBase = process.env.ORBIT_ENDPOINT
  || 'https://orbit-lens-paid.shocking-axolotl.workers.dev';
let baseUrl;
try { baseUrl = new URL(rawBase); } catch { console.error('FAIL  ORBIT_ENDPOINT invalid URL'); process.exit(1); }
const loopback = ['localhost', '127.0.0.1', '::1'].includes(baseUrl.hostname.replace(/^\[|\]$/g, ''));
if (baseUrl.username || baseUrl.password || baseUrl.hash || baseUrl.search
  || (baseUrl.protocol !== 'https:' && !(baseUrl.protocol === 'http:' && loopback))) {
  console.error('FAIL  ORBIT_ENDPOINT must be https (or loopback http) without credentials/query/fragment');
  process.exit(1);
}
const base = baseUrl.toString().replace(/\/$/, '');
const EXPECT = {
  network: 'stellar:pubnet', scheme: 'exact', amount: '100000',
  asset: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
  payTo: 'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL',
  maxTimeoutSeconds: 120,
};
let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failed++;
};
const get = async (path) => {
  const r = await fetch(base + path, { signal: AbortSignal.timeout(20000), redirect: 'error' });
  const text = await r.text();
  if (text.length > 1048576) throw new Error('response too large: ' + path);
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep null */ }
  return { status: r.status, json, headers: r.headers };
};

const health = await get('/health');
check('health 200', health.status === 200, `status=${health.status}`);
check('health boundEnforcement present', ['required','opt-in-header'].includes(health.json?.boundEnforcement), String(health.json?.boundEnforcement));
check('health build bound-enforcement-v1', health.json?.build === 'bound-enforcement-v1', String(health.json?.build));
const paid = await get('/api/paid/orbit-snapshot');
check('paid unpaid 402', paid.status === 402, `status=${paid.status}`);
const accept = paid.json?.accepts?.[0] || {};
for (const [k, v] of Object.entries(EXPECT)) {
  check(`terms ${k}`, accept[k] === v, `${accept[k]} (expected ${v})`);
}
const headerRaw = paid.headers.get('payment-required');
check('PAYMENT-REQUIRED header present', Boolean(headerRaw));
let headerTerms = null;
try {
  if (!headerRaw || !/^[A-Za-z0-9+/]+={0,2}$/.test(headerRaw)) throw new Error('not base64');
  headerTerms = JSON.parse(Buffer.from(headerRaw, 'base64').toString('utf8'));
} catch { headerTerms = null; }
check('PAYMENT-REQUIRED header decodes to body terms',
  headerTerms?.accepts?.[0]?.amount === EXPECT.amount
  && headerTerms?.accepts?.[0]?.payTo === EXPECT.payTo
  && headerTerms?.accepts?.[0]?.asset === EXPECT.asset
  && headerTerms?.accepts?.[0]?.network === EXPECT.network
  && typeof headerTerms?.resource?.url === 'string'
  && headerTerms.resource.url.endsWith('/api/paid/orbit-snapshot'));

const disc = await get('/.well-known/x402');
check('discovery 200', disc.status === 200, `status=${disc.status}`);
check('discovery terms match paid terms',
  disc.json?.resources?.[0]?.amount === EXPECT.amount
  && disc.json?.resources?.[0]?.payTo === EXPECT.payTo
  && disc.json?.resources?.[0]?.asset === EXPECT.asset
  && disc.json?.resources?.[0]?.facilitator === 'GBLIFPUXIGNVJUELQ544VQAR5XEUKGBZ53KL5IHMFIRISQWS4C7IJV7I'
  && typeof disc.json?.resources?.[0]?.url === 'string'
  && disc.json.resources[0].url.endsWith('/api/paid/orbit-snapshot')
  && disc.json?.network === EXPECT.network
  && disc.json?.guardContract === 'CCFXBVBFVSDC7F56SNNH574JNYM2HCLLU52XUZSJ2QZ3G46GZS3P4LZ7');

const openapi = await get('/openapi.json');
check('openapi 200 + 3.1', openapi.status === 200
  && openapi.json?.openapi === '3.1.0'
  && Boolean(openapi.json?.paths?.['/api/paid/orbit-snapshot']),
  `status=${openapi.status}`);

console.log(failed ? `JUDGE-SMOKE FAILED (${failed})` : 'JUDGE-SMOKE ok read-only no-spend');
process.exit(failed ? 1 : 0);
