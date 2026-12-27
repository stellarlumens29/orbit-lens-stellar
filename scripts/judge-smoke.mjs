#!/usr/bin/env node
// Judge smoke: read-only, no keys, nothing spent. Checks the live
// unpaid 402 terms EXACTLY (network, scheme, amount, asset, payTo,
// timeout) plus discovery + OpenAPI (live since the 27 Dec 2026
// worker redeploy, verified 200). Any drift fails the smoke — terms
// a judge cannot trust are worse than no smoke at all.
const base = (process.env.ORBIT_ENDPOINT
  || 'https://orbit-lens-paid.shocking-axolotl.workers.dev').replace(/\/$/, '');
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
  const r = await fetch(base + path, { signal: AbortSignal.timeout(20000) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep null */ }
  return { status: r.status, json, headers: r.headers };
};

const paid = await get('/api/paid/orbit-snapshot');
check('paid unpaid 402', paid.status === 402, `status=${paid.status}`);
const accept = paid.json?.accepts?.[0] || {};
for (const [k, v] of Object.entries(EXPECT)) {
  check(`terms ${k}`, accept[k] === v, `${accept[k]} (expected ${v})`);
}
check('PAYMENT-REQUIRED header present',
  Boolean(paid.headers.get('payment-required')));

const disc = await get('/.well-known/x402');
check('discovery 200', disc.status === 200, `status=${disc.status}`);
check('discovery terms match paid terms',
  disc.json?.resources?.[0]?.amount === EXPECT.amount
  && disc.json?.resources?.[0]?.payTo === EXPECT.payTo
  && disc.json?.network === EXPECT.network);

const openapi = await get('/openapi.json');
check('openapi 200 + 3.1', openapi.status === 200
  && openapi.json?.openapi === '3.1.0'
  && Boolean(openapi.json?.paths?.['/api/paid/orbit-snapshot']),
  `status=${openapi.status}`);

console.log(failed ? `JUDGE-SMOKE FAILED (${failed})` : 'JUDGE-SMOKE ok read-only no-spend');
process.exit(failed ? 1 : 0);
