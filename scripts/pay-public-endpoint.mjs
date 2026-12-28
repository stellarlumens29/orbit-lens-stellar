// Pay the PUBLIC Orbit Lens paid endpoint on Stellar mainnet.
// GET 402 -> agent buys a little USDC on the DEX if needed (quote-capped)
// -> x402 exact payload -> GET with PAYMENT-SIGNATURE -> 200 -> replay of
// the same header must be rejected by the public endpoint -> forged too.
// HARD BUDGET: total additional spend <= 1 XLM.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadKeys } from '../src/settle.js';
import { MAINNET } from '../src/stellar.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ENDPOINT = 'https://orbit-lens-paid.shocking-axolotl.workers.dev/api/paid/orbit-snapshot';
const SDK = await import('@stellar/stellar-sdk');
const keys = loadKeys();
if (!keys?.agent?.secret || !keys?.facilitator?.secret || !keys?.merchant?.publicKey) {
  throw new Error('local keys missing/invalid, refusing mainnet spend script');
}
if (process.env.ORBIT_CONFIRM_MAINNET_PAY !== '1') {
  throw new Error('set ORBIT_CONFIRM_MAINNET_PAY=1 to run this mainnet spend script (rerun pays again)');
}
const EXPECT = {
  facilitator: 'GBGEGVP3YMCJJZLYG4AT6VZPJWC52TWULR637HMS7SQP3DZQ6IDU7446',
  agent: 'GAWKHZ5EFZB2FLVW5K3B4B2TCFMPTTBFKEIBVXQGU5B6SNYA453EPYK6',
  merchant: 'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL',
};
for (const [role, pub] of Object.entries(EXPECT)) {
  if (keys[role]?.publicKey !== pub) throw new Error(`${role} key mismatch, refusing`);
}
const H = MAINNET.horizon;
const usdc = new SDK.Asset('USDC', MAINNET.usdcIssuer);
async function horizon(p) {
  const r = await fetch(H + p, { signal: AbortSignal.timeout(20000), redirect: 'error' });
  if (r.status === 404) return null;
  const text = await r.text();
  if (text.length > 1048576) throw new Error('horizon response too large');
  const j = JSON.parse(text);
  if (!r.ok) throw new Error(`horizon ${p} ${r.status}`);
  return j;
}
const account = (pub) => horizon(`/accounts/${pub}`);
const bal = (a, pred) => {
  const rows = Array.isArray(a?.balances) ? a.balances : [];
  const row = rows.find((b) => b && typeof b === 'object' && pred(b));
  const v = typeof row?.balance === 'string' && /^\d+(\.\d{1,7})?$/.test(row.balance)
    ? Number(row.balance) : 0;
  return Number.isFinite(v) ? v : 0;
};
const xlmOf = (a) => bal(a, (b) => b.asset_type === 'native');
const usdcOf = (a) => bal(a, (b) => b.asset_code === 'USDC' && b.asset_issuer === MAINNET.usdcIssuer);

const start = { facilitator: await account(EXPECT.facilitator), agent: await account(EXPECT.agent), merchant: await account(EXPECT.merchant) };
console.log('start xlm facilitator', xlmOf(start.facilitator), 'agent', xlmOf(start.agent), 'usdc agent', usdcOf(start.agent), 'merchant usdc', usdcOf(start.merchant));

// 1. Public 402
const r402 = await fetch(ENDPOINT, { signal: AbortSignal.timeout(30000) });
const body402 = await r402.json();
console.log('public no-pay status', r402.status, JSON.stringify(body402.accepts));
if (r402.status !== 402) throw new Error('expected public 402');
const requirements = body402.accepts[0];
if (requirements.network !== 'stellar:pubnet' || requirements.asset !== MAINNET.usdcContract
  || requirements.payTo !== EXPECT.merchant || requirements.amount !== '100000') {
  throw new Error('public terms mismatch: ' + JSON.stringify(requirements));
}

// 2. Forged must be rejected by the public endpoint (no spend)
const forged = Buffer.from(JSON.stringify({
  x402Version: 2, accepted: requirements, payload: { transaction: 'AAAA-forged' },
})).toString('base64');
const rForged = await fetch(ENDPOINT, { headers: { 'payment-signature': forged }, signal: AbortSignal.timeout(60000) });
const forgedBody = await rForged.json();
console.log('public forged status', rForged.status, JSON.stringify(forgedBody));
if (rForged.status === 200) throw new Error('FORGED ACCEPTED BY PUBLIC ENDPOINT');

// 3. Agent buys 0.10 USDC if it holds < 0.01 (quote-capped; sendMax <=0.95 XLM, fees counted in budget check below)
let buyStep = null;
let agentAcct = await account(EXPECT.agent);
if (usdcOf(agentAcct) < 0.01) {
  const quote = await horizon(`/paths/strict-receive?source_assets=native&destination_asset_type=credit_alphanum4&destination_asset_code=USDC&destination_asset_issuer=${MAINNET.usdcIssuer}&destination_amount=0.1000000`);
  const quoteRecords = Array.isArray(quote?._embedded?.records) ? quote._embedded.records : [];
  const direct = quoteRecords.filter((r) => r && Array.isArray(r.path) && r.path.length === 0
    && /^\d+(\.\d{1,7})?$/.test(String(r.source_amount || '')))
    .sort((a, b) => Number(a.source_amount) - Number(b.source_amount))[0];
  if (!direct) throw new Error('no direct XLM->USDC path');
  const quoteXlm = Number(direct.source_amount);
  console.log('quote 0.10 USDC =', quoteXlm, 'XLM');
  if (!Number.isFinite(quoteXlm) || quoteXlm <= 0 || quoteXlm > 0.95) throw new Error('quote above 0.95 XLM cap, stopping');
  const sendMax = Math.min(0.95, quoteXlm * 1.02);
  if (sendMax + 0.01 > 1) throw new Error('buy sendMax + fees would exceed 1 XLM hard budget, stopping');
  // Top up agent from facilitator if spendable XLM cannot cover the buy
  // (internal transfer, net burn stays the DEX cost + fees, under 1 XLM).
  const subentries = Number.isSafeInteger(agentAcct?.subentry_count) ? agentAcct.subentry_count : 0;
  const spendable = xlmOf(agentAcct) - (1 + 0.5 * subentries);
  if (spendable < quoteXlm * 1.02 + 0.01) {
    const facct = await new SDK.Horizon.Server(H).loadAccount(EXPECT.facilitator);
    const ttx = new SDK.TransactionBuilder(facct, { fee: SDK.BASE_FEE, networkPassphrase: SDK.Networks.PUBLIC })
      .addOperation(SDK.Operation.payment({
        destination: EXPECT.agent, asset: SDK.Asset.native(), amount: '0.7000000',
      }))
      .addMemo(SDK.Memo.text('orbitlens:topup-agent-public'))
      .setTimeout(120).build();
    ttx.sign(SDK.Keypair.fromSecret(keys.facilitator.secret));
    const tr = await fetch(`${H}/transactions`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ tx: ttx.toEnvelope().toXDR('base64') }),
      signal: AbortSignal.timeout(30000),
    });
    const tj = await tr.json();
    if (!tr.ok || !tj.hash) throw new Error('topup failed ' + JSON.stringify(tj).slice(0, 300));
    console.log('topup_agent', tj.hash);
  }
  const acct = await new SDK.Horizon.Server(H).loadAccount(EXPECT.agent);
  const tx = new SDK.TransactionBuilder(acct, { fee: SDK.BASE_FEE, networkPassphrase: SDK.Networks.PUBLIC })
    .addOperation(SDK.Operation.pathPaymentStrictReceive({
      sendAsset: SDK.Asset.native(), sendMax: sendMax.toFixed(7),
      destination: EXPECT.agent, destAsset: usdc, destAmount: '0.1000000', path: [],
    }))
    .addMemo(SDK.Memo.text('orbitlens:buy-usdc-public'))
    .setTimeout(120).build();
  tx.sign(SDK.Keypair.fromSecret(keys.agent.secret));
  const r = await fetch(`${H}/transactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ tx: tx.toEnvelope().toXDR('base64') }),
    signal: AbortSignal.timeout(30000),
  });
  const j = await r.json();
  if (!r.ok || !j.hash) throw new Error('buy submit failed ' + JSON.stringify(j).slice(0, 400));
  buyStep = { hash: j.hash, quoteXlm, destUsdc: 0.10, explorer: `https://stellar.expert/explorer/public/tx/${j.hash}` };
  console.log('buy_usdc', j.hash);
  agentAcct = await account(EXPECT.agent);
  console.log('agent usdc after buy', usdcOf(agentAcct));
}
if (usdcOf(agentAcct) < 0.01) throw new Error('agent USDC below price, stopping');

// 4. Real payment through the public endpoint
const { createEd25519Signer, ExactStellarScheme } = await import('@x402/stellar');
const signer = createEd25519Signer(keys.agent.secret, MAINNET.network);
const client = new ExactStellarScheme(signer, { url: MAINNET.rpc, horizonUrl: H });
const partial = await client.createPaymentPayload(2, requirements);
const payload = { x402Version: 2, accepted: requirements, payload: partial.payload };
const header = Buffer.from(JSON.stringify(payload)).toString('base64');
const r200 = await fetch(ENDPOINT, { headers: { 'payment-signature': header }, signal: AbortSignal.timeout(90000) });
const body200 = await r200.json();
console.log('public paid status', r200.status, JSON.stringify(body200).slice(0, 600));
if (r200.status !== 200 || !body200.txHash) throw new Error('public paid request failed');

// 5. Replay same header must be rejected by the public endpoint
const rReplay = await fetch(ENDPOINT, { headers: { 'payment-signature': header }, signal: AbortSignal.timeout(60000) });
const replayBody = await rReplay.json();
console.log('public replay status', rReplay.status, JSON.stringify(replayBody));
if (rReplay.status === 200) throw new Error('REPLAY ACCEPTED BY PUBLIC ENDPOINT');

// 6. Verify settle tx on Horizon + final balances
let settleTx = null;
for (let i = 0; i < 10 && !settleTx; i++) {
  settleTx = await horizon(`/transactions/${body200.txHash}`);
  if (!settleTx) await new Promise((r) => setTimeout(r, 2000));
}
const end = { facilitator: await account(EXPECT.facilitator), agent: await account(EXPECT.agent), merchant: await account(EXPECT.merchant) };
const proof = {
  endpoint: ENDPOINT,
  network: MAINNET.network,
  priceUsdc: 0.01,
  asset: MAINNET.usdcContract,
  usdcIssuer: MAINNET.usdcIssuer,
  payer: EXPECT.agent,
  payTo: EXPECT.merchant,
  facilitator: EXPECT.facilitator,
  guardContract: 'CCK5PKUXLMPMWMKNBODSLXVBW7TWJMTUOY743B2LJNAHJGGRKMFWTC4I',
  public402: { status: r402.status, accepts: body402.accepts },
  forgedRejected: { status: rForged.status, error: forgedBody.error || null },
  buyUsdc: buyStep,
  paid200: { status: r200.status, txHash: body200.txHash, explorer: body200.explorer },
  replayRejected: { status: rReplay.status, error: replayBody.error || null },
  settleTxSuccessful: settleTx?.successful ?? null,
  settleFeeStroops: settleTx?.fee_charged ?? null,
  balances_start: {
    facilitator: { xlm: xlmOf(start.facilitator) },
    agent: { xlm: xlmOf(start.agent), usdc: usdcOf(start.agent) },
    merchant: { xlm: xlmOf(start.merchant), usdc: usdcOf(start.merchant) },
  },
  balances_end: {
    facilitator: { xlm: xlmOf(end.facilitator) },
    agent: { xlm: xlmOf(end.agent), usdc: usdcOf(end.agent) },
    merchant: { xlm: xlmOf(end.merchant), usdc: usdcOf(end.merchant) },
  },
  at: new Date().toISOString(),
};
for (const dir of ['public', 'docs']) {
  const file = path.join(root, dir, 'paid-endpoint-proof.json');
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(proof, null, 2));
  fs.renameSync(tmp, file);
}
console.log(JSON.stringify(proof, null, 2));
