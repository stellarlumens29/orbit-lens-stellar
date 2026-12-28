// Redeploy Orbit Guard instance on Stellar MAINNET with distinct admin +
// fresh facilitator (owner ACC 28 Dec 2026 13:11 WIB).
// Honest scope: the payment-bound wasm (authorize_bound/transfer_admin)
// simulates at 16.8737853 XLM upload fee (10,413 B, sha256 41b0defb…),
// which exceeds every balance we hold, so this redeploy creates a fresh
// instance from the already-uploaded wasm hash cd8e4f77… (create ~0.02 XLM)
// with a distinct cold admin, and funds a fresh hot facilitator distinct
// from admin/agent/merchant/legacy. authorize_bound goes live only after
// a top-up covers the upload; nothing here claims otherwise.
// Progress persisted (.mainnet-redeploy-progress.json) so reruns resume.
import { readFileSync, writeFileSync, existsSync, statSync, renameSync, chmodSync } from 'node:fs';
import * as StellarSdk from '@stellar/stellar-sdk';

if (process.env.ORBIT_CONFIRM_MAINNET_REDEPLOY !== '1') {
  throw new Error('set ORBIT_CONFIRM_MAINNET_REDEPLOY=1 to run this mainnet redeploy');
}
const RPC = 'https://mainnet.sorobanrpc.com';
const PASS = StellarSdk.Networks.PUBLIC;
const server = new StellarSdk.rpc.Server(RPC);
const horizon = new StellarSdk.Horizon.Server('https://horizon.stellar.org');
const WASM_HASH = 'cd8e4f7772f37a57e6ce99aa79268bbd596b7dccc1ebdabb7faf276a7163a2f9';
const FUND_ADMIN_XLM = '1.6';
const FUND_FACILITATOR_XLM = '2';
const MAX_LEGACY_SPEND_XLM = 3.8;

const keysUrl = new URL('../.keys/testnet.json', import.meta.url);
if (statSync(keysUrl).size > 65536) throw new Error('keys file too large, refusing');
const keys = JSON.parse(readFileSync(keysUrl, 'utf8'));
const saveKeys = () => {
  const tmp = new URL('../.keys/testnet.json.tmp-' + process.pid, import.meta.url);
  writeFileSync(tmp, JSON.stringify(keys, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, keysUrl);
  try { chmodSync(keysUrl, 0o600); } catch {}
};
// Fresh distinct admin + facilitator; legacy facilitator kept for audit.
let keysChanged = false;
for (const name of ['admin', 'facilitator_v2']) {
  if (!keys[name]?.secret) {
    const pair = StellarSdk.Keypair.random();
    keys[name] = { publicKey: pair.publicKey(), secret: pair.secret() };
    keysChanged = true;
    console.log('generated fresh', name, pair.publicKey());
  }
}
if (keysChanged) saveKeys();
const kp = (n) => {
  const pair = StellarSdk.Keypair.fromSecret(keys[n].secret);
  if (keys[n].publicKey !== pair.publicKey()) throw new Error(`${n} secret/public mismatch, refusing`);
  return pair;
};
const legacy = kp('facilitator'), admin = kp('admin'), fac2 = kp('facilitator_v2');
const agent = kp('agent'), merchant = kp('merchant');
const roles = { legacy, admin, facilitator_v2: fac2, agent, merchant };
const pubs = Object.values(roles).map((k) => k.publicKey());
if (new Set(pubs).size !== pubs.length) throw new Error('role keys not pairwise distinct, refusing');
console.log('roles', Object.fromEntries(Object.entries(roles).map(([n, k]) => [n, k.publicKey()])));

const PROGRESS_URL = new URL('../.mainnet-redeploy-progress.json', import.meta.url);
let progress = { steps: {} };
if (existsSync(PROGRESS_URL)) progress = JSON.parse(readFileSync(PROGRESS_URL, 'utf8'));
const save = () => {
  const tmp = new URL('../.mainnet-redeploy-progress.json.tmp-' + process.pid, import.meta.url);
  writeFileSync(tmp, JSON.stringify(progress, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, PROGRESS_URL);
  try { chmodSync(PROGRESS_URL, 0o600); } catch {}
};
async function balance(pub) {
  try {
    const a = await horizon.loadAccount(pub);
    return a.balances.find((b) => b.asset_type === 'native').balance;
  } catch (e) {
    if (e.response?.status === 404) return null;
    throw e;
  }
}
const legacyStart = Number(await balance(legacy.publicKey()));
console.log('legacy balance start', legacyStart);
if (!progress.steps.fund_admin || !progress.steps.fund_facilitator) {
  const need = Number(FUND_ADMIN_XLM) + Number(FUND_FACILITATOR_XLM);
  if (need > MAX_LEGACY_SPEND_XLM) throw new Error('funding exceeds spend cap, refusing');
  if (legacyStart < need + 1) throw new Error(`legacy balance ${legacyStart} cannot fund ${need} + 1 reserve, refusing before spend`);
}
async function fund(step, dest, amount) {
  if (progress.steps[step]?.hash) { console.log(step, 'already done', progress.steps[step].hash); return; }
  const existing = await balance(dest.publicKey());
  if (existing !== null) {
    console.log(step, 'already funded', existing);
    progress.steps[step] = { skipped_already_funded: existing };
    save(); return;
  }
  const acct = await horizon.loadAccount(legacy.publicKey());
  const tx = new StellarSdk.TransactionBuilder(acct, { fee: StellarSdk.BASE_FEE, networkPassphrase: PASS })
    .addOperation(StellarSdk.Operation.createAccount({ destination: dest.publicKey(), startingBalance: amount }))
    .setTimeout(180).build();
  tx.sign(legacy);
  const res = await horizon.submitTransaction(tx);
  console.log(step, 'tx', res.hash);
  progress.steps[step] = { hash: res.hash, amount_xlm: amount };
  save();
}
await fund('fund_admin', admin, FUND_ADMIN_XLM);
await fund('fund_facilitator', fac2, FUND_FACILITATOR_XLM);
console.log('admin', await balance(admin.publicKey()), 'facilitator_v2', await balance(fac2.publicKey()),
  'legacy', await balance(legacy.publicKey()));

// Verify wasm hash already on-chain before create (no upload spend).
{
  const key = StellarSdk.xdr.LedgerKey.contractCode(
    new StellarSdk.xdr.LedgerKeyContractCode({ hash: Buffer.from(WASM_HASH, 'hex') }));
  const r = await server.getLedgerEntries(key);
  if (!r.entries?.length) throw new Error('wasm hash not on-chain, refusing (upload would exceed balance)');
  console.log('wasm hash on-chain confirmed', WASM_HASH.slice(0, 12));
}
async function build(source, op) {
  const acct = await server.getAccount(source.publicKey());
  return new StellarSdk.TransactionBuilder(acct, { fee: '1000000', networkPassphrase: PASS })
    .addOperation(op).setTimeout(180).build();
}
const CAPS_XLM = { create: 0.5, init: 0.5, set_policy: 0.5, allow: 0.5, approved: 0.5 };
async function send(step, tx, signers) {
  if (progress.steps[step]?.hash) {
    const got = await server.getTransaction(progress.steps[step].hash);
    if (got.status !== 'SUCCESS') throw new Error(step + ' recorded hash not SUCCESS, refusing');
    console.log(step, 'already done', progress.steps[step].hash);
    return { hash: progress.steps[step].hash, returnValue: got.returnValue, ledger: got.ledger };
  }
  const sim = await server.simulateTransaction(tx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) throw new Error(step + ' sim: ' + sim.error);
  const resourceXlm = Number(sim.minResourceFee) / 1e7;
  console.log(step, 'sim fee XLM', resourceXlm, 'cap', CAPS_XLM[step]);
  if (resourceXlm > CAPS_XLM[step]) throw new Error(`ABORT ${step}: fee ${resourceXlm} > cap, nothing submitted`);
  let prepared = StellarSdk.rpc.assembleTransaction(tx, sim).build();
  const op = prepared.operations[0];
  if (op.auth) {
    const latest = await server.getLatestLedger();
    for (let i = 0; i < op.auth.length; i++) {
      const entry = op.auth[i];
      if (entry.credentials === 'source_account') continue;
      const addr = entry.credentials?.addressV2
        ? StellarSdk.Address.fromScAddress(entry.credentials.addressV2.address).toString() : undefined;
      const signer = signers.find((s) => s.publicKey() === addr);
      if (signer && signer.publicKey() !== tx.source) {
        op.auth[i] = await StellarSdk.authorizeEntry(entry, signer, latest.sequence + 100, PASS);
      }
    }
  }
  prepared.sign(...signers.filter((s) => s.publicKey() === tx.source));
  const res = await server.sendTransaction(prepared);
  if (res.status === 'ERROR') throw new Error(step + ' send: ' + JSON.stringify(res.errorResult));
  let got;
  for (let i = 0; i < 45; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    got = await server.getTransaction(res.hash);
    if (got.status !== 'NOT_FOUND') break;
  }
  if (got.status !== 'SUCCESS') throw new Error(step + ' tx ' + res.hash + ' ' + got.status);
  progress.steps[step] = { hash: res.hash, ledger: got.ledger, sim_min_resource_fee_stroops: String(sim.minResourceFee) };
  save();
  console.log(step, 'SUCCESS', res.hash);
  return { hash: res.hash, returnValue: got.returnValue, ledger: got.ledger };
}
if (!progress.salt_hex) {
  progress.salt_hex = Buffer.from(StellarSdk.hash(Buffer.from('orbit-guard-v2-admin-distinct-' + Date.now()))).toString('hex');
  save();
}
const salt = Buffer.from(progress.salt_hex, 'hex');
const create = await send('create', await build(admin, StellarSdk.Operation.createCustomContract({
  address: StellarSdk.Address.fromString(admin.publicKey()),
  wasmHash: Buffer.from(WASM_HASH, 'hex'), salt })), [admin]);
const contractId = StellarSdk.Address.fromScVal(create.returnValue).toString();
progress.contract_id = contractId; save();
console.log('contract v2', contractId);
const contract = new StellarSdk.Contract(contractId);
const addr = (k) => StellarSdk.nativeToScVal(StellarSdk.Address.fromString(k.publicKey()), { type: 'address' });
const i128 = (n) => StellarSdk.nativeToScVal(BigInt(n), { type: 'i128' });
const u64 = (n) => StellarSdk.nativeToScVal(BigInt(n), { type: 'u64' });
const call = (step, source, fn, args, signers) =>
  build(source, contract.call(fn, ...args)).then((tx) => send(step, tx, signers));
async function simOnly(source, fn, args) {
  const tx = await build(source, contract.call(fn, ...args));
  const sim = await server.simulateTransaction(tx);
  return StellarSdk.rpc.Api.isSimulationError(sim) ? sim.error : 'OK:' + String(StellarSdk.scValToNative(sim.result.retval));
}
await call('init', admin, 'init', [addr(admin)], [admin]);
const policy = StellarSdk.nativeToScVal({
  per_call_cap: 5000000n, daily_cap: 50000000n, approval_above: 2500000n,
  allowlist: [StellarSdk.Address.fromString(merchant.publicKey())], killed: false,
}, { type: { per_call_cap: ['symbol', 'i128'], daily_cap: ['symbol', 'i128'], approval_above: ['symbol', 'i128'], allowlist: ['symbol', 'address'], killed: ['symbol', 'bool'] } });
await call('set_policy', admin, 'set_policy', [addr(agent), policy], [admin]);
// Agent sits near its minimum balance (USDC trustline reserve); top up
// 0.3 XLM from legacy so the authorize fee declaration clears.
if (!progress.steps.topup_agent) {
  const bal = Number(await balance(agent.publicKey()));
  if (bal >= 1.9) {
    progress.steps.topup_agent = { skipped_balance: String(bal) };
  } else {
    const acct = await horizon.loadAccount(legacy.publicKey());
    const tx = new StellarSdk.TransactionBuilder(acct, { fee: StellarSdk.BASE_FEE, networkPassphrase: PASS })
      .addOperation(StellarSdk.Operation.payment({ destination: agent.publicKey(), asset: StellarSdk.Asset.native(), amount: '0.3' }))
      .setTimeout(180).build();
    tx.sign(legacy);
    const res = await horizon.submitTransaction(tx);
    console.log('topup_agent tx', res.hash);
    progress.steps.topup_agent = { hash: res.hash, amount_xlm: '0.3' };
  }
  save();
}
const allow = await call('allow', agent, 'authorize', [addr(agent), addr(merchant), i128(1000000), u64(1)], [agent]);
const allowVal = StellarSdk.scValToNative(allow.returnValue);
const needs = await simOnly(agent, 'authorize', [addr(agent), addr(merchant), i128(3000000), u64(2)]);
const approved = await call('approved', admin, 'authorize_approved', [addr(agent), addr(merchant), i128(3000000), u64(2)], [admin, agent]);
const approvedVal = StellarSdk.scValToNative(approved.returnValue);
const stranger = StellarSdk.Keypair.random();
const denyCap = await simOnly(agent, 'authorize', [addr(agent), addr(merchant), i128(6000000), u64(3)]);
const denyStranger = await simOnly(agent, 'authorize', [addr(agent), addr(stranger), i128(1000000), u64(4)]);
const spent = await simOnly(admin, 'spent_today', [addr(agent)]);
const count = await simOnly(admin, 'decision_count', []);
console.log('needs', needs.slice(0, 160), 'denyCap', denyCap.slice(0, 160),
  'denyStranger', denyStranger.slice(0, 160), 'spent/count', spent, count);
const checks = {
  allow_returned_false: allowVal === false,
  needs_approval_error_11: /#11|NeedsApproval/.test(needs),
  approved_returned_true: approvedVal === true,
  deny_cap_error_6: /#6|PerCallCapExceeded/.test(denyCap),
  deny_stranger_error_5: /#5|PayeeNotAllowlisted/.test(denyStranger),
  spent_final_4000000: spent === 'OK:4000000',
  count_final_2: count === 'OK:2',
  admin_distinct_from_facilitator_v2: admin.publicKey() !== fac2.publicKey(),
  admin_distinct_from_legacy: admin.publicKey() !== legacy.publicKey(),
};
const allPass = Object.values(checks).every(Boolean);
const proof = {
  contract: 'orbit-guard-policy-opt-noevents', network: 'mainnet',
  revision: 'v2 instance redeployed 28 Dec 2026 owner ACC 13:11 WIB: distinct cold admin + fresh facilitator, fresh instance from already-uploaded wasm hash (no re-upload)',
  wasm_hash: WASM_HASH,
  payment_bound_status: 'NOT live in this wasm: authorize_bound/transfer_admin wasm (10413 B, sha256 41b0defbebddb3ea1f340fa9e25b417125e1bea7b061c7e474bfe56c61d41d42) simulates 16.8737853 XLM upload fee on mainnet RPC, exceeding held balances; goes live only after top-up covers upload',
  contract_id: contractId,
  admin: admin.publicKey(), facilitator_v2: fac2.publicKey(), legacy_facilitator: legacy.publicKey(),
  agent: agent.publicKey(), merchant: merchant.publicKey(),
  steps: progress.steps,
  state_after: { spent_today: spent, decision_count: count },
  balances_end_xlm: {
    admin: await balance(admin.publicKey()), facilitator_v2: await balance(fac2.publicKey()),
    legacy: await balance(legacy.publicKey()), agent: await balance(agent.publicKey()),
  },
  checks, all_checks_pass: allPass,
  explorer: 'https://stellar.expert/explorer/public/contract/' + contractId,
  verified_at: new Date().toISOString(),
};
for (const rel of ['../public/soroban-proof-mainnet-v2.json']) {
  const file = new URL(rel, import.meta.url);
  const tmp = new URL(rel + '.tmp-' + process.pid, import.meta.url);
  writeFileSync(tmp, JSON.stringify(proof, null, 2) + '\n');
  renameSync(tmp, file);
}
console.log(JSON.stringify(proof, null, 2));
if (!allPass) { console.error('CHECKS FAILED', checks); process.exit(2); }
console.log('ALL CHECKS PASS');
