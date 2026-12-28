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
if (!keys?.agent?.secret || !keys?.agent?.publicKey) throw new Error('no local testnet agent key; run npm run settle first');

const pre = await fetch(URL_DEMO, { signal: AbortSignal.timeout(20000), redirect: 'error' });
console.log('preflight status', pre.status);
const header = pre.headers.get('payment-required');
if (pre.status !== 402 || !header) throw new Error('demo endpoint did not answer 402 + PAYMENT-REQUIRED');
if (header.length > 65536 || !/^[A-Za-z0-9+/]+={0,2}$/.test(header)) throw new Error('PAYMENT-REQUIRED header malformed');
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
try {
  const { StrKey } = await import('@stellar/stellar-sdk');
  const ok = accept.payTo.startsWith('G') ? StrKey.isValidEd25519PublicKey(accept.payTo)
    : StrKey.isValidContract(accept.payTo);
  if (!ok) throw new Error('payTo checksum invalid');
} catch (e) {
  if (String(e.message).includes('checksum')) throw e;
  throw new Error('payTo checksum validation unavailable, refusing to pay');
}

const signer = createEd25519Signer(keys.agent.secret, TESTNET.network);
const fetchWithPayment = wrapFetchWithPaymentFromConfig(fetch, {
  schemes: [{ network: 'stellar:*', client: new ExactStellarScheme(signer) }],
  // Policy filter on the ACTUAL 402 terms the client is about to pay
  // (not just the preflight): terms cannot change amount/asset/payTo
  // between preflight and payment.
  policies: [(_version, reqs) => reqs.filter((r) => r.scheme === 'exact'
    && r.network === TESTNET.network && r.asset === TESTNET.usdcContract
    && r.payTo === accept.payTo
    && /^\d+$/.test(String(r.amount)) && BigInt(r.amount) > 0n
    && BigInt(r.amount) <= BigInt(MAX_BASE_UNITS))],
});
const timedFetch = (input, init) => fetch(input, {
  ...init, redirect: 'error',
  signal: init?.signal || AbortSignal.timeout(60000),
});
const fetchWithPaymentTimed = wrapFetchWithPaymentFromConfig(timedFetch, {
  schemes: [{ network: 'stellar:*', client: new ExactStellarScheme(signer) }],
  policies: [(_version, reqs) => reqs.filter((r) => r.scheme === 'exact'
    && r.network === TESTNET.network && r.asset === TESTNET.usdcContract
    && r.payTo === accept.payTo
    && /^\d+$/.test(String(r.amount)) && BigInt(r.amount) > 0n
    && BigInt(r.amount) <= BigInt(MAX_BASE_UNITS))],
});
const res = await fetchWithPaymentTimed(URL_DEMO);
const bodyText = (await res.text()).slice(0, 1048576);
console.log('paid status', res.status, bodyText.slice(0, 500));
const payHeader = res.headers.get('payment-response');
let settlement = null;
if (payHeader) {
  try { settlement = decodePaymentResponseHeader(payHeader); } catch { settlement = { raw: payHeader.slice(0, 200) }; }
}
console.log('settlement', JSON.stringify(settlement));
const rawTxHash = settlement?.transaction || settlement?.txHash || settlement?.hash || null;
const txHash = /^[0-9a-f]{64}$/.test(String(rawTxHash || '')) ? rawTxHash : null;
if (res.status === 200 && !txHash) throw new Error('paid 200 without valid settlement tx hash, refusing to write proof');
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
console.log(JSON.stringify(proof, null, 2));
if (res.status !== 200) process.exit(1);
for (const dir of ['public', 'docs']) {
  const file = path.join(root, dir, 'x402-proof.json');
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(proof, null, 2));
  fs.renameSync(tmp, file);
}
