#!/usr/bin/env node
// One-command, read-only mainnet verification (no keys, no spend):
//   node scripts/verify-mainnet.mjs
// Checks, against public endpoints only:
//   1. ALLOW authorize tx + public-endpoint settle tx succeeded on
//      Stellar mainnet (Horizon). The Orbit Guard contract explorer
//      link is printed for eyeballing; Horizon does not expose the
//      invoked contract id in plain operation JSON.
//   2. Public paid endpoint answers 402 with pubnet USDC terms unpaid
// Exits non-zero if any check fails. Nothing is signed or submitted.
const CONTRACT = 'CCK5PKUXLMPMWMKNBODSLXVBW7TWJMTUOY743B2LJNAHJGGRKMFWTC4I';
const ALLOW_TX = '55be1c69e12a4c4f9897d913fb69d598482238197781bb7d1d2e2ee0609d8c7f';
const SETTLE_TX = 'c1b923143c76b0f9a09bb13c5aded43781b442130513cb070dbe633f412e7bc8';
const PAID_URL = 'https://orbit-lens-paid.shocking-axolotl.workers.dev/api/paid/orbit-snapshot';

let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failed++;
};
const get = async (url) => {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* keep null */ }
    return { status: r.status, json, headers: r.headers };
  } catch (e) {
    return { status: 0, json: null, error: String(e.message || e) };
  }
};

console.log(`Orbit Guard contract (mainnet): https://stellar.expert/explorer/public/contract/${CONTRACT}`);

for (const [name, hash] of [['ALLOW authorize tx', ALLOW_TX], ['paid-endpoint settle tx', SETTLE_TX]]) {
  const tx = await get(`https://horizon.stellar.org/transactions/${hash}`);
  check(name, tx.status === 200 && tx.json?.successful === true,
    `ledger ${tx.json?.ledger ?? '?'} https://stellar.expert/explorer/public/tx/${hash}`);
}

const unpaid = await get(PAID_URL);
const accepts = unpaid.json?.accepts?.[0] || {};
check('paid endpoint 402 unpaid', unpaid.status === 402
  && accepts.network === 'stellar:pubnet' && accepts.scheme === 'exact',
  `${PAID_URL} amount=${accepts.amount ?? '?'} asset=${accepts.asset ?? '?'}`);

console.log(failed ? `\n${failed} check(s) failed` : '\nAll mainnet checks passed (read-only, no keys used).');
process.exit(failed ? 1 : 0);
