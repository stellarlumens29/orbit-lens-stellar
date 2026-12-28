// Deploy optimized no-events orbit-guard-policy wasm to Stellar MAINNET + proof.
// User ACC 26 Dec 2026 22:39 WIB. Hard budget: deployer balance only
// (21.996 XLM at start). Fund agent exactly 2 XLM, merchant unfunded.
// Every Soroban tx is freshly simulated; abort BEFORE submit if the
// simulated resource fee exceeds the per-step cap or projected balance.
// Progress is persisted after each step (.mainnet-progress.json, local only)
// so a rerun resumes instead of double-spending.
// Keys: .keys/testnet.json (gitignored, same keypairs reused on mainnet).
import { readFileSync, writeFileSync, existsSync, statSync, renameSync, chmodSync } from 'node:fs';
import { createHash } from 'node:crypto';
import * as StellarSdk from '@stellar/stellar-sdk';

const RPC = 'https://mainnet.sorobanrpc.com';
const HORIZON = 'https://horizon.stellar.org';
const PASS = StellarSdk.Networks.PUBLIC;
const server = new StellarSdk.rpc.Server(RPC);
const horizon = new StellarSdk.Horizon.Server(HORIZON);
if (process.env.ORBIT_CONFIRM_MAINNET_DEPLOY !== '1') {
  throw new Error('set ORBIT_CONFIRM_MAINNET_DEPLOY=1 to run this mainnet deploy script');
}
const keysUrl = new URL('../.keys/testnet.json', import.meta.url);
if (statSync(keysUrl).size > 65536) throw new Error('keys file too large, refusing');
const keys = JSON.parse(readFileSync(keysUrl, 'utf8'));
const kp = (n) => {
  if (!keys?.[n]?.secret) throw new Error(`missing ${n} secret, refusing`);
  const pair = StellarSdk.Keypair.fromSecret(keys[n].secret);
  if (keys[n].publicKey && keys[n].publicKey !== pair.publicKey()) {
    throw new Error(`${n} secret does not derive stored public key, refusing`);
  }
  return pair;
};
// Key separation (28 Dec 2026): a future mainnet deploy must NOT
// reuse the hot facilitator key as contract admin. Requires a
// distinct keys.admin entry; the live contract predates
// transfer_admin, so separation = redeploy with this distinct admin.
const admin = kp('admin'), agent = kp('agent'), merchant = kp('merchant');
const facilitatorPub = keys?.facilitator?.publicKey;
if (!facilitatorPub || [admin, agent, merchant].some((k) => k.publicKey() === facilitatorPub)) {
  throw new Error('key separation violated: admin/agent/merchant must differ from facilitator, refusing mainnet deploy');
}
if (new Set([admin, agent, merchant].map((k) => k.publicKey())).size !== 3) {
  throw new Error('key separation violated: admin/agent/merchant not pairwise distinct, refusing mainnet deploy');
}

const EXPECTED = {
  admin: (process.env.ORBIT_CONTRACT_ADMIN_PUBKEY || '').trim(),
  agent: 'GAWKHZ5EFZB2FLVW5K3B4B2TCFMPTTBFKEIBVXQGU5B6SNYA453EPYK6',
  merchant: 'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL',
};
if (!EXPECTED.admin) throw new Error('set ORBIT_CONTRACT_ADMIN_PUBKEY to the distinct contract admin, refusing mainnet deploy');
for (const [name, k] of [['admin', admin], ['agent', agent], ['merchant', merchant]]) {
  if (k.publicKey() !== EXPECTED[name]) throw new Error(`key mismatch ${name}`);
}
const wasm = readFileSync(new URL('../contracts/orbit-guard-policy-opt/orbit-guard-policy-opt-noevents.wasm', import.meta.url));
const sha = createHash('sha256').update(wasm).digest('hex');
if (sha !== 'cd8e4f7772f37a57e6ce99aa79268bbd596b7dccc1ebdabb7faf276a7163a2f9') throw new Error('wasm sha mismatch ' + sha);
console.log('wasm ok', wasm.length, 'bytes sha256', sha);

const PROGRESS_URL = new URL('../.mainnet-progress.json', import.meta.url);
let progress = { steps: {} };
if (existsSync(PROGRESS_URL)) {
  if (statSync(PROGRESS_URL).size > 1048576) throw new Error('progress file too large, refusing');
  const parsed = JSON.parse(readFileSync(PROGRESS_URL, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || !parsed.steps || typeof parsed.steps !== 'object' || Array.isArray(parsed.steps)) {
    throw new Error('progress file malformed, refusing mainnet deploy');
  }
  progress = parsed;
  for (const [name, step] of Object.entries(progress.steps)) {
    if (!step || typeof step !== 'object' || Array.isArray(step)
      || (step.hash !== undefined && !/^[0-9a-f]{64}$/.test(String(step.hash)))) {
      throw new Error(`progress step ${name} malformed, refusing mainnet deploy`);
    }
  }
  if (progress.salt_hex !== undefined
    && !(/^[0-9a-f]{64}$/.test(String(progress.salt_hex))
      || /^(\d{1,3},){31}\d{1,3}$/.test(String(progress.salt_hex)))) {
    throw new Error('progress salt malformed, refusing mainnet deploy');
  }
}
const save = () => {
  const tmp = new URL('../.mainnet-progress.json.tmp-' + process.pid, import.meta.url);
  writeFileSync(tmp, JSON.stringify(progress, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, PROGRESS_URL);
  try { chmodSync(PROGRESS_URL, 0o600); } catch {}
};

const stroopsToXlm = (s) => (Number(s) / 1e7).toFixed(7);
async function balance(pub) {
  try {
    const a = await horizon.loadAccount(pub);
    return a.balances.find((b) => b.asset_type === 'native').balance;
  } catch (e) {
    if (e.response?.status === 404) return null;
    throw e;
  }
}
async function feeCharged(hash) {
  const tx = await horizon.transactions().transaction(hash).call();
  return { fee_charged_stroops: tx.fee_charged, fee_charged_xlm: stroopsToXlm(tx.fee_charged), successful: tx.successful, ledger: tx.ledger_attr ?? tx.ledger };
}

console.log('deployer balance start', await balance(admin.publicKey()));
console.log('agent balance start', await balance(agent.publicKey()));

// ---- preflight: simulate upload BEFORE spending anything ----
async function build(source, op) {
  const acct = await server.getAccount(source.publicKey());
  return new StellarSdk.TransactionBuilder(acct, { fee: '1000000', networkPassphrase: PASS })
    .addOperation(op).setTimeout(180).build();
}
if (!progress.steps.upload) {
  const simTx = await build(admin, StellarSdk.Operation.uploadContractWasm({ wasm }));
  const sim = await server.simulateTransaction(simTx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) throw new Error('upload preflight sim: ' + sim.error);
  console.log('upload preflight minResourceFee stroops', sim.minResourceFee, '=', stroopsToXlm(sim.minResourceFee), 'XLM');
  progress.upload_preflight_min_resource_fee_stroops = String(sim.minResourceFee);
  save();
  const bal = Number(await balance(admin.publicKey()));
  // need: 2 fund agent + upload declared + reserve 1 + buffer for create/init/set/approved (~3)
  const need = 2 + Number(sim.minResourceFee) / 1e7 + 1 + 3;
  console.log('projected need XLM', need.toFixed(4), 'balance', bal);
  if (bal < need) throw new Error(`ABORT before spend: balance ${bal} < projected need ${need}`);
}

// ---- step 0: fund agent exactly 2 XLM ----
if (!progress.steps.fund_agent) {
  const existing = await balance(agent.publicKey());
  if (existing !== null) {
    console.log('agent already funded', existing, 'skip fund');
    progress.steps.fund_agent = { skipped_already_funded: existing };
  } else {
    const acct = await horizon.loadAccount(admin.publicKey());
    const tx = new StellarSdk.TransactionBuilder(acct, { fee: StellarSdk.BASE_FEE, networkPassphrase: PASS })
      .addOperation(StellarSdk.Operation.createAccount({ destination: agent.publicKey(), startingBalance: '2' }))
      .setTimeout(180).build();
    tx.sign(admin);
    const res = await horizon.submitTransaction(tx);
    console.log('fund agent tx', res.hash);
    progress.steps.fund_agent = { hash: res.hash, amount_xlm: '2', ...(await feeCharged(res.hash)) };
  }
  save();
}
console.log('deployer after fund', await balance(admin.publicKey()), 'agent', await balance(agent.publicKey()));

// ---- generic Soroban send with fee cap guard ----
const CAPS_XLM = { upload: 13.5, create: 2.5, init: 1.5, set_policy: 1.5, allow: 1.5, approved: 1.5 };
async function send(step, tx, signers) {
  if (progress.steps[step]?.hash) {
    console.log(step, 'already done', progress.steps[step].hash);
    const got = await server.getTransaction(progress.steps[step].hash);
    if (got.status !== 'SUCCESS') {
      throw new Error(step + ' recorded hash is not SUCCESS on-chain (' + got.status + '), refusing to trust progress file');
    }
    return { hash: progress.steps[step].hash, returnValue: got.returnValue, ledger: got.ledger };
  }
  const sim = await server.simulateTransaction(tx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) throw new Error(step + ' sim: ' + sim.error);
  const resourceXlm = Number(sim.minResourceFee) / 1e7;
  const cap = CAPS_XLM[step];
  console.log(step, 'sim minResourceFee', stroopsToXlm(sim.minResourceFee), 'XLM cap', cap);
  if (resourceXlm > cap) throw new Error(`ABORT ${step}: simulated fee ${resourceXlm} XLM exceeds cap ${cap} XLM, nothing submitted`);
  const sourceBal = Number(await balance(tx.source));
  if (sourceBal < resourceXlm + 1) throw new Error(`ABORT ${step}: source balance ${sourceBal} cannot cover fee ${resourceXlm} + 1 XLM reserve`);
  let prepared = StellarSdk.rpc.assembleTransaction(tx, sim).build();
  const op = prepared.operations[0];
  if (op.auth) {
    const latest = await server.getLatestLedger();
    for (let i = 0; i < op.auth.length; i++) {
      const entry = op.auth[i];
      if (entry.credentials === 'source_account') continue;
      const addr = entry.credentials?.addressV2 ? StellarSdk.Address.fromScAddress(entry.credentials.addressV2.address).toString() : undefined;
      const signer = signers.find((s) => s.publicKey() === addr);
      if (signer && signer.publicKey() !== tx.source) op.auth[i] = await StellarSdk.authorizeEntry(entry, signer, latest.sequence + 100, PASS);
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
  progress.steps[step] = { hash: res.hash, ledger: got.ledger, sim_min_resource_fee_stroops: String(sim.minResourceFee), ...(await feeCharged(res.hash)) };
  save();
  console.log(step, 'SUCCESS', res.hash, 'fee_charged', progress.steps[step].fee_charged_xlm, 'XLM');
  return { hash: res.hash, returnValue: got.returnValue, ledger: got.ledger };
}

const addr = (k) => StellarSdk.nativeToScVal(StellarSdk.Address.fromString(k.publicKey()), { type: 'address' });
const i128 = (n) => StellarSdk.nativeToScVal(BigInt(n), { type: 'i128' });
const u64 = (n) => StellarSdk.nativeToScVal(BigInt(n), { type: 'u64' });

// 1 upload
const up = await send('upload', await build(admin, StellarSdk.Operation.uploadContractWasm({ wasm })), [admin]);
const wasmHash = StellarSdk.scValToNative(up.returnValue);
// 2 create (salt persisted so resume derives the same contract id)
if (!progress.salt_hex) { progress.salt_hex = Buffer.from(StellarSdk.hash(Buffer.from('orbit-guard-policy-opt-mainnet-' + Date.now()))).toString('hex'); save(); }
const salt = progress.salt_hex.includes(',')
  ? Buffer.from(progress.salt_hex.split(',').map(Number))
  : Buffer.from(progress.salt_hex, 'hex');
if (salt.length !== 32) throw new Error('salt length ' + salt.length);
const create = await send('create', await build(admin, StellarSdk.Operation.createCustomContract({
  address: StellarSdk.Address.fromString(admin.publicKey()), wasmHash, salt })), [admin]);
const contractId = StellarSdk.Address.fromScVal(create.returnValue).toString();
progress.contract_id = contractId; save();
console.log('contract', contractId);
const contract = new StellarSdk.Contract(contractId);
const call = (step, source, fn, args, signers) => build(source, contract.call(fn, ...args)).then((tx) => send(step, tx, signers));
async function simOnly(source, fn, args) {
  const tx = await build(source, contract.call(fn, ...args));
  const sim = await server.simulateTransaction(tx);
  return StellarSdk.rpc.Api.isSimulationError(sim) ? sim.error : 'OK:' + String(StellarSdk.scValToNative(sim.result.retval));
}

const init = await call('init', admin, 'init', [addr(admin)], [admin]);
const policy = StellarSdk.nativeToScVal({
  per_call_cap: 5000000n, daily_cap: 50000000n, approval_above: 2500000n,
  allowlist: [StellarSdk.Address.fromString(merchant.publicKey())], killed: false,
}, { type: { per_call_cap: ['symbol', 'i128'], daily_cap: ['symbol', 'i128'], approval_above: ['symbol', 'i128'], allowlist: ['symbol', 'address'], killed: ['symbol', 'bool'] } });
const setp = await call('set_policy', admin, 'set_policy', [addr(agent), policy], [admin]);

const allow = await call('allow', agent, 'authorize', [addr(agent), addr(merchant), i128(1000000), u64(1)], [agent]);
const allowVal = StellarSdk.scValToNative(allow.returnValue);
const needs = await simOnly(agent, 'authorize', [addr(agent), addr(merchant), i128(3000000), u64(2)]);
const spent1 = await simOnly(admin, 'spent_today', [addr(agent)]);
const count1 = await simOnly(admin, 'decision_count', []);
console.log('needs-approval sim:', needs.slice(0, 200), 'spent/count', spent1, count1);
const approved = await call('approved', admin, 'authorize_approved', [addr(agent), addr(merchant), i128(3000000), u64(2)], [admin, agent]);
const approvedVal = StellarSdk.scValToNative(approved.returnValue);
const stranger = StellarSdk.Keypair.random();
const denyCap = await simOnly(agent, 'authorize', [addr(agent), addr(merchant), i128(6000000), u64(3)]);
const denyStranger = await simOnly(agent, 'authorize', [addr(agent), addr(stranger), i128(1000000), u64(4)]);
const spent2 = await simOnly(admin, 'spent_today', [addr(agent)]);
const count2 = await simOnly(admin, 'decision_count', []);
console.log('deny cap', denyCap.slice(0, 200)); console.log('deny stranger', denyStranger.slice(0, 200));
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
const deployerEnd = await balance(admin.publicKey());
const agentEnd = await balance(agent.publicKey());
console.log('balances end deployer', deployerEnd, 'agent', agentEnd);

const proof = {
  contract: 'orbit-guard-policy-opt-noevents', network: 'mainnet',
  revision: 'optimized no-events variant deployed to Stellar mainnet 26 Dec 2026, user ACC 22:39 WIB, funded 21.996 XLM',
  wasm: { bytes: wasm.length, sha256: sha },
  contract_id: contractId,
  admin: admin.publicKey(), agent: agent.publicKey(), merchant: merchant.publicKey(),
  funding_tx: '5309c9e810b512ee49ce0beff6bbd17ce775eeb9f3a824c3b33db81ddef90da8',
  steps: progress.steps,
  allow_result: `authorize 1000000 stroops nonce 1 returned ${allowVal} (straight allow)`,
  needs_approval: `authorize 3000000 nonce 2 above threshold rejected at simulation: ${needs.slice(0, 300)}; spent/count after attempt: ${spent1} / ${count1} (nothing recorded, nonce not burned)`,
  approved_result: `authorize_approved 3000000 same nonce 2 returned ${approvedVal}`,
  deny_over_cap: `authorize 6000000 nonce 3 rejected at simulation: ${denyCap.slice(0, 300)}`,
  deny_stranger_payee: `authorize 1000000 nonce 4 to non-allowlisted payee rejected at simulation: ${denyStranger.slice(0, 300)}`,
  state_after: { spent_today: spent2, decision_count: count2 },
  balances_end_xlm: { deployer: deployerEnd, agent: agentEnd },
  checks, all_checks_pass: allPass,
  policy: { per_call_cap: '5000000', daily_cap: '50000000', approval_above: '2500000' },
  explorer: 'https://stellar.expert/explorer/public/contract/' + contractId,
  verified_at: new Date().toISOString(),
};
for (const rel of ['../public/soroban-proof-mainnet.json', '../docs/soroban-proof-mainnet.json']) {
  const file = new URL(rel, import.meta.url);
  const tmp = new URL(rel + '.tmp-' + process.pid, import.meta.url);
  writeFileSync(tmp, JSON.stringify(proof, null, 2) + '\n');
  renameSync(tmp, file);
}
console.log(JSON.stringify(proof, null, 2));
if (!allPass) { console.error('CHECKS FAILED', checks); process.exit(2); }
console.log('ALL CHECKS PASS');
