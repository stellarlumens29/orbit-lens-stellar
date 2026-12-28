// Deploy optimized no-events orbit-guard-policy wasm to TESTNET + full proof.
// Same flow as soroban-redeploy.mjs but wasm = contracts/orbit-guard-policy-opt/
// orbit-guard-policy-opt-noevents.wasm (7,193 B), proof written to
// public/soroban-proof-opt-testnet.json (does NOT touch soroban-proof.json).
// Keys: .keys/testnet.json (gitignored). Facilitator=admin, agent, merchant=payee.
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { createHash } from 'node:crypto';
import * as StellarSdk from '@stellar/stellar-sdk';

const RPC = 'https://soroban-testnet.stellar.org';
const PASS = StellarSdk.Networks.TESTNET;
const server = new StellarSdk.rpc.Server(RPC);
const keys = JSON.parse(readFileSync(new URL('../.keys/testnet.json', import.meta.url)));
const kp = (n) => {
  if (!keys?.[n]?.secret) throw new Error(`missing ${n} secret, refusing`);
  const pair = StellarSdk.Keypair.fromSecret(keys[n].secret);
  if (keys[n].publicKey && keys[n].publicKey !== pair.publicKey()) {
    throw new Error(`${n} secret does not derive stored public key, refusing`);
  }
  return pair;
};
const admin = kp('facilitator'), agent = kp('agent'), merchant = kp('merchant');

const EXPECTED = {
  admin: 'GBGEGVP3YMCJJZLYG4AT6VZPJWC52TWULR637HMS7SQP3DZQ6IDU7446',
  agent: 'GAWKHZ5EFZB2FLVW5K3B4B2TCFMPTTBFKEIBVXQGU5B6SNYA453EPYK6',
  merchant: 'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL',
};
for (const [name, k] of [['admin', admin], ['agent', agent], ['merchant', merchant]]) {
  if (k.publicKey() !== EXPECTED[name]) throw new Error(`key mismatch ${name}: ${k.publicKey()}`);
}

const wasm = readFileSync(new URL('../contracts/orbit-guard-policy-opt/orbit-guard-policy-opt-noevents.wasm', import.meta.url));
const sha = createHash('sha256').update(wasm).digest('hex');
const EXPECTED_SHA = 'cd8e4f7772f37a57e6ce99aa79268bbd596b7dccc1ebdabb7faf276a7163a2f9';
if (sha !== EXPECTED_SHA) throw new Error(`wasm sha mismatch: ${sha}`);
console.log('wasm ok', wasm.length, 'bytes sha256', sha);

async function send(tx, signers) {
  const sim = await server.simulateTransaction(tx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) throw new Error('sim: ' + sim.error);
  let prepared = StellarSdk.rpc.assembleTransaction(tx, sim).build();
  const op = prepared.operations[0];
  if (op.auth) {
    const latest = await server.getLatestLedger();
    for (let i = 0; i < op.auth.length; i++) {
      let entry = op.auth[i];
      if (entry.credentials === 'source_account') continue;
      const addr = entry.credentials?.addressV2 ? StellarSdk.Address.fromScAddress(entry.credentials.addressV2.address).toString() : undefined;
      const signer = signers.find((s) => s.publicKey() === addr);
      if (signer && signer.publicKey() !== tx.source) op.auth[i] = await StellarSdk.authorizeEntry(entry, signer, latest.sequence + 100, PASS);
    }
  }
  prepared.sign(...signers.filter((s) => s.publicKey() === tx.source));
  const res = await server.sendTransaction(prepared);
  if (res.status === 'ERROR') throw new Error('send: ' + JSON.stringify(res.errorResult));
  let got;
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    got = await server.getTransaction(res.hash);
    if (got.status !== 'NOT_FOUND') break;
  }
  if (got.status !== 'SUCCESS') throw new Error('tx ' + res.hash + ' ' + got.status);
  return { hash: res.hash, returnValue: got.returnValue, ledger: got.ledger };
}
async function build(source, op) {
  const acct = await server.getAccount(source.publicKey());
  return new StellarSdk.TransactionBuilder(acct, { fee: '1000000', networkPassphrase: PASS })
    .addOperation(op).setTimeout(120).build();
}
const addr = (k) => StellarSdk.nativeToScVal(StellarSdk.Address.fromString(k.publicKey()), { type: 'address' });
const i128 = (n) => StellarSdk.nativeToScVal(BigInt(n), { type: 'i128' });
const u64 = (n) => StellarSdk.nativeToScVal(BigInt(n), { type: 'u64' });

// 1 upload wasm
const up = await send(await build(admin, StellarSdk.Operation.uploadContractWasm({ wasm })), [admin]);
const wasmHash = StellarSdk.scValToNative(up.returnValue);
console.log('wasm uploaded', up.hash, 'ledger', up.ledger);
// 2 create contract
const salt = StellarSdk.hash(Buffer.from('orbit-guard-policy-opt-noevents-' + Date.now()));
const create = await send(await build(admin, StellarSdk.Operation.createCustomContract({
  address: StellarSdk.Address.fromString(admin.publicKey()), wasmHash, salt })), [admin]);
const contractId = StellarSdk.Address.fromScVal(create.returnValue).toString();
console.log('contract', contractId, create.hash, 'ledger', create.ledger);
const contract = new StellarSdk.Contract(contractId);
const call = (source, fn, args, signers) => build(source, contract.call(fn, ...args)).then((tx) => send(tx, signers));
async function simOnly(source, fn, args) {
  const tx = await build(source, contract.call(fn, ...args));
  const sim = await server.simulateTransaction(tx);
  return StellarSdk.rpc.Api.isSimulationError(sim) ? sim.error : 'OK:' + String(StellarSdk.scValToNative(sim.result.retval));
}

const init = await call(admin, 'init', [addr(admin)], [admin]);
const policy = StellarSdk.nativeToScVal({
  per_call_cap: 5000000n, daily_cap: 50000000n, approval_above: 2500000n,
  allowlist: [StellarSdk.Address.fromString(merchant.publicKey())], killed: false,
}, { type: { per_call_cap: ['symbol', 'i128'], daily_cap: ['symbol', 'i128'], approval_above: ['symbol', 'i128'], allowlist: ['symbol', 'address'], killed: ['symbol', 'bool'] } });
const setp = await call(admin, 'set_policy', [addr(agent), policy], [admin]);
console.log('init', init.hash, 'set_policy', setp.hash);

// proof: allow below threshold
const allow = await call(agent, 'authorize', [addr(agent), addr(merchant), i128(1000000), u64(1)], [agent]);
const allowVal = StellarSdk.scValToNative(allow.returnValue);
console.log('allow', allow.hash, allowVal);
// needs-approval: above threshold via authorize -> sim error NeedsApproval #11, records nothing
const needs = await simOnly(agent, 'authorize', [addr(agent), addr(merchant), i128(3000000), u64(2)]);
console.log('needs_approval sim:', needs.slice(0, 300));
const spent1 = await simOnly(admin, 'spent_today', [addr(agent)]);
const count1 = await simOnly(admin, 'decision_count', []);
console.log('after needs-approval spent/count', spent1, count1);
// human-approved path same nonce
const approved = await call(admin, 'authorize_approved', [addr(agent), addr(merchant), i128(3000000), u64(2)], [admin, agent]);
const approvedVal = StellarSdk.scValToNative(approved.returnValue);
console.log('approved', approved.hash, approvedVal);
// deny over cap + stranger
const stranger = StellarSdk.Keypair.random();
const denyCap = await simOnly(agent, 'authorize', [addr(agent), addr(merchant), i128(6000000), u64(3)]);
const denyStranger = await simOnly(agent, 'authorize', [addr(agent), addr(stranger), i128(1000000), u64(4)]);
console.log('deny cap', denyCap.slice(0, 200)); console.log('deny stranger', denyStranger.slice(0, 200));
const spent2 = await simOnly(admin, 'spent_today', [addr(agent)]);
const count2 = await simOnly(admin, 'decision_count', []);
console.log('final spent/count', spent2, count2);

const checks = {
  allow_returned_false: allowVal === false,
  needs_approval_error_11: /#11|NeedsApproval/.test(needs),
  spent_after_needs_1000000: spent1 === 'OK:1000000',
  count_after_needs_1: count1 === 'OK:1',
  approved_returned_true: approvedVal === true,
  deny_cap_error_6: /#6|PerCallCapExceeded/.test(denyCap),
  deny_stranger_error_5: /#5|PayeeNotAllowlisted/.test(denyStranger),
  spent_final_4000000: spent2 === 'OK:4000000',
  count_final_2: count2 === 'OK:2',
};
const allPass = Object.values(checks).every(Boolean);

const proof = {
  contract: 'orbit-guard-policy-opt-noevents', network: 'testnet',
  revision: 'optimized no-events variant end-to-end testnet proof (26 Dec 2026), same wasm intended for mainnet',
  wasm: { bytes: wasm.length, sha256: sha, simulated_mainnet_upload_fee_xlm: '12.7672946' },
  contract_id: contractId,
  admin: admin.publicKey(), agent: agent.publicKey(), merchant: merchant.publicKey(),
  upload_tx: up.hash, deploy_tx: create.hash, init_tx: init.hash, set_policy_tx: setp.hash,
  allow_tx: allow.hash, allow_result: `authorize 1000000 stroops nonce 1 returned ${allowVal} (straight allow)`,
  needs_approval: `authorize 3000000 nonce 2 above threshold rejected at simulation: ${needs.slice(0, 300)}; spent/count after attempt: ${spent1} / ${count1} (nothing recorded, nonce not burned)`,
  approved_tx: approved.hash, approved_result: `authorize_approved 3000000 same nonce 2 returned ${approvedVal}`,
  deny_over_cap: `authorize 6000000 nonce 3 rejected at simulation: ${denyCap.slice(0, 300)}`,
  deny_stranger_payee: `authorize 1000000 nonce 4 to non-allowlisted payee rejected at simulation: ${denyStranger.slice(0, 300)}`,
  state_after: { spent_today: spent2, decision_count: count2 },
  checks, all_checks_pass: allPass,
  policy: { per_call_cap: '5000000', daily_cap: '50000000', approval_above: '2500000' },
  explorer: 'https://stellar.expert/explorer/testnet/contract/' + contractId,
  verified_at: new Date().toISOString(),
};
for (const rel of ['../public/soroban-proof-opt-testnet.json', '../docs/soroban-proof-opt-testnet.json']) {
  const file = new URL(rel, import.meta.url);
  const tmp = new URL(rel + '.tmp-' + process.pid, import.meta.url);
  writeFileSync(tmp, JSON.stringify(proof, null, 2) + '\n');
  renameSync(tmp, file);
}
console.log(JSON.stringify(proof, null, 2));
if (!allPass) { console.error('CHECKS FAILED', checks); process.exit(2); }
console.log('ALL CHECKS PASS');
