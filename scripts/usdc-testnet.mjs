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
  const j = await r.json();
  if (!r.ok) throw new Error(`horizon ${r.status}: ${JSON.stringify(j).slice(0, 500)}`);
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
  return a.balances;
}
const usdcBalance = (bs) => Number(bs.find((b) => b.asset_code === 'USDC' && b.asset_issuer === TESTNET.usdcIssuer)?.balance || 0);
const hasTrustline = (bs) => bs.some((b) => b.asset_code === 'USDC' && b.asset_issuer === TESTNET.usdcIssuer);

const proof = { network: TESTNET.network, usdcIssuer: TESTNET.usdcIssuer, usdcContract: TESTNET.usdcContract, txs: {} };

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
  fs.writeFileSync(path.join(root, dir, 'usdc-proof.json'), JSON.stringify(proof, null, 2));
}
console.log(JSON.stringify(proof, null, 2));
