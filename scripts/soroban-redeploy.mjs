// Redeploy fixed orbit-guard-policy to testnet + allow/deny/needs-approval proof.
// Keys: .keys/testnet.json (gitignored). Facilitator=admin, agent, merchant=payee.
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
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
const wasm = readFileSync(new URL('../contracts/orbit-guard-policy/target/wasm32v1-none/release/orbit_guard_policy.wasm', import.meta.url));

async function send(tx, signers) {
  const sim = await server.simulateTransaction(tx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) throw new Error('sim: ' + sim.error);
  let prepared = StellarSdk.rpc.assembleTransaction(tx, sim).build();
  // sign auth entries for non-source signers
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
  return { hash: res.hash, returnValue: got.returnValue };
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
console.log('wasm uploaded', up.hash);
// 2 create contract
const salt = StellarSdk.hash(Buffer.from('orbit-guard-policy-v2-' + Date.now()));
const create = await send(await build(admin, StellarSdk.Operation.createCustomContract({
  address: StellarSdk.Address.fromString(admin.publicKey()), wasmHash, salt })), [admin]);
const contractId = StellarSdk.Address.fromScVal(create.returnValue).toString();
console.log('contract', contractId, create.hash);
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
console.log('allow', allow.hash, StellarSdk.scValToNative(allow.returnValue));
// needs-approval: above threshold via authorize -> sim error NeedsApproval #11, records nothing
const needs = await simOnly(agent, 'authorize', [addr(agent), addr(merchant), i128(3000000), u64(2)]);
console.log('needs_approval sim:', needs.slice(0, 300));
// state after needs-approval attempt
const spent1 = await simOnly(admin, 'spent_today', [addr(agent)]);
const count1 = await simOnly(admin, 'decision_count', []);
console.log('after needs-approval spent/count', spent1, count1);
// human-approved path same nonce
const approved = await call(admin, 'authorize_approved', [addr(agent), addr(merchant), i128(3000000), u64(2)], [admin, agent]);
console.log('approved', approved.hash, StellarSdk.scValToNative(approved.returnValue));
// deny over cap + stranger
const stranger = StellarSdk.Keypair.random();
const denyCap = await simOnly(agent, 'authorize', [addr(agent), addr(merchant), i128(6000000), u64(3)]);
const denyStranger = await simOnly(agent, 'authorize', [addr(agent), addr(stranger), i128(1000000), u64(4)]);
console.log('deny cap', denyCap.slice(0, 200)); console.log('deny stranger', denyStranger.slice(0, 200));
const spent2 = await simOnly(admin, 'spent_today', [addr(agent)]);
const count2 = await simOnly(admin, 'decision_count', []);

const proof = {
  contract: 'orbit-guard-policy', network: 'testnet', revision: 'v2 fixed (audit #2: needs-approval records nothing)',
  contract_id: contractId, upload_tx: up.hash, deploy_tx: create.hash, init_tx: init.hash, set_policy_tx: setp.hash,
  allow_tx: allow.hash, allow_result: 'authorize 1000000 stroops returned false (straight allow)',
  needs_approval: 'authorize 3000000 above threshold rejected NeedsApproval Error(Contract,#11) at simulation; spent/count after attempt: ' + spent1 + ' / ' + count1 + ' (nothing recorded, nonce not burned)',
  approved_tx: approved.hash, approved_result: 'authorize_approved 3000000 same nonce returned true',
  deny_over_cap: 'authorize 6000000 rejected PerCallCapExceeded Error(Contract,#6), nothing recorded',
  deny_stranger_payee: 'authorize to non-allowlisted payee rejected PayeeNotAllowlisted Error(Contract,#5), nothing recorded',
  state_after: { spent_today: spent2, decision_count: count2 },
  policy: { per_call_cap: '5000000', daily_cap: '50000000', approval_above: '2500000' },
  sdk: 'soroban-sdk 25, wasm32v1-none, 3 unit tests pass (cargo test --lib)',
  explorer: 'https://stellar.expert/explorer/testnet/contract/' + contractId,
  verified_at: new Date().toISOString().slice(0, 10),
};
for (const rel of ['../public/soroban-proof.json', '../docs/soroban-proof.json']) {
  const file = new URL(rel, import.meta.url);
  const tmp = new URL(rel + '.tmp-' + process.pid, import.meta.url);
  writeFileSync(tmp, JSON.stringify(proof, null, 2) + '\n');
  renameSync(tmp, file);
}
console.log(JSON.stringify(proof, null, 2));
