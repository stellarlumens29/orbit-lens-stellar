#!/usr/bin/env node
// One-command, read-only mainnet verification (no keys, no spend):
//   node scripts/verify-mainnet.mjs
// Checks, against public endpoints only:
//   1. ALLOW authorize tx + public-endpoint settle tx succeeded on
//      Stellar mainnet (Horizon). The Orbit Guard contract explorer
//      link is printed for eyeballing; Horizon does not expose the
//      invoked contract id in plain operation JSON.
//   2. Public paid endpoint answers 402 with exact pubnet USDC terms
//      unpaid; discovery + OpenAPI live (27 Dec 2026 redeploy)
// Exits non-zero if any check fails. Nothing is signed or submitted.
const CONTRACT = 'CBFOJAVPJ4NZCBSLOHRQE475JMCEK25TY7BKF7XP7ANVMXGIEDCKRUSQ';
const ALLOW_TX = '5109263c7624f6e2db98ae2fcfb512e6898b2495994f6a30ea7697ab61111b64';
const APPROVED_TX = '56dbac126e4d774425b4ac619dc2088d24ff6b8f95504b31a2e08ff731e4525e';
const SETTLE_TX = '25c521fc42e1e1ee3c157a33b8273230ad4f85ed47ff9320c28ead2c05eae700';
const PAID_URL = 'https://orbit-lens-paid.shocking-axolotl.workers.dev/api/paid/orbit-snapshot';

let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failed++;
};
const get = async (url) => {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(20000), redirect: 'error' });
    const text = await r.text();
    if (text.length > 1048576) return { status: 0, json: null, error: 'response too large' };
    let json = null;
    try { json = JSON.parse(text); } catch { /* keep null */ }
    return { status: r.status, json, headers: r.headers };
  } catch (e) {
    return { status: 0, json: null, error: String(e.message || e) };
  }
};

console.log(`Orbit Guard contract v2 admin-distinct (mainnet): https://stellar.expert/explorer/public/contract/${CONTRACT}`);

for (const [name, hash] of [['v2 ALLOW authorize tx', ALLOW_TX], ['v2 APPROVED authorize tx', APPROVED_TX], ['paid-endpoint settle tx (rotated facilitator)', SETTLE_TX]]) {
  const tx = await get(`https://horizon.stellar.org/transactions/${hash}`);
  check(name, tx.status === 200 && tx.json?.successful === true && tx.json?.hash === hash,
    `ledger ${tx.json?.ledger ?? '?'} https://stellar.expert/explorer/public/tx/${hash}`);
}

const unpaid = await get(PAID_URL);
const accepts = unpaid.json?.accepts?.[0] || {};
// Exact terms, not just shape: a drifted amount/asset/payTo is a
// different endpoint than the one the proof files describe.
check('paid endpoint 402 unpaid, exact pubnet terms', unpaid.status === 402
  && accepts.network === 'stellar:pubnet' && accepts.scheme === 'exact'
  && accepts.amount === '100000'
  && accepts.asset === 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75'
  && accepts.payTo === 'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL',
  `${PAID_URL} amount=${accepts.amount ?? '?'} asset=${accepts.asset ?? '?'} payTo=${accepts.payTo ?? '?'}`);

const WORKER = 'https://orbit-lens-paid.shocking-axolotl.workers.dev';
const disc = await get(WORKER + '/.well-known/x402');
check('discovery manifest live', disc.status === 200
  && disc.json?.network === 'stellar:pubnet'
  && disc.json?.resources?.[0]?.amount === '100000'
  && disc.json?.resources?.[0]?.payTo === 'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL'
  && disc.json?.resources?.[0]?.asset === 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75'
  && disc.json?.guardContract === CONTRACT
  && disc.json?.resources?.[0]?.facilitator === 'GBLIFPUXIGNVJUELQ544VQAR5XEUKGBZ53KL5IHMFIRISQWS4C7IJV7I',
  `status=${disc.status}`);
const openapi = await get(WORKER + '/openapi.json');
check('openapi live', openapi.status === 200 && openapi.json?.openapi === '3.1.0',
  `status=${openapi.status}`);

console.log(failed ? `\n${failed} check(s) failed` : '\nAll mainnet checks passed (read-only, no keys used).');
process.exit(failed ? 1 : 0);
