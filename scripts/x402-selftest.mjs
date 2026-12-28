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
const PORT = Number(process.env.ORBIT_SELFTEST_PORT || 0) || (20000 + Math.floor(Math.random() * 20000));
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) throw new Error('invalid selftest port');
const BASE = `http://localhost:${PORT}`;
const SDK = await import('@stellar/stellar-sdk');
const keys = await ensureKeys(SDK); // creates/funds facilitator account if missing
console.log('agent', keys.agent.publicKey);
console.log('merchant', keys.merchant.publicKey);
console.log('facilitator', keys.facilitator.publicKey);

const server = spawn('node', ['server.mjs'], {
  cwd: root,
  // Isolated: loopback, no inherited token, in-memory state/index,
  // no background indexer hammering Horizon during the selftest.
  env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test',
    PORT: String(PORT), HOST: '127.0.0.1', ORBIT_TOKEN: '',
    ORBIT_MERCHANT_PUBKEY: keys.merchant.publicKey,
    ORBIT_FACILITATOR_PUBKEY: keys.facilitator.publicKey,
    ORBIT_INDEXER: 'off', ORBIT_STATE_FILE: 'none', ORBIT_INDEX_FILE: 'none' },
  stdio: 'pipe',
});
let serverExited = false;
let serverLog = '';
server.stdout.on('data', (d) => { serverLog = (serverLog + d).slice(-8192); });
server.stderr.on('data', (d) => { serverLog = (serverLog + d).slice(-8192); });
server.on('exit', () => { serverExited = true; });
try {
  let up = false;
  for (let i = 0; i < 50; i++) {
    if (serverExited) throw new Error('selftest server exited early (port ' + PORT + ' in use?)');
    try { const r = await fetch(BASE + '/api/state', { signal: AbortSignal.timeout(2000) }); if (r.ok) { up = true; break; } } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!up) throw new Error('selftest server did not come up');
  // 1. No payment -> 402 + terms
  const pre = await fetch(BASE + '/api/paid/weather', { signal: AbortSignal.timeout(10000) });
  console.log('no-payment status', pre.status);
  if (pre.status !== 402 || !pre.headers.get('payment-required')) throw new Error('expected 402 + PAYMENT-REQUIRED');

  // 2. Forged signature -> rejected, no result
  const forged = Buffer.from(JSON.stringify({
    x402Version: 2,
    accepted: JSON.parse(Buffer.from(pre.headers.get('payment-required'), 'base64').toString()).accepts[0],
    payload: { transaction: 'AAAA-forged' },
  })).toString('base64');
  const bad = await fetch(BASE + '/api/paid/weather', { headers: { 'PAYMENT-SIGNATURE': forged }, signal: AbortSignal.timeout(30000) });
  const badBody = await bad.json();
  console.log('forged status', bad.status, JSON.stringify(badBody));
  if (bad.status === 200 || badBody.result) throw new Error('FORGED PAYMENT ACCEPTED');

  // 3. Real exact-scheme payment, facilitator-verified + settled by our server
  const signer = createEd25519Signer(keys.agent.secret, TESTNET.network);
  const fetchWithPayment = wrapFetchWithPaymentFromConfig(fetch, {
    schemes: [{ network: 'stellar:*', client: new ExactStellarScheme(signer) }],
    policies: [(_version, reqs) => reqs.filter((r) => r.scheme === 'exact'
      && r.network === TESTNET.network && r.asset === TESTNET.usdcContract
      && r.payTo === keys.merchant.publicKey
      && /^\d+$/.test(String(r.amount)) && BigInt(r.amount) > 0n && BigInt(r.amount) <= 500000n)],
  });
  const timedFetch = (input, init) => fetch(input, {
    ...init, signal: init?.signal || AbortSignal.timeout(60000),
  });
  const fetchWithPaymentTimed = wrapFetchWithPaymentFromConfig(timedFetch, {
    schemes: [{ network: 'stellar:*', client: new ExactStellarScheme(signer) }],
    policies: [(_version, reqs) => reqs.filter((r) => r.scheme === 'exact'
      && r.network === TESTNET.network && r.asset === TESTNET.usdcContract
      && r.payTo === keys.merchant.publicKey
      && /^\d+$/.test(String(r.amount)) && BigInt(r.amount) > 0n && BigInt(r.amount) <= 500000n)],
  });
  const res = await fetchWithPaymentTimed(BASE + '/api/paid/weather');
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
  if (!/^[0-9a-f]{64}$/.test(String(body.txHash || ''))) throw new Error('paid response txHash invalid, refusing proof');
  for (const dir of ['public', 'docs']) {
    const file = path.join(root, dir, 'facilitator-proof.json');
    const tmp = file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(proof, null, 2));
    fs.renameSync(tmp, file);
  }
  console.log(JSON.stringify(proof, null, 2));
} catch (e) {
  if (serverLog) console.error('server log tail:\n' + serverLog);
  throw e;
} finally {
  server.kill('SIGTERM');
  await Promise.race([
    new Promise((r) => server.once('exit', r)),
    new Promise((r) => setTimeout(r, 5000)),
  ]);
  if (!serverExited) server.kill('SIGKILL');
}
