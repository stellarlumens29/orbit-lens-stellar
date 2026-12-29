// Deploy payment-bound Orbit Guard wasm on Stellar MAINNET (owner ACC
// 29 Dec 2026: user sent 15 XLM to cold admin, admin live 16.4706617).
// Pooling math (reserve-aware): admin spendable 15.4706617 vs upload
// declared fee 16.8747853 (resource 16.8737853 + 0.001 inclusion) is
// short 1.4041236. Legacy spendable 0.865437 alone is NOT enough, so
// pool legacy spendable + 0.65 XLM from hot facilitator_v2 (leaves it
// ~1.35 XLM, spendable ~0.35, plenty for settle fees), then refund
// the facilitator 0.65 from admin after the upload refund lands.
// Fresh instance, same distinct cold admin (admin != facilitator !=
// agent != merchant != legacy). Resumable via .bound-progress.json.
import { readFileSync, writeFileSync, existsSync, statSync, renameSync } from 'node:fs';
import { createHash } from 'node:crypto';
import * as StellarSdk from '@stellar/stellar-sdk';

if (process.env.ORBIT_CONFIRM_MAINNET_BOUND !== '1') {
  throw new Error('set ORBIT_CONFIRM_MAINNET_BOUND=1 to run this mainnet deploy');
}
const RPC = 'https://mainnet.sorobanrpc.com';
const PASS = StellarSdk.Networks.PUBLIC;
const server = new StellarSdk.rpc.Server(RPC);
const horizon = new StellarSdk.Horizon.Server('https://horizon.stellar.org');
const EXPECT = {
  admin: 'GBSXF7SLBVNIRKGEE5GCKGMPMQVMGJA62JP74R6JLHHPCVWSFPEQ6ZSP',
  legacy: 'GBGEGVP3YMCJJZLYG4AT6VZPJWC52TWULR637HMS7SQP3DZQ6IDU7446',
  facilitator_v2: 'GBLIFPUXIGNVJUELQ544VQAR5XEUKGBZ53KL5IHMFIRISQWS4C7IJV7I',
  agent: 'GAWKHZ5EFZB2FLVW5K3B4B2TCFMPTTBFKEIBVXQGU5B6SNYA453EPYK6',
  merchant: 'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL',
};
const USDC_SAC = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75';
const WASM_SHA = '41b0defbebddb3ea1f340fa9e25b417125e1bea7b061c7e474bfe56c61d41d42';
const wasm = readFileSync(new URL('../contracts/orbit-guard-policy-opt/orbit-guard-bound.wasm', import.meta.url));
if (wasm.length !== 10413) throw new Error(`wasm bytes ${wasm.length} != 10413, refusing`);
const sha = createHash('sha256').update(wasm).digest('hex');
if (sha !== WASM_SHA) throw new Error(`wasm sha ${sha} != expected, refusing`);
console.log('wasm verified 10413 B sha256', sha);

const keysUrl = new URL('../.keys/testnet.json', import.meta.url);
if (statSync(keysUrl).size > 65536) throw new Error('keys file too large, refusing');
const keys = JSON.parse(readFileSync(keysUrl, 'utf8'));
const kp = (n) => {
  const pair = StellarSdk.Keypair.fromSecret(keys[n].secret);
  if (keys[n].publicKey !== pair.publicKey()) throw new Error(`${n} secret/public mismatch, refusing`);
  return pair;
};
const roles = {
  admin: kp('admin'), legacy: kp('facilitator_legacy'), facilitator_v2: kp('facilitator_v2'),
  agent: kp('agent'), merchant: kp('merchant'),
};
for (const [n, k] of Object.entries(roles)) {
  if (k.publicKey() !== EXPECT[n]) throw new Error(`${n} pubkey ${k.publicKey()} != expected ${EXPECT[n]}, refusing`);
}
if (new Set(Object.values(roles).map((k) => k.publicKey())).size !== 5) throw new Error('roles not distinct');

const PROGRESS_URL = new URL('../.bound-progress.json', import.meta.url);
let progress = { steps: {} };
if (existsSync(PROGRESS_URL)) progress = JSON.parse(readFileSync(PROGRESS_URL, 'utf8'));
const save = () => {
  const tmp = new URL('../.bound-progress.json.tmp-' + process.pid, import.meta.url);
  writeFileSync(tmp, JSON.stringify(progress, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, PROGRESS_URL);
};
async function balance(pub) {
  const a = await horizon.loadAccount(pub);
  return a.balances.find((b) => b.asset_type === 'native').balance;
}
async function balances() {
  const out = {};
  for (const [n, k] of Object.entries(roles)) out[n] = await balance(k.publicKey());
  return out;
}
console.log('balances start', await balances());

async function pay(step, from, destPub, amount) {
  if (progress.steps[step]?.hash) { console.log(step, 'already done', progress.steps[step].hash); return; }
  const acct = await horizon.loadAccount(from.publicKey());
  const tx = new StellarSdk.TransactionBuilder(acct, { fee: StellarSdk.BASE_FEE, networkPassphrase: PASS })
    .addOperation(StellarSdk.Operation.payment({ destination: destPub, asset: StellarSdk.Asset.native(), amount }))
    .setTimeout(180).build();
  tx.sign(from);
  const res = await horizon.submitTransaction(tx);
  console.log(step, 'tx', res.hash, amount, 'XLM');
  progress.steps[step] = { hash: res.hash, amount_xlm: amount, from: from.publicKey(), to: destPub };
  save();
}
// Pool: legacy spendable (leave exactly 1.0 reserve after 0.00001 fee)
// + 0.65 from facilitator_v2. Guard amounts against live balances.
if (!progress.steps.pool_legacy) {
  const legacyBal = Number(await balance(roles.legacy.publicKey()));
  const amt = (Math.floor((legacyBal - 1.00001) * 1e7) / 1e7).toFixed(7);
  if (Number(amt) <= 0 || Number(amt) > 0.9) throw new Error(`legacy pool amount ${amt} out of guard, refusing`);
  await pay('pool_legacy', roles.legacy, roles.admin.publicKey(), amt);
}
if (!progress.steps.pool_facilitator) {
  const facBal = Number(await balance(roles.facilitator_v2.publicKey()));
  if (facBal - 0.65 < 1.3) throw new Error(`facilitator balance ${facBal} too low to pool 0.65, refusing`);
  await pay('pool_facilitator', roles.facilitator_v2, roles.admin.publicKey(), '0.65');
}
const adminBal = Number(await balance(roles.admin.publicKey()));
console.log('admin after pooling', adminBal, 'spendable', (adminBal - 1).toFixed(7));
if (!progress.steps.upload && adminBal - 1 < 16.9) {
  throw new Error(`admin spendable ${adminBal - 1} < 16.9 needed for upload declaration, refusing before spend`);
}

async function build(source, op, fee = '10000') {
  const acct = await server.getAccount(source.publicKey());
  return new StellarSdk.TransactionBuilder(acct, { fee, networkPassphrase: PASS })
    .addOperation(op).setTimeout(180).build();
}
const CAPS_XLM = { upload: 17.0, create: 0.5, init: 0.5, set_policy: 0.5, bound_allow: 0.5, approved: 0.5 };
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
  console.log(step, 'sim resource fee XLM', resourceXlm, 'cap', CAPS_XLM[step]);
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
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    got = await server.getTransaction(res.hash);
    if (got.status !== 'NOT_FOUND') break;
  }
  if (got.status !== 'SUCCESS') throw new Error(step + ' tx ' + res.hash + ' ' + got.status);
  progress.steps[step] = { hash: res.hash, ledger: got.ledger, sim_min_resource_fee_stroops: String(sim.minResourceFee) };
  save();
  console.log(step, 'SUCCESS', res.hash, 'ledger', got.ledger);
  return { hash: res.hash, returnValue: got.returnValue, ledger: got.ledger };
}

// Upload bound wasm (skip if hash already on-chain).
{
  const key = StellarSdk.xdr.LedgerKey.contractCode(
    new StellarSdk.xdr.LedgerKeyContractCode({ hash: Buffer.from(WASM_SHA, 'hex') }));
  const r = await server.getLedgerEntries(key);
  if (r.entries?.length && !progress.steps.upload) {
    console.log('wasm hash already on-chain, skipping upload');
    progress.steps.upload = { skipped_already_onchain: WASM_SHA };
    save();
  }
}
if (!progress.steps.upload) {
  await send('upload', await build(roles.admin,
    StellarSdk.Operation.uploadContractWasm({ wasm })), [roles.admin]);
  console.log('admin after upload', await balance(roles.admin.publicKey()));
}
if (!progress.salt_hex) {
  progress.salt_hex = Buffer.from(StellarSdk.hash(Buffer.from('orbit-guard-bound-v3-' + Date.now()))).toString('hex');
  save();
}
const create = await send('create', await build(roles.admin, StellarSdk.Operation.createCustomContract({
  address: StellarSdk.Address.fromString(roles.admin.publicKey()),
  wasmHash: Buffer.from(WASM_SHA, 'hex'), salt: Buffer.from(progress.salt_hex, 'hex'),
})), [roles.admin]);
const contractId = StellarSdk.Address.fromScVal(create.returnValue).toString();
progress.contract_id = contractId; save();
console.log('contract v3 bound', contractId);
const contract = new StellarSdk.Contract(contractId);
const addr = (k) => StellarSdk.nativeToScVal(
  StellarSdk.Address.fromString(typeof k === 'string' ? k : k.publicKey()), { type: 'address' });
const i128 = (n) => StellarSdk.nativeToScVal(BigInt(n), { type: 'i128' });
const u64 = (n) => StellarSdk.nativeToScVal(BigInt(n), { type: 'u64' });
const u32 = (n) => StellarSdk.nativeToScVal(n, { type: 'u32' });
const call = (step, source, fn, args, signers) =>
  build(source, contract.call(fn, ...args)).then((tx) => send(step, tx, signers));
async function simOnly(source, fn, args) {
  const tx = await build(source, contract.call(fn, ...args));
  const sim = await server.simulateTransaction(tx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) return 'ERR:' + sim.error;
  return StellarSdk.scValToNative(sim.result.retval);
}
await call('init', roles.admin, 'init', [addr(roles.admin)], [roles.admin]);
const policy = StellarSdk.nativeToScVal({
  per_call_cap: 5000000n, daily_cap: 50000000n, approval_above: 2500000n,
  allowlist: [StellarSdk.Address.fromString(roles.merchant.publicKey())], killed: false,
}, { type: { per_call_cap: ['symbol', 'i128'], daily_cap: ['symbol', 'i128'], approval_above: ['symbol', 'i128'], allowlist: ['symbol', 'address'], killed: ['symbol', 'bool'] } });
await call('set_policy', roles.admin, 'set_policy', [addr(roles.agent), policy], [roles.admin]);

const latest = await server.getLatestLedger();
if (!progress.intent_hash_hex) {
  progress.intent_hash_hex = createHash('sha256')
    .update(`orbit-bound-intent:${contractId}:${roles.agent.publicKey()}:${roles.merchant.publicKey()}:1000000:${USDC_SAC}:1`)
    .digest('hex');
  progress.expiry_ledger = latest.sequence + 10000;
  save();
}
const intentHash = Buffer.from(progress.intent_hash_hex, 'hex');
const expiry = progress.expiry_ledger;
const boundArgs = (nonce, amount, hash = intentHash, exp = expiry, payee = roles.merchant) => [
  addr(roles.agent), addr(payee), i128(amount), u64(nonce), addr(USDC_SAC), u32(exp),
  StellarSdk.nativeToScVal(hash, { type: 'bytes' }),
];
// Deny proofs first (simulation only, record nothing, spend nothing).
const denyExpired = await simOnly(roles.agent, 'authorize_bound',
  boundArgs(1, 1000000, intentHash, Math.max(1, latest.sequence - 1)));
const denyZeroHash = await simOnly(roles.agent, 'authorize_bound',
  boundArgs(1, 1000000, Buffer.alloc(32)));
const stranger = StellarSdk.Keypair.random();
const denyStranger = await simOnly(roles.agent, 'authorize_bound',
  boundArgs(3, 1000000, intentHash, expiry, stranger));
const denyCap = await simOnly(roles.agent, 'authorize_bound', boundArgs(4, 6000000));
const needs = await simOnly(roles.agent, 'authorize_bound', boundArgs(2, 3000000));
console.log('denyExpired', String(denyExpired).slice(0, 140));
console.log('denyZeroHash', String(denyZeroHash).slice(0, 140));
console.log('denyStranger', String(denyStranger).slice(0, 140));
console.log('denyCap', String(denyCap).slice(0, 140));
console.log('needsApproval', String(needs).slice(0, 140));

// ALLOW bound (records exact payee+amount+asset+expiry+intent hash).
const bound = await call('bound_allow', roles.agent, 'authorize_bound', boundArgs(1, 1000000), [roles.agent]);
const boundVal = StellarSdk.scValToNative(bound.returnValue);
const gotBound = await simOnly(roles.admin, 'get_bound', [addr(roles.agent), u64(1)]);
console.log('get_bound', JSON.stringify(gotBound, (k, v) => (typeof v === 'bigint' ? String(v) : Buffer.isBuffer(v) ? v.toString('hex') : v)));
const denyReplay = await simOnly(roles.agent, 'authorize_bound', boundArgs(1, 1000000));
console.log('denyReplay', String(denyReplay).slice(0, 140));
// Human APPROVED path.
const approved = await call('approved', roles.admin, 'authorize_approved',
  [addr(roles.agent), addr(roles.merchant), i128(3000000), u64(2)], [roles.admin, roles.agent]);
const approvedVal = StellarSdk.scValToNative(approved.returnValue);
const spent = await simOnly(roles.admin, 'spent_today', [addr(roles.agent)]);
const count = await simOnly(roles.admin, 'decision_count', []);
const adminOnChain = await simOnly(roles.admin, 'get_admin', []);
console.log('spent/count/admin', String(spent), String(count), String(adminOnChain));

// Refund facilitator pooling so hot wallet is restored.
if (!progress.steps.refund_facilitator) {
  const bal = Number(await balance(roles.admin.publicKey()));
  if (bal - 0.65 < 1.5) throw new Error(`admin balance ${bal} too low to refund facilitator, refusing`);
  await pay('refund_facilitator', roles.admin, roles.facilitator_v2.publicKey(), '0.65');
}
const boundPayee = gotBound?.payee?.toString?.() ?? String(gotBound?.payee ?? '');
const boundAsset = gotBound?.asset?.toString?.() ?? String(gotBound?.asset ?? '');
const boundHashHex = gotBound?.intent_hash instanceof Uint8Array
  ? Buffer.from(gotBound.intent_hash).toString('hex') : String(gotBound?.intent_hash ?? '');
const checks = {
  wasm_10413_sha_verified: sha === WASM_SHA,
  bound_allow_returned_false: boundVal === false,
  get_bound_payee_exact: boundPayee === roles.merchant.publicKey(),
  get_bound_amount_exact: String(gotBound?.amount) === '1000000',
  get_bound_asset_exact: boundAsset === USDC_SAC,
  get_bound_expiry_exact: Number(gotBound?.expiry_ledger) === expiry,
  get_bound_intent_hash_exact: boundHashHex === progress.intent_hash_hex,
  needs_approval_error_11: /#11|NeedsApproval/.test(String(needs)),
  approved_returned_true: approvedVal === true,
  deny_expired_error_14: /#14|Expired/.test(String(denyExpired)),
  deny_zero_hash_error_15: /#15|InvalidBinding/.test(String(denyZeroHash)),
  deny_stranger_error_5: /#5|PayeeNotAllowlisted/.test(String(denyStranger)),
  deny_cap_error_6: /#6|PerCallCapExceeded/.test(String(denyCap)),
  deny_replay_error_10: /#10|DuplicateNonce/.test(String(denyReplay)),
  spent_final_4000000: String(spent) === '4000000',
  count_final_2: String(count) === '2',
  admin_onchain_distinct: String(adminOnChain) === roles.admin.publicKey()
    && roles.admin.publicKey() !== roles.facilitator_v2.publicKey(),
};
const allPass = Object.values(checks).every(Boolean);
const proof = {
  contract: 'orbit-guard-policy-opt-bound', network: 'mainnet',
  revision: 'v3 payment-bound instance deployed 29 Dec 2026 owner ACC (15 XLM top-up to cold admin + pooled legacy/facilitator, facilitator refunded): authorize_bound/get_bound/transfer_admin wasm live on mainnet',
  wasm_bytes: 10413, wasm_sha256: WASM_SHA, wasm_hash: WASM_SHA,
  payment_bound_status: 'LIVE: authorize_bound records exact payee+amount+asset+expiry_ledger+intent_hash on mainnet; get_bound reads it back; expired/zero-hash/stranger/over-cap/replay rejected in simulation; facilitator must settle only matching terms before expiry',
  contract_id: contractId,
  admin: roles.admin.publicKey(), facilitator_v2: roles.facilitator_v2.publicKey(),
  legacy_facilitator: roles.legacy.publicKey(),
  agent: roles.agent.publicKey(), merchant: roles.merchant.publicKey(),
  bound_terms: {
    payee: roles.merchant.publicKey(), amount: '1000000', asset: USDC_SAC,
    expiry_ledger: expiry, intent_hash: progress.intent_hash_hex, nonce: 1,
  },
  steps: progress.steps,
  deny_simulations: {
    expired: String(denyExpired).slice(0, 300), zero_hash: String(denyZeroHash).slice(0, 300),
    stranger: String(denyStranger).slice(0, 300), over_cap: String(denyCap).slice(0, 300),
    needs_approval: String(needs).slice(0, 300), replay: String(denyReplay).slice(0, 300),
  },
  state_after: { spent_today: String(spent), decision_count: String(count), get_admin: String(adminOnChain) },
  balances_end_xlm: await balances(),
  checks, all_checks_pass: allPass,
  explorer: 'https://stellar.expert/explorer/public/contract/' + contractId,
  verified_at: new Date().toISOString(),
};
for (const rel of ['../public/soroban-proof-mainnet-v3.json']) {
  const file = new URL(rel, import.meta.url);
  const tmp = new URL(rel + '.tmp-' + process.pid, import.meta.url);
  writeFileSync(tmp, JSON.stringify(proof, null, 2) + '\n');
  renameSync(tmp, file);
}
console.log(JSON.stringify(proof, null, 2));
if (!allPass) { console.error('CHECKS FAILED', checks); process.exit(2); }
console.log('ALL CHECKS PASS');
