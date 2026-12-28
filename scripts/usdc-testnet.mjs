// Testnet USDC setup with the official Stellar SDK: trustlines for agent +
// merchant, then a path payment (XLM -> USDC on the testnet DEX) so the agent
// holds real testnet USDC for x402 exact-scheme payments. Testnet only.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadKeys, ensureKeys, HORIZON_TESTNET, EXPLORER_TX } from '../src/settle.js';
import { TESTNET } from '../src/stellar.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SDK = await import('@stellar/stellar-sdk');
const keys = loadKeys() || await ensureKeys(SDK);
if (!keys?.agent?.secret || !keys?.agent?.publicKey || !keys?.merchant?.secret || !keys?.merchant?.publicKey) {
  throw new Error('local testnet keys missing agent/merchant secret, refusing');
}
for (const who of [keys.agent, keys.merchant]) {
  if (SDK.Keypair.fromSecret(who.secret).publicKey() !== who.publicKey) {
    throw new Error('local key secret does not derive stored public key, refusing');
  }
}
const server = new SDK.Horizon.Server(HORIZON_TESTNET);
const usdc = new SDK.Asset('USDC', TESTNET.usdcIssuer);

async function submit(tx) {
  const xdr = tx.toEnvelope().toXDR('base64');
  const r = await fetch(`${HORIZON_TESTNET}/transactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ tx: xdr }),
    signal: AbortSignal.timeout(30000),
  });
  const text = await r.text();
  if (text.length > 1048576) throw new Error('horizon response too large');
  const j = JSON.parse(text);
  if (!r.ok || !/^[0-9a-f]{64}$/.test(String(j.hash || ''))) throw new Error(`horizon ${r.status}: ${JSON.stringify(j).slice(0, 500)}`);
  return j;
}

async function buildAndSign(who, ops, memo) {
  const account = await server.loadAccount(who.publicKey);
  let b = new SDK.TransactionBuilder(account, { fee: SDK.BASE_FEE, networkPassphrase: SDK.Networks.TESTNET });
  for (const op of ops) b = b.addOperation(op);
  if (memo) b = b.addMemo(SDK.Memo.text(memo));
  const tx = b.setTimeout(120).build();
  tx.sign(SDK.Keypair.fromSecret(who.secret));
  return submit(tx);
}

async function balances(pub) {
  const a = await server.loadAccount(pub);
  return Array.isArray(a?.balances) ? a.balances.filter((b) => b && typeof b === 'object') : [];
}
const usdcBalance = (bs) => {
  const row = (Array.isArray(bs) ? bs : []).find((b) => b?.asset_code === 'USDC' && b?.asset_issuer === TESTNET.usdcIssuer);
  const v = typeof row?.balance === 'string' && /^\d+(\.\d{1,7})?$/.test(row.balance) ? Number(row.balance) : 0;
  return Number.isFinite(v) ? v : 0;
};
const hasTrustline = (bs) => (Array.isArray(bs) ? bs : []).some((b) => b?.asset_code === 'USDC' && b?.asset_issuer === TESTNET.usdcIssuer);

const proof = { network: TESTNET.network, usdcIssuer: TESTNET.usdcIssuer, usdcContract: TESTNET.usdcContract, txs: {} };
try {
  const priorFile = path.join(root, 'public', 'usdc-proof.json');
  if (fs.existsSync(priorFile) && fs.statSync(priorFile).size <= 1048576) {
    const prior = JSON.parse(fs.readFileSync(priorFile, 'utf8'));
    if (prior?.agent === keys.agent.publicKey && prior?.merchant === keys.merchant.publicKey
      && prior.txs && typeof prior.txs === 'object' && !Array.isArray(prior.txs)) {
      proof.txs = prior.txs;
    }
  }
} catch {}

for (const [name, who] of [['agent', keys.agent], ['merchant', keys.merchant]]) {
  if (!hasTrustline(await balances(who.publicKey))) {
    const res = await buildAndSign(who, [SDK.Operation.changeTrust({ asset: usdc })], 'orbitlens:usdc-trustline');
    proof.txs[`${name}Trustline`] = { hash: res.hash, ledger: res.ledger, explorer: EXPLORER_TX(res.hash) };
    console.log(name, 'trustline tx', res.hash);
  } else console.log(name, 'trustline already present');
}

let agentUsdc = usdcBalance(await balances(keys.agent.publicKey));
console.log('agent USDC before', agentUsdc);
if (agentUsdc < 0.2) {
  const res = await buildAndSign(keys.agent, [SDK.Operation.pathPaymentStrictReceive({
    sendAsset: SDK.Asset.native(),
    sendMax: '5.0000000',
    destination: keys.agent.publicKey,
    destAsset: usdc,
    destAmount: '1.0000000',
    path: [],
  })], 'orbitlens:buy-usdc');
  proof.txs.buyUsdc = { hash: res.hash, ledger: res.ledger, explorer: EXPLORER_TX(res.hash), destAmountUsdc: '1.0000000' };
  console.log('buy USDC tx', res.hash);
  agentUsdc = usdcBalance(await balances(keys.agent.publicKey));
}
proof.agent = keys.agent.publicKey;
proof.merchant = keys.merchant.publicKey;
proof.agentUsdc = agentUsdc;
proof.merchantUsdc = usdcBalance(await balances(keys.merchant.publicKey));
proof.at = new Date().toISOString();
for (const dir of ['public', 'docs']) {
  const file = path.join(root, dir, 'usdc-proof.json');
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(proof, null, 2));
  fs.renameSync(tmp, file);
}
console.log(JSON.stringify(proof, null, 2));
