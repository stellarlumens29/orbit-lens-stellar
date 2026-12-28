#!/usr/bin/env node
// Live testnet proof of on-chain policy enforcement via multisig threshold.
// 1. Fresh agent + guard + merchant keypairs (friendbot funded, testnet only).
// 2. Agent account: master weight 1, guard signer weight 1, med threshold 2.
// 3. DENY case: payment signed by agent alone -> network rejects tx_bad_auth.
// 4. ALLOW case: policy ALLOW -> guard co-signs -> payment settles, receipt
//    hash anchored in memo. Writes public/enforcement-proof.json (no secrets).
import { writeFileSync, mkdirSync, renameSync } from 'node:fs';
const StellarSdk = await import('@stellar/stellar-sdk');
import { DEFAULT_POLICY, evaluate, receiptHash } from '../src/policy.js';
import { ENFORCEMENT, guardDecision } from '../src/enforcement.js';

const server = new StellarSdk.Horizon.Server('https://horizon-testnet.stellar.org');
const PASS = StellarSdk.Networks.TESTNET;
const agent = StellarSdk.Keypair.random();
const guard = StellarSdk.Keypair.random();
const merchant = StellarSdk.Keypair.random();

async function friendbot(kp) {
  const r = await fetch(`https://friendbot.stellar.org?addr=${kp.publicKey()}`, { signal: AbortSignal.timeout(20000), redirect: 'error' });
  const text = await r.text();
  if (text.length > 262144) throw new Error('friendbot response too large');
  let body = null;
  try { body = JSON.parse(text); } catch {}
  if (!r.ok && !(r.status === 400 && /already|exist|funded/i.test(text))) {
    throw new Error(`friendbot ${r.status}: ${text.slice(0, 200)}`);
  }
  if (r.ok && body && body.successful === false) throw new Error('friendbot reported failure');
}
for (const kp of [agent, guard, merchant]) await friendbot(kp);

async function buildTx(sourceKp, ops, memo) {
  const acct = await server.loadAccount(sourceKp.publicKey());
  const b = new StellarSdk.TransactionBuilder(acct, { fee: StellarSdk.BASE_FEE, networkPassphrase: PASS });
  for (const op of ops) b.addOperation(op);
  if (memo) b.addMemo(StellarSdk.Memo.text(memo));
  b.setTimeout(120);
  return b.build();
}

// Arm enforcement: guard becomes required co-signer for payments.
const armTx = await buildTx(agent, [StellarSdk.Operation.setOptions({
  masterWeight: ENFORCEMENT.masterWeight,
  lowThreshold: ENFORCEMENT.lowThreshold,
  medThreshold: ENFORCEMENT.medThreshold,
  highThreshold: ENFORCEMENT.highThreshold,
  signer: { ed25519PublicKey: guard.publicKey(), weight: ENFORCEMENT.guardWeight },
})]);
armTx.sign(agent);
const armRes = await server.submitTransaction(armTx);
console.log('enforcement armed tx', armRes.hash, 'ledger', armRes.ledger);

// DENY: over-cap request, agent tries to pay alone anyway.
const denyItem = { host: 'api.weather.example', category: 'data', amountUsdc: 99, label: 'Over-cap attempt' };
const denyVerdict = evaluate(DEFAULT_POLICY, 0, denyItem);
console.log('policy verdict (deny case):', denyVerdict.decision, denyVerdict.reasons.join(', '));
let denyError = null;
try {
  const tx = await buildTx(agent, [StellarSdk.Operation.payment({
    destination: merchant.publicKey(), asset: StellarSdk.Asset.native(), amount: '1',
  })], 'orbitlens:deny-attempt');
  tx.sign(agent); // no guard signature: guardDecision(DENY) === false
  if (guardDecision(denyVerdict.decision)) tx.sign(guard);
  await server.submitTransaction(tx);
  denyError = 'UNEXPECTEDLY ACCEPTED';
} catch (e) {
  const codes = e?.response?.data?.extras?.result_codes;
  denyError = codes ? `${codes.transaction} ops=${(codes.operations || []).join(',')}` : String(e.message || e);
}
console.log('agent-only payment result:', denyError);
if (!/op_bad_auth|tx_bad_auth/.test(denyError || '')) {
  console.error('FAIL: agent-only payment was not rejected with bad_auth before allow case: ' + denyError);
  process.exit(1);
}
if (denyVerdict.decision === 'ALLOW' || guardDecision(denyVerdict.decision)) {
  console.error('FAIL: deny case verdict unexpectedly allows co-signing');
  process.exit(1);
}

// ALLOW: within policy, guard co-signs, receipt anchored in memo.
const item = { host: 'api.weather.example', category: 'data', amountUsdc: 0.05, label: 'Weather nowcast' };
const verdict = evaluate(DEFAULT_POLICY, 0, item);
const rec = { at: new Date().toISOString(), api: item.label, host: item.host, amountUsdc: item.amountUsdc, decision: verdict.decision, reasons: verdict.reasons };
rec.receipt = receiptHash(rec);
const allowTx = await buildTx(agent, [StellarSdk.Operation.payment({
  destination: merchant.publicKey(), asset: StellarSdk.Asset.native(), amount: '0.05',
})], `orbitlens:${rec.receipt}`);
allowTx.sign(agent);
if (guardDecision(verdict.decision)) allowTx.sign(guard);
const allowRes = await server.submitTransaction(allowTx);
console.log('co-signed payment settled tx', allowRes.hash, 'ledger', allowRes.ledger);

const proof = {
  network: 'stellar:testnet',
  mechanism: 'multisig threshold: agent master weight 1 + Orbit Guard signer weight 1, medium threshold 2 — payments cannot settle without guard co-signature; guard co-signs only ALLOW/APPROVED policy decisions',
  agent: agent.publicKey(), guard: guard.publicKey(), merchant: merchant.publicKey(),
  armTx: armRes.hash, armLedger: armRes.ledger,
  denyCase: { decision: denyVerdict.decision, reasons: denyVerdict.reasons, agentOnlyResult: denyError },
  allowCase: { decision: verdict.decision, receipt: rec.receipt, txHash: allowRes.hash, ledger: allowRes.ledger,
    explorer: `https://horizon-testnet.stellar.org/transactions/${allowRes.hash}` },
  provenAt: new Date().toISOString(),
};
if (!/op_bad_auth|tx_bad_auth/.test(denyError)) { console.error('FAIL: agent-only payment was not rejected with bad_auth: ' + denyError); process.exit(1); }
if (verdict.decision !== 'ALLOW' || !guardDecision(verdict.decision)) { console.error('FAIL: allow case verdict is not ALLOW'); process.exit(1); }
mkdirSync(new URL('../public/', import.meta.url), { recursive: true });
for (const rel of ['../public/enforcement-proof.json', '../docs/enforcement-proof.json']) {
  const file = new URL(rel, import.meta.url);
  const tmp = new URL(rel + '.tmp-' + process.pid, import.meta.url);
  writeFileSync(tmp, JSON.stringify(proof, null, 2) + '\n');
  renameSync(tmp, file);
}
console.log('wrote public/enforcement-proof.json + docs copy');
console.log('ENFORCEMENT PROOF PASSED');
