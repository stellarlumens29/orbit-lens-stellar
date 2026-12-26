// End-to-end facilitator proof: pay Orbit Lens's OWN /api/paid/weather
// endpoint with the local agent key. The server's self-hosted facilitator
// must verify + settle the exact-scheme USDC payment on Stellar testnet
// before delivering. Also proves a forged PAYMENT-SIGNATURE unlocks nothing.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadKeys, ensureKeys, EXPLORER_TX } from '../src/settle.js';
import { TESTNET } from '../src/stellar.js';
import { createEd25519Signer, ExactStellarScheme } from '@x402/stellar';
import { wrapFetchWithPaymentFromConfig, decodePaymentResponseHeader } from '@x402/fetch';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = 4199;
const BASE = `http://localhost:${PORT}`;
const SDK = await import('@stellar/stellar-sdk');
const keys = await ensureKeys(SDK); // creates/funds facilitator account if missing
console.log('agent', keys.agent.publicKey);
console.log('merchant', keys.merchant.publicKey);
console.log('facilitator', keys.facilitator.publicKey);

const server = spawn('node', ['server.mjs'], {
  cwd: root, env: { ...process.env, PORT: String(PORT) }, stdio: 'pipe',
});
try {
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(BASE + '/api/state'); if (r.ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  // 1. No payment -> 402 + terms
  const pre = await fetch(BASE + '/api/paid/weather');
  console.log('no-payment status', pre.status);
  if (pre.status !== 402 || !pre.headers.get('payment-required')) throw new Error('expected 402 + PAYMENT-REQUIRED');

  // 2. Forged signature -> rejected, no result
  const forged = Buffer.from(JSON.stringify({
    x402Version: 2,
    accepted: JSON.parse(Buffer.from(pre.headers.get('payment-required'), 'base64').toString()).accepts[0],
    payload: { transaction: 'AAAA-forged' },
  })).toString('base64');
  const bad = await fetch(BASE + '/api/paid/weather', { headers: { 'PAYMENT-SIGNATURE': forged } });
  const badBody = await bad.json();
  console.log('forged status', bad.status, JSON.stringify(badBody));
  if (bad.status === 200 || badBody.result) throw new Error('FORGED PAYMENT ACCEPTED');

  // 3. Real exact-scheme payment, facilitator-verified + settled by our server
  const signer = createEd25519Signer(keys.agent.secret, TESTNET.network);
  const fetchWithPayment = wrapFetchWithPaymentFromConfig(fetch, {
    schemes: [{ network: 'stellar:*', client: new ExactStellarScheme(signer) }],
  });
  const res = await fetchWithPayment(BASE + '/api/paid/weather');
  const body = await res.json();
  console.log('paid status', res.status, JSON.stringify(body));
  if (res.status !== 200 || !body.txHash) throw new Error('real payment not settled');
  let settlement = null;
  const payHeader = res.headers.get('payment-response');
  if (payHeader) { try { settlement = decodePaymentResponseHeader(payHeader); } catch {} }

  const proof = {
    network: TESTNET.network,
    endpoint: '/api/paid/weather (self-hosted facilitator)',
    scheme: 'exact',
    asset: TESTNET.usdcContract,
    amountUsdc: 0.05,
    payer: keys.agent.publicKey,
    payTo: keys.merchant.publicKey,
    facilitator: keys.facilitator.publicKey,
    forgedSignatureRejected: true,
    httpStatus: res.status,
    txHash: body.txHash,
    explorer: EXPLORER_TX(body.txHash),
    settlement,
    at: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(root, 'public', 'facilitator-proof.json'), JSON.stringify(proof, null, 2));
  console.log(JSON.stringify(proof, null, 2));
} finally {
  server.kill();
}
