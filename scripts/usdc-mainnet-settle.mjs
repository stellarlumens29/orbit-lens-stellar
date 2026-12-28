// Mainnet USDC x402 settlement proof for Orbit Lens.
// User ACC 26 Dec 2026 23:01 WIB ("tutup settlement usdc"). HARD BUDGET:
// total additional outlay from deployer+agent <= 4 XLM, no top-up. Every
// step checks live Horizon state first and is idempotent, so a rerun after
// a crash never double-spends: merchant funding, trustlines, agent USDC
// purchase and the settlement itself are all detected on-chain / in the
// progress file before anything is submitted again.
//
// Flow: fund merchant (reserve+trustline) -> USDC trustlines agent+merchant
// -> agent buys 0.10 USDC via DEX path payment (quote-capped) -> forged
// PAYMENT-SIGNATURE rejected -> real exact-scheme 0.05 USDC payment
// verified+settled by Orbit's own facilitator code (src/facilitator.js,
// net=MAINNET) -> replay of the same payload rejected.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadKeys } from '../src/settle.js';
import { MAINNET, paymentRequired } from '../src/stellar.js';
import { verifyAndSettle } from '../src/facilitator.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SDK = await import('@stellar/stellar-sdk');
const keys = loadKeys();
if (process.env.ORBIT_CONFIRM_MAINNET_SETTLE !== '1') {
  throw new Error('set ORBIT_CONFIRM_MAINNET_SETTLE=1 to run this mainnet spend script');
}
if (!keys?.facilitator?.secret || !keys?.agent?.secret || !keys?.merchant?.secret) {
  throw new Error('local keys missing (agent/merchant/facilitator)');
}
const EXPECT = {
  facilitator: 'GBGEGVP3YMCJJZLYG4AT6VZPJWC52TWULR637HMS7SQP3DZQ6IDU7446',
  agent: 'GAWKHZ5EFZB2FLVW5K3B4B2TCFMPTTBFKEIBVXQGU5B6SNYA453EPYK6',
  merchant: 'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL',
};
for (const [role, pub] of Object.entries(EXPECT)) {
  if (keys[role]?.publicKey !== pub) throw new Error(`${role} key mismatch, refusing mainnet spend`);
}
const H = MAINNET.horizon;
const usdc = new SDK.Asset('USDC', MAINNET.usdcIssuer);
const BUDGET_XLM = 4;
const MERCHANT_FUND = '1.6000000'; // 1 reserve + 0.5 trustline + buffer
const AGENT_TOPUP = '0.7000000';
const BUY_USDC = '0.1000000';
const BUY_SENDMAX_CAP = 1.0; // XLM hard cap for the DEX purchase
const PAY_USDC = 0.05;

const progressFile = path.join(root, '.keys', 'usdc-mainnet-progress.json');
let progress = { steps: {} };
if (fs.existsSync(progressFile)) {
  if (fs.statSync(progressFile).size > 1048576) throw new Error('progress file too large, refusing');
  const parsed = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || !parsed.steps || typeof parsed.steps !== 'object' || Array.isArray(parsed.steps)) {
    throw new Error('progress file malformed, refusing mainnet spend');
  }
  progress = parsed;
  for (const [name, step] of Object.entries(progress.steps)) {
    if (!step || typeof step !== 'object' || (step.hash !== undefined
      && !/^[0-9a-f]{64}$/.test(String(step.hash)))) {
      throw new Error(`progress step ${name} malformed, refusing mainnet spend`);
    }
  }
}
const saveProgress = () => {
  const tmp = progressFile + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(progress, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, progressFile);
  try { fs.chmodSync(progressFile, 0o600); } catch {}
};

async function horizon(p) {
  const r = await fetch(H + p, { headers: { 'user-agent': 'orbit-lens-mainnet-proof' }, signal: AbortSignal.timeout(20000), redirect: 'error' });
  if (r.status === 404) return null;
  const text = await r.text();
  if (text.length > 1048576) throw new Error('horizon response too large');
  const j = JSON.parse(text);
  if (!r.ok) throw new Error(`horizon ${p} ${r.status}: ${JSON.stringify(j).slice(0, 300)}`);
  return j;
}
async function account(pub) { return horizon(`/accounts/${pub}`); }
const balRows = (a) => (Array.isArray(a?.balances) ? a.balances.filter((b) => b && typeof b === 'object') : []);
const balOf = (a, pred) => {
  const row = balRows(a).find(pred);
  const v = typeof row?.balance === 'string' && /^\d+(\.\d{1,7})?$/.test(row.balance) ? Number(row.balance) : 0;
  return Number.isFinite(v) ? v : 0;
};
const xlmOf = (a) => balOf(a, (b) => b.asset_type === 'native');
const usdcOf = (a) => balOf(a, (b) => b.asset_code === 'USDC' && b.asset_issuer === MAINNET.usdcIssuer);
const hasTrust = (a) => balRows(a).some((b) => b.asset_code === 'USDC' && b.asset_issuer === MAINNET.usdcIssuer);

async function submit(tx) {
  const xdr = tx.toEnvelope().toXDR('base64');
  const r = await fetch(`${H}/transactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'orbit-lens-mainnet-proof' },
    body: new URLSearchParams({ tx: xdr }),
    signal: AbortSignal.timeout(30000),
  });
  const text = await r.text();
  if (text.length > 1048576) throw new Error('horizon submit response too large');
  const j = JSON.parse(text);
  if (!r.ok || !/^[0-9a-f]{64}$/.test(String(j.hash || ''))) throw new Error(`horizon submit ${r.status}: ${JSON.stringify(j).slice(0, 500)}`);
  return j;
}
async function buildSignSubmit(who, ops, memo) {
  const acct = await new SDK.Horizon.Server(H).loadAccount(who.publicKey);
  let b = new SDK.TransactionBuilder(acct, { fee: SDK.BASE_FEE, networkPassphrase: SDK.Networks.PUBLIC });
  for (const op of ops) b = b.addOperation(op);
  if (memo) b = b.addMemo(SDK.Memo.text(memo));
  const tx = b.setTimeout(120).build();
  tx.sign(SDK.Keypair.fromSecret(who.secret));
  return submit(tx);
}
const explorerTx = (h) => `https://stellar.expert/explorer/public/tx/${h}`;
async function recordStep(name, res, extra = {}) {
  // Horizon can lag the RPC by a few ledgers; retry before recording nulls.
  let tx = null;
  for (let i = 0; i < 10 && !tx; i++) {
    tx = await horizon(`/transactions/${res.hash}`);
    if (!tx) await new Promise((r) => setTimeout(r, 2000));
  }
  progress.steps[name] = {
    hash: res.hash, ledger: res.ledger ?? tx?.ledger,
    fee_charged_stroops: tx?.fee_charged ?? null,
    fee_charged_xlm: tx ? (Number(tx.fee_charged) / 1e7).toFixed(7) : null,
    successful: tx?.successful ?? null, explorer: explorerTx(res.hash), ...extra,
  };
  saveProgress();
  console.log(name, res.hash, 'fee', progress.steps[name].fee_charged_xlm, 'XLM');
}

// ---- preflight balances + budget projection (no spend yet) ----
const start = {
  deployer: await account(EXPECT.facilitator),
  agent: await account(EXPECT.agent),
  merchant: await account(EXPECT.merchant),
};
console.log('start deployer', xlmOf(start.deployer), 'agent', xlmOf(start.agent),
  'merchant', start.merchant ? xlmOf(start.merchant) : 'unfunded');
if (xlmOf(start.deployer) < 3) throw new Error('deployer balance too low for budget plan, stopping');

// DEX quote for the USDC purchase, before any spend.
const quote = await horizon(`/paths/strict-receive?source_assets=native&destination_asset_type=credit_alphanum4&destination_asset_code=USDC&destination_asset_issuer=${MAINNET.usdcIssuer}&destination_amount=${BUY_USDC}`);
const quoteRecords = Array.isArray(quote?._embedded?.records) ? quote._embedded.records : [];
const direct = quoteRecords.filter((r) => r && Array.isArray(r.path) && r.path.length === 0
    && /^\d+(\.\d{1,7})?$/.test(String(r.source_amount || '')))
  .sort((a, b) => Number(a.source_amount) - Number(b.source_amount))[0];
if (!direct) throw new Error('no direct XLM->USDC path, stopping before spend');
const quoteXlm = Number(direct.source_amount);
console.log('quote', BUY_USDC, 'USDC =', quoteXlm, 'XLM direct path');
if (!Number.isFinite(quoteXlm) || quoteXlm <= 0 || quoteXlm > BUY_SENDMAX_CAP) throw new Error(`quote ${quoteXlm} XLM above cap ${BUY_SENDMAX_CAP}, stopping`);
const projected = (start.merchant ? 0 : Number(MERCHANT_FUND)) + Number(AGENT_TOPUP) + quoteXlm + 0.05;
console.log('projected outlay', projected.toFixed(4), 'XLM of budget', BUDGET_XLM);
if (projected > BUDGET_XLM) throw new Error('projected outlay above hard budget, stopping');

// ---- 1. fund merchant ----
if (!start.merchant) {
  const res = await buildSignSubmit(keys.facilitator, [SDK.Operation.createAccount({
    destination: EXPECT.merchant, startingBalance: MERCHANT_FUND,
  })], 'orbitlens:fund-merchant');
  await recordStep('fund_merchant', res, { amount_xlm: MERCHANT_FUND });
} else console.log('merchant already funded', xlmOf(start.merchant));

// ---- 2. trustlines ----
for (const [name, who] of [['agent', keys.agent], ['merchant', keys.merchant]]) {
  const a = await account(who.publicKey);
  if (!hasTrust(a)) {
    const res = await buildSignSubmit(who, [SDK.Operation.changeTrust({ asset: usdc })], 'orbitlens:usdc-trustline');
    await recordStep(`${name}_trustline`, res);
  } else console.log(name, 'trustline already present');
}

// ---- 3. top up agent if its spendable XLM cannot cover the purchase ----
// Spendable = balance - reserve(1 + 0.5/subentry).
let agentAcct = await account(EXPECT.agent);
const spendable = xlmOf(agentAcct) - (1 + 0.5 * (Number.isSafeInteger(agentAcct?.subentry_count) ? agentAcct.subentry_count : 0));
console.log('agent spendable', spendable.toFixed(7), 'USDC held', usdcOf(agentAcct));
if (usdcOf(agentAcct) < PAY_USDC && spendable < quoteXlm * 1.02 + 0.01) {
  const res = await buildSignSubmit(keys.facilitator, [SDK.Operation.payment({
    destination: EXPECT.agent, asset: SDK.Asset.native(), amount: AGENT_TOPUP,
  })], 'orbitlens:topup-agent');
  await recordStep('topup_agent', res, { amount_xlm: AGENT_TOPUP });
  agentAcct = await account(EXPECT.agent);
}

// ---- 4. agent buys USDC on the DEX (strict-receive, sendMax capped) ----
if (usdcOf(agentAcct) < PAY_USDC) {
  const sendMax = Math.min(BUY_SENDMAX_CAP, quoteXlm * 1.02).toFixed(7);
  const res = await buildSignSubmit(keys.agent, [SDK.Operation.pathPaymentStrictReceive({
    sendAsset: SDK.Asset.native(), sendMax, destination: EXPECT.agent,
    destAsset: usdc, destAmount: BUY_USDC, path: [],
  })], 'orbitlens:buy-usdc');
  await recordStep('buy_usdc', res, { dest_amount_usdc: BUY_USDC, send_max_xlm: sendMax, quote_xlm: quoteXlm });
  agentAcct = await account(EXPECT.agent);
  console.log('agent USDC after buy', usdcOf(agentAcct));
}
if (usdcOf(agentAcct) < PAY_USDC) throw new Error('agent USDC still below payment amount, stopping');

// ---- 5. x402 exact settlement via Orbit facilitator code on mainnet ----
const terms = paymentRequired({
  resource: '/api/paid/weather', description: 'Weather nowcast (mainnet settlement proof)',
  amountUsdc: PAY_USDC, payTo: EXPECT.merchant, net: MAINNET,
});
const requirements = terms.accepts[0];
console.log('requirements', JSON.stringify(requirements));

// 5a. forged payload must be rejected (no spend)
const forged = Buffer.from(JSON.stringify({
  x402Version: 2, accepted: requirements, payload: { transaction: 'AAAA-forged' },
})).toString('base64');
const forgedRes = await verifyAndSettle(forged, requirements, { net: MAINNET });
console.log('forged result', JSON.stringify(forgedRes));
if (forgedRes.ok) throw new Error('FORGED PAYMENT ACCEPTED ON MAINNET');

// 5b. real payment payload from the agent, settled by the facilitator
let settleRes = null;
if (progress.steps.settle?.hash) {
  const recorded = await horizon(`/transactions/${progress.steps.settle.hash}`);
  const ops = recorded?.successful === true
    ? await horizon(`/transactions/${progress.steps.settle.hash}/operations?limit=200`) : null;
  const opRows = Array.isArray(ops?._embedded?.records) ? ops._embedded.records : [];
  const paid = opRows.some((o) => o && (o.to === EXPECT.merchant || o.destination === EXPECT.merchant)
    && (o.asset_code === 'USDC' || o.asset === MAINNET.usdcContract)
    && Number(o.amount) >= PAY_USDC);
  if (!recorded?.successful || !paid) {
    throw new Error('recorded settle hash does not verify on-chain (successful USDC payment to merchant), refusing to trust progress file');
  }
  settleRes = { ok: true, txHash: progress.steps.settle.hash, payer: EXPECT.agent, facilitator: EXPECT.facilitator, network: MAINNET.network, explorer: explorerTx(progress.steps.settle.hash) };
}
let header = null;
if (!settleRes) {
  const { createEd25519Signer, ExactStellarScheme } = await import('@x402/stellar');
  const signer = createEd25519Signer(keys.agent.secret, MAINNET.network);
  const client = new ExactStellarScheme(signer, { url: MAINNET.rpc, horizonUrl: H });
  const partial = await client.createPaymentPayload(2, requirements);
  const payload = { x402Version: 2, accepted: requirements, payload: partial.payload };
  header = Buffer.from(JSON.stringify(payload)).toString('base64');
  settleRes = await verifyAndSettle(header, requirements, { net: MAINNET });
  console.log('settle result', JSON.stringify(settleRes));
  if (!settleRes.ok) throw new Error('mainnet settle failed: ' + settleRes.error);
  await recordStep('settle', { hash: settleRes.txHash }, { amount_usdc: PAY_USDC });
}

// 5c. replay of the same payload must be rejected (no second spend)
let replayRes = null;
if (header) {
  replayRes = await verifyAndSettle(header, requirements, { net: MAINNET });
  console.log('replay result', JSON.stringify(replayRes));
  if (replayRes.ok) throw new Error('REPLAY ACCEPTED ON MAINNET');
}

// ---- final balances + proof ----
const end = {
  deployer: await account(EXPECT.facilitator),
  agent: await account(EXPECT.agent),
  merchant: await account(EXPECT.merchant),
};
const proof = {
  network: MAINNET.network,
  endpoint: '/api/paid/weather (self-hosted facilitator, mainnet proof script)',
  scheme: 'exact',
  asset: MAINNET.usdcContract,
  usdcIssuer: MAINNET.usdcIssuer,
  amountUsdc: PAY_USDC,
  payer: EXPECT.agent,
  payTo: EXPECT.merchant,
  facilitator: EXPECT.facilitator,
  guardContract: 'CCK5PKUXLMPMWMKNBODSLXVBW7TWJMTUOY743B2LJNAHJGGRKMFWTC4I',
  forgedSignatureRejected: !forgedRes.ok,
  forgedError: forgedRes.error || null,
  replayRejected: replayRes ? !replayRes.ok : null,
  replayError: replayRes?.error || null,
  txHash: settleRes.txHash,
  explorer: settleRes.explorer,
  dexQuote: { buyUsdc: BUY_USDC, quoteXlm, path: 'direct XLM->USDC' },
  steps: progress.steps,
  balances_start_xlm: { deployer: xlmOf(start.deployer), agent: xlmOf(start.agent), merchant: start.merchant ? xlmOf(start.merchant) : 0 },
  balances_end: {
    deployer: { xlm: xlmOf(end.deployer), usdc: usdcOf(end.deployer) },
    agent: { xlm: xlmOf(end.agent), usdc: usdcOf(end.agent) },
    merchant: { xlm: xlmOf(end.merchant), usdc: usdcOf(end.merchant) },
  },
  budget_xlm: BUDGET_XLM,
  at: new Date().toISOString(),
};
for (const dir of ['public', 'docs']) {
  const file = path.join(root, dir, 'usdc-mainnet-proof.json');
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(proof, null, 2));
  fs.renameSync(tmp, file);
}
console.log(JSON.stringify(proof, null, 2));
