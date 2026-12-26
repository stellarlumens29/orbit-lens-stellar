// Pay Stellar's official x402 demo endpoint on TESTNET with the exact scheme:
// preflight the 402 terms (network, SEP-41 USDC contract, amount cap), then
// let @x402/fetch + @x402/stellar sign the Soroban auth entry and retry.
// Facilitator settles; we record the payment-response tx hash as proof.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadKeys, EXPLORER_TX } from '../src/settle.js';
import { TESTNET } from '../src/stellar.js';
import { createEd25519Signer, ExactStellarScheme } from '@x402/stellar';
import { wrapFetchWithPaymentFromConfig, decodePaymentResponseHeader } from '@x402/fetch';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const URL_DEMO = 'https://stellar.org/x402-demo/api/protected/testnet';
const MAX_BASE_UNITS = 500_000; // 0.05 USDC hard cap, policy-gate style

const keys = loadKeys();
if (!keys) throw new Error('no local testnet key; run npm run settle first');

const pre = await fetch(URL_DEMO, { signal: AbortSignal.timeout(20000) });
console.log('preflight status', pre.status);
const header = pre.headers.get('payment-required');
if (pre.status !== 402 || !header) throw new Error('demo endpoint did not answer 402 + PAYMENT-REQUIRED');
const terms = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
const accept = terms.accepts?.[0];
console.log('terms', JSON.stringify(accept));
if (!accept || accept.scheme !== 'exact' || accept.network !== TESTNET.network) throw new Error('unexpected scheme/network');
if (accept.asset !== TESTNET.usdcContract) throw new Error('unexpected asset contract');
// Strict integer amount: Number('garbage') is NaN and NaN > cap is
// false, which would wave an unparseable amount through the cap.
if (!/^\d+$/.test(String(accept.amount)) || BigInt(accept.amount) <= 0n
  || BigInt(accept.amount) > BigInt(MAX_BASE_UNITS)) {
  throw new Error('amount missing/invalid/above policy cap, refusing to pay');
}
if (!/^[GC][A-Z2-7]{55}$/.test(String(accept.payTo || ''))) throw new Error('unexpected payTo');

const signer = createEd25519Signer(keys.agent.secret, TESTNET.network);
const fetchWithPayment = wrapFetchWithPaymentFromConfig(fetch, {
  schemes: [{ network: 'stellar:*', client: new ExactStellarScheme(signer) }],
  // Policy filter on the ACTUAL 402 terms the client is about to pay
  // (not just the preflight): terms cannot change amount/asset/payTo
  // between preflight and payment.
  policies: [(_version, reqs) => reqs.filter((r) => r.scheme === 'exact'
    && r.network === TESTNET.network && r.asset === TESTNET.usdcContract
    && r.payTo === accept.payTo
    && /^\d+$/.test(String(r.amount)) && BigInt(r.amount) <= BigInt(MAX_BASE_UNITS))],
});
const res = await fetchWithPayment(URL_DEMO);
const bodyText = await res.text();
console.log('paid status', res.status, bodyText.slice(0, 500));
const payHeader = res.headers.get('payment-response');
let settlement = null;
if (payHeader) {
  try { settlement = decodePaymentResponseHeader(payHeader); } catch { settlement = { raw: payHeader.slice(0, 200) }; }
}
console.log('settlement', JSON.stringify(settlement));
const txHash = settlement?.transaction || settlement?.txHash || settlement?.hash || null;
const proof = {
  network: TESTNET.network,
  endpoint: URL_DEMO,
  scheme: 'exact',
  asset: TESTNET.usdcContract,
  amountBaseUnits: accept.amount,
  amountUsdc: Number(accept.amount) / 10 ** TESTNET.usdcDecimals,
  payTo: accept.payTo,
  payer: keys.agent.publicKey,
  httpStatus: res.status,
  txHash,
  explorer: txHash ? EXPLORER_TX(txHash) : null,
  settlement,
  at: new Date().toISOString(),
};
for (const dir of ['public', 'docs']) {
  fs.writeFileSync(path.join(root, dir, 'x402-proof.json'), JSON.stringify(proof, null, 2));
}
console.log(JSON.stringify(proof, null, 2));
if (res.status !== 200) process.exit(1);
