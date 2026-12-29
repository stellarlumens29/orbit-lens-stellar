import assert from 'node:assert';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { evaluate, DEFAULT_POLICY, validatePolicyPatch, receiptHash } from '../src/policy.js';
import { classifyOp, aggregate } from '../src/classify.js';
import { paymentRequired, paymentRequiredHeader, TESTNET } from '../src/stellar.js';
import { decodePaymentSignature, verifyAndSettle, paymentFingerprint, canonicalTransaction as facilitatorCanonicalTx } from '../src/facilitator.js';
import { isLoopbackHost, resolveAuthConfig, tokenMatches, extractToken, isAuthorized } from '../src/auth.js';
import { createRateLimiter, classifyRequest, requestCost, DEFAULT_LIMITS } from '../src/ratelimit.js';
import { createStateStore, resolveStateFile } from '../src/state.js';
import { createSerialQueue } from '../src/queue.js';
import { createIndexer, buildCatalog, buildHistory, queryCatalog, toCsv, extractPayee, migrateRow, resolveHorizon, resolveIndexFile, pruneWithProof, foldPruneChain, PRUNE_GENESIS, INDEX_ROW_CAP } from '../src/indexer.js';
import { evaluateClassifier, GOLDEN_CASES } from '../src/evaluate.js';
import { verifySettlementTx, stableLegs } from '../src/verify.js';
import { classifyEvidence, decodeEnvelope } from '../src/evidence.js';
import { validateAgent, evaluateAgent, usageFromLedger, mergeUsage, backtest, walletRisk, planRoute, alertPayload, sdkSnippet, DEFAULT_AGENTS } from '../src/control.js';
import { emptyGuardState, guardRate, guardReserve, guardRelease, guardCommit, fingerprintMaterial, canonicalJson, canonicalTransaction as workerCanonicalTx } from '../worker/src/guard.js';
import { attestIntent, verifyIntentBinding, createNonceRegistry, normalizeIntent, intentId } from '../src/intent.js';
import { checkKeySeparation, assertKeySeparation, auditAppend, auditVerify, AUDIT_CAP } from '../src/audit.js';
import { runDemo } from '../scripts/intent-demo.mjs';
import { unitEconomics, LIVE_PRICE_USDC } from '../src/pricing.js';
import { OrbitLensClient, mcpManifest, MCP_TOOLS } from '../src/client.js';

const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

// Policy gate
assert.equal(evaluate(DEFAULT_POLICY, 0, { host: 'api.weather.example', category: 'data', amountUsdc: 0.05 }).decision, 'ALLOW');
assert.equal(evaluate(DEFAULT_POLICY, 0, { host: 'evil.example', category: 'data', amountUsdc: 0.05 }).decision, 'DENY');
assert.equal(evaluate(DEFAULT_POLICY, 0, { host: 'api.translate.example', category: 'ai', amountUsdc: 0.35 }).decision, 'NEEDS_APPROVAL');
assert.equal(evaluate(DEFAULT_POLICY, 4.99, { host: 'api.weather.example', category: 'data', amountUsdc: 0.05 }).decision, 'DENY');
assert.equal(evaluate(DEFAULT_POLICY, 0, { host: 'api.weather.example', category: 'gambling', amountUsdc: 0.05 }).decision, 'DENY');
assert.equal(evaluate(DEFAULT_POLICY, 0, { host: 'api.weather.example', category: 'data', amountUsdc: -1 }).decision, 'DENY');
assert.equal(evaluate(DEFAULT_POLICY, 0, { host: 'api.weather.example', category: 'data', amountUsdc: NaN }).decision, 'DENY');
assert.equal(evaluate(DEFAULT_POLICY, 0, { host: 'API.WEATHER.EXAMPLE', category: 'data', amountUsdc: 0.05 }).decision, 'ALLOW');

// Policy patch validation: firewall cannot be silently disabled
assert.ok(validatePolicyPatch(DEFAULT_POLICY, { dailyCapUsdc: -5 }).error);
assert.ok(validatePolicyPatch(DEFAULT_POLICY, { perCallCapUsdc: 'abc' }).error);
assert.ok(validatePolicyPatch(DEFAULT_POLICY, { approvalAboveUsdc: 99 }).error);
assert.ok(validatePolicyPatch(DEFAULT_POLICY, { allowlist: 'api.weather.example' }).error);
assert.ok(validatePolicyPatch(DEFAULT_POLICY, { allowlist: ['not a host'] }).error);
assert.equal(validatePolicyPatch(DEFAULT_POLICY, { dailyCapUsdc: 10 }).policy.dailyCapUsdc, 10);

// Receipt hash: SHA-256 truncated, key-order independent, collision-resistant length
assert.equal(receiptHash({ a: 1, b: 2 }), receiptHash({ b: 2, a: 1 }));
assert.equal(receiptHash({ a: 1 }).length, 16);
assert.notEqual(receiptHash({ a: 1 }), receiptHash({ a: 2 }));

// Classifier v3: Horizon rows are triage; only SAC-transfer-shaped
// invokes become candidates for envelope evidence grading.
const P1 = 'GAUA7XL5K54CC2DDGP77FJ2YBHRJLT36CPZDXWPM6MP7MANOGG77PNJU';
const P2 = 'GCAQSQVXUJZPDND4EUWQYRCJ64IGQ3REQK2CVSXHUQQ26GCTEMIGJDSC';
const sorobanUsdc = { type: 'invoke_host_function', source_account: P1, asset_balance_changes: [
  { asset_code: 'USDC', asset_issuer: USDC_ISSUER, amount: '0.0500000', from: P1 },
  { asset_code: 'USDC', asset_issuer: USDC_ISSUER, amount: '0.0500000', to: P2 }] };
assert.equal(classifyOp(sorobanUsdc).label, 'CANDIDATE_AGENT_PAYMENT');
assert.equal(classifyOp(sorobanUsdc).evidenceTier, 'CANDIDATE');
assert.equal(classifyOp(sorobanUsdc).payer, P1);
assert.equal(classifyOp(sorobanUsdc).payee, P2);
// Spoofed USDC code from a random issuer must NOT read as a likely payment
const spoof = { type: 'invoke_host_function', asset_balance_changes: [{ asset_code: 'USDC', asset_issuer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', amount: '0.0500000' }] };
assert.equal(classifyOp(spoof).label, 'OTHER');
// Bare Soroban invoke with no stablecoin movement is not a payment
assert.equal(classifyOp({ type: 'invoke_host_function', asset_balance_changes: [] }).label, 'OTHER');
// Bare claimable-balance claim with no movement scores nothing
assert.equal(classifyOp({ type: 'claim_claimable_balance' }).score, 0);
assert.equal(classifyOp({ type: 'create_account' }).label, 'OTHER');
assert.equal(classifyOp({ type: 'path_payment_strict_receive', source_account: P1, to: P2, asset_code: 'USDC', asset_issuer: USDC_ISSUER, amount: '0.2500000', source_asset_code: 'XLM', source_amount: '1.1' }).label, 'POSSIBLE_AGENT_PAYMENT'); // path payment is the wrong shape for x402/MPP charge
assert.equal(classifyOp({ type: 'create_claimable_balance', asset: `USDC:${USDC_ISSUER}`, amount: '0.5000000' }).label, 'POSSIBLE_AGENT_PAYMENT');
assert.equal(classifyOp({ type: 'create_claimable_balance', asset: 'USDC:GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', amount: '0.5000000' }).label, 'OTHER');
// Treasury-size move and self path conversion are counter-evidence
assert.equal(classifyOp({ type: 'payment', source_account: P1, to: P2, asset_code: 'USDC', asset_issuer: USDC_ISSUER, amount: '50000' }).evidenceTier, 'COUNTEREVIDENCE');
const selfPath = classifyOp({ type: 'path_payment_strict_send', source_account: P1, to: P1,
  asset_code: 'USDC', asset_issuer: USDC_ISSUER, amount: '0.25',
  source_asset_code: 'XLM', source_amount: '1.1' });
assert.equal(selfPath.label, 'OTHER');
assert.equal(selfPath.evidenceTier, 'COUNTEREVIDENCE');
assert.ok(selfPath.counterevidence.length > 0);
// Classic payment to a distinct party: possible, never candidate
assert.equal(classifyOp({ type: 'payment', source_account: P1, to: P2,
  asset_code: 'USDC', asset_issuer: USDC_ISSUER, amount: '0.05' }).label, 'POSSIBLE_AGENT_PAYMENT');
// Mint-only legs never make a payment pair
assert.equal(classifyOp({ type: 'invoke_host_function', asset_balance_changes: [
  { asset_code: 'USDC', asset_issuer: USDC_ISSUER, amount: '0.05', type: 'mint', to: P2 }] }).evidenceTier,
  'COUNTEREVIDENCE');
const agg = aggregate([sorobanUsdc, sorobanUsdc, spoof]);
assert.equal(agg.candidate, 2);
assert.equal(agg.likely, 2); // back-compat alias
assert.equal(agg.usdcVolume, 0.1);
assert.equal(agg.medianLikelyUsdc, 0.05);

// Envelope evidence grading on real transaction fixtures (offline):
// Orbit's own facilitator settlement must grade VERIFIED_PROTOCOL_SHAPE,
// a mainnet DEX swap invoke must grade COUNTEREVIDENCE.
{
  const fx = JSON.parse(fs.readFileSync(new URL('./fixtures-evidence.json', import.meta.url), 'utf8'));
  const v = classifyEvidence(fx.verified.tx, { network: fx.verified.network, op: fx.verified.op });
  assert.equal(v.tier, 'VERIFIED_PROTOCOL_SHAPE');
  assert.equal(v.evidenceScore, 100);
  assert.equal(v.function, 'transfer');
  assert.equal(v.amountUsdc, 0.05);
  assert.ok(v.payer && v.payee && v.payer !== v.payee);
  assert.ok(v.sponsor && v.sponsor !== v.payer);
  assert.ok(v.checks.every((c) => c.status === 'pass'));
  assert.match(v.protocol, /x402 exact \/ MPP/);
  const sw = classifyEvidence(fx.swap.tx, { network: fx.swap.network, op: fx.swap.op });
  assert.equal(sw.tier, 'COUNTEREVIDENCE');
  assert.notEqual(sw.function, 'transfer');
  assert.ok(sw.counterevidence.length > 0);
  const cp = classifyEvidence(fx.contractPayee.tx,
    { network: fx.contractPayee.network, op: fx.contractPayee.op });
  assert.equal(cp.tier, 'COUNTEREVIDENCE'); // payer-submitted transfer into a contract = deposit shape
  assert.ok(cp.payee.startsWith('C'));
  assert.ok(cp.counterevidence.some((x) => x.includes('contract party')));
  // Malformed / truncated / oversized envelopes never throw, never verify
  for (const bad of ['', 'not-base64!!!', fx.verified.tx.envelope_xdr.slice(0, 40),
    'A'.repeat(400000)]) {
    const e = classifyEvidence({ ...fx.verified.tx, envelope_xdr: bad },
      { network: 'testnet', op: fx.verified.op });
    assert.notEqual(e.tier, 'VERIFIED_PROTOCOL_SHAPE');
  }
  assert.throws(() => decodeEnvelope(''), /missing envelope/);
  // Failed and multi-op transactions are counter-evidence
  assert.equal(classifyEvidence({ ...fx.verified.tx, successful: false },
    { network: 'testnet', op: fx.verified.op }).tier, 'COUNTEREVIDENCE');
  assert.equal(classifyEvidence({ ...fx.verified.tx, operation_count: 3 },
    { network: 'testnet', op: fx.verified.op }).tier, 'COUNTEREVIDENCE');
  // v1 row migration: classic/path likely demoted, invoke stays candidate,
  // self path conversion becomes counter-evidence
  const base = { id: '1', pagingToken: '1', tx: 'a'.repeat(64), at: '2026-12-26T00:00:00Z',
    source: P1, payee: P2, score: 8, label: 'LIKELY_AGENT_PAYMENT', amountUsdc: 0.1, reasons: [] };
  assert.equal(migrateRow({ ...base, type: 'payment' }).label, 'POSSIBLE_AGENT_PAYMENT');
  assert.equal(migrateRow({ ...base, type: 'invoke_host_function' }).label, 'CANDIDATE_AGENT_PAYMENT');
  assert.equal(migrateRow({ ...base, type: 'path_payment_strict_send', payee: P1 }).evidenceTier,
    'COUNTEREVIDENCE');
  // Rate cost: evidence endpoint costs more than a cached read
  assert.ok(requestCost('/api/evidence') > requestCost('/api/state'));
}

// x402 v2 terms
const terms = paymentRequired({ resource: '/api/paid/weather', description: 'Weather nowcast', amountUsdc: 0.05, payTo: 'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL' });
assert.equal(terms.x402Version, 2);
assert.equal(terms.accepts[0].scheme, 'exact');
assert.equal(terms.accepts[0].network, 'stellar:testnet');
assert.equal(terms.accepts[0].amount, '500000');
assert.equal(terms.accepts[0].asset, TESTNET.usdcContract);
assert.deepEqual(JSON.parse(Buffer.from(paymentRequiredHeader(terms), 'base64').toString()), terms);

// Facilitator payload decoding rejects garbage before any verification
assert.equal(decodePaymentSignature('not-base64-json!!!'), null);
assert.equal(decodePaymentSignature(Buffer.from('{"x402Version":1}').toString('base64')), null);
assert.equal(decodePaymentSignature(''), null);
assert.ok(decodePaymentSignature(Buffer.from(JSON.stringify({ x402Version: 2, accepted: {}, payload: {} })).toString('base64')));

// ---- Auth (src/auth.js) ----
assert.ok(isLoopbackHost('127.0.0.1') && isLoopbackHost('localhost') && isLoopbackHost('::1') && isLoopbackHost('127.0.0.2'));
assert.ok(!isLoopbackHost('0.0.0.0') && !isLoopbackHost('192.168.1.10') && !isLoopbackHost('::') && !isLoopbackHost('example.com'));
// Loopback + no token = judge-friendly open; non-loopback + no token = fail closed
assert.equal(resolveAuthConfig({ host: '127.0.0.1', token: '' }).required, false);
assert.equal(resolveAuthConfig({ host: '127.0.0.1', token: undefined }).mode, 'loopback-open');
assert.throws(() => resolveAuthConfig({ host: '0.0.0.0', token: '' }), /ORBIT_TOKEN/);
assert.throws(() => resolveAuthConfig({ host: '192.168.1.10' }), /refusing to start/);
assert.throws(() => resolveAuthConfig({ host: '127.0.0.1', token: 'short' }), /too weak/);
assert.throws(() => resolveAuthConfig({ host: '127.0.0.1', token: 'a'.repeat(32) }), /too weak/, 'repeated-char token rejected');
const authCfg = resolveAuthConfig({ host: '0.0.0.0', token: 'orbit-test-token-0123456789abcdef' });
assert.equal(authCfg.required, true);
// Token set => required even from loopback
assert.equal(resolveAuthConfig({ host: '127.0.0.1', token: 'orbit-test-token-0123456789abcdef' }).required, true);
assert.ok(tokenMatches('orbit-test-token-0123456789abcdef', 'orbit-test-token-0123456789abcdef'));
assert.ok(!tokenMatches('orbit-test-token-0123456789abcdeg', 'orbit-test-token-0123456789abcdef'));
assert.ok(!tokenMatches('short', 'orbit-test-token-0123456789abcdef')); // length mismatch must not throw
assert.ok(!tokenMatches('', 'orbit-test-token-0123456789abcdef') && !tokenMatches(null, 'orbit-test-token-0123456789abcdef'));
assert.equal(extractToken({ authorization: 'Bearer xyz' }), 'xyz');
assert.equal(extractToken({ authorization: 'bearer xyz' }), 'xyz');
assert.equal(extractToken({ 'x-orbit-token': 'xyz' }), 'xyz');
assert.equal(extractToken({ authorization: 'Basic xyz' }), null);
assert.ok(isAuthorized({ authorization: 'Bearer orbit-test-token-0123456789abcdef' }, authCfg));
assert.ok(!isAuthorized({}, authCfg));
assert.ok(isAuthorized({}, resolveAuthConfig({ host: '127.0.0.1' })));

// ---- Rate limiter (src/ratelimit.js) ----
assert.equal(classifyRequest('GET', '/api/paid/weather'), 'paid');
assert.equal(classifyRequest('POST', '/api/policy'), 'write');
assert.equal(classifyRequest('GET', '/api/state'), 'read');
assert.ok(DEFAULT_LIMITS.paid.capacity < DEFAULT_LIMITS.write.capacity);
assert.ok(DEFAULT_LIMITS.write.capacity < DEFAULT_LIMITS.read.capacity);
assert.ok(requestCost('/api/scan') > requestCost('/api/state'));
{
  let t = 1_000_000;
  const rl = createRateLimiter({ now: () => t });
  for (let i = 0; i < DEFAULT_LIMITS.write.capacity; i++) assert.ok(rl.check('1.2.3.4', 'write').allowed);
  const denied = rl.check('1.2.3.4', 'write');
  assert.ok(!denied.allowed && denied.retryAfterSec >= 1);
  assert.ok(rl.check('5.6.7.8', 'write').allowed); // per-IP isolation
  assert.ok(rl.check('1.2.3.4', 'read').allowed); // per-class isolation
  t += 2000; // write refills 0.5/s -> exactly one more token
  assert.ok(rl.check('1.2.3.4', 'write').allowed);
  assert.ok(!rl.check('1.2.3.4', 'write').allowed);
  // Expensive reads drain the read bucket faster
  const rl2 = createRateLimiter({ now: () => t });
  let scans = 0;
  while (rl2.check('9.9.9.9', 'read', requestCost('/api/scan')).allowed) scans++;
  assert.equal(scans, DEFAULT_LIMITS.read.capacity / requestCost('/api/scan'));
}

// ---- Serial queue (src/queue.js) ----
{
  const q = createSerialQueue();
  const order = [];
  let running = 0; let maxRunning = 0;
  const job = (n, fail = false) => q.enqueue(async () => {
    running++; maxRunning = Math.max(maxRunning, running);
    await new Promise((r) => setTimeout(r, 5));
    running--; order.push(n);
    if (fail) throw new Error('boom');
    return n;
  });
  const results = await Promise.allSettled([job(1), job(2, true), job(3), job(4)]);
  assert.deepEqual(order, [1, 2, 3, 4]); // FIFO, one at a time
  assert.equal(maxRunning, 1);
  assert.equal(results[1].status, 'rejected');
  assert.equal(results[3].value, 4); // failure does not poison the queue
  assert.equal(q.pending, 0);
}

// ---- Persistent state (src/state.js) ----
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-state-test-'));
{
  const file = path.join(tmpDir, '.orbit-state.json');
  const store = createStateStore(file);
  const data = store.load();
  data.policy = { ...data.policy, dailyCapUsdc: 7 };
  data.ledger.unshift({ at: new Date().toISOString(), decision: 'DENY', amountUsdc: 0.08, receipt: 'abc' });
  data.approvals.unshift({ id: 'live', at: new Date().toISOString(), api: 'x', host: 'api.weather.example', amountUsdc: 0.3, decision: 'NEEDS_APPROVAL', reasons: [], category: 'data', result: 'r', expiresAt: Date.now() + 60000 });
  data.approvals.unshift({ id: 'expired', expiresAt: Date.now() - 1000 });
  const fp = 'a'.repeat(64);
  store.markReplay(fp); // persists everything, atomically
  assert.ok(fs.existsSync(file));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(tmpDir).filter((f) => f.includes('.tmp-')), []); // no temp leftovers

  const reloaded = createStateStore(file);
  const d2 = reloaded.load();
  assert.equal(d2.policy.dailyCapUsdc, 7);
  assert.equal(d2.ledger.length, 1);
  assert.deepEqual(d2.approvals.map((x) => x.id), ['live']); // expired pruned on load
  assert.ok(reloaded.hasReplay(fp)); // replay guard survives restart
  assert.ok(!reloaded.hasReplay('b'.repeat(64)));

  // Corrupt file: quarantined, defaults loaded, never silently overwritten
  fs.writeFileSync(file, '{not json');
  const corrupt = createStateStore(file, { logger: { warn() {} } });
  assert.equal(corrupt.load().policy.dailyCapUsdc, DEFAULT_POLICY.dailyCapUsdc);
  assert.ok(fs.readdirSync(tmpDir).some((f) => f.includes('.corrupt-')));

  // Hand-edited invalid policy cannot disable the firewall via the state file
  fs.writeFileSync(file, JSON.stringify({ policy: { dailyCapUsdc: -5 }, ledger: 'nope', replay: [{ fp: 'zz', at: Date.now() }, { fp, at: Date.now() - 8 * 24 * 3600 * 1000 }] }));
  const guarded = createStateStore(file);
  const d3 = guarded.load();
  assert.equal(d3.policy.dailyCapUsdc, DEFAULT_POLICY.dailyCapUsdc);
  assert.deepEqual(d3.ledger, []);
  assert.ok(!guarded.hasReplay(fp)); // stale replay entry pruned

  assert.equal(resolveStateFile({ ORBIT_STATE_FILE: 'none' }, '/root'), null);
  assert.equal(resolveStateFile({}, '/root'), '/root/.orbit-state.json');
  assert.equal(resolveStateFile({ ORBIT_STATE_FILE: 'sub/s.json' }, '/root'), '/root/sub/s.json');
}

// ---- Facilitator replay + queue (injected scheme, no network) ----
{
  const requirements = { scheme: 'exact', network: 'stellar:testnet', amount: '500000', asset: TESTNET.usdcContract, payTo: 'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL' };
  const headerFor = (n) => Buffer.from(JSON.stringify({ x402Version: 2, accepted: requirements, payload: { n } })).toString('base64');
  let settleCount = 0; let valid = true;
  const getScheme = async () => ({
    facilitator: 'GFACILITATOR',
    scheme: {
      verify: async () => ({ isValid: valid, payer: 'GPAYER', invalidReason: 'nope' }),
      settle: async () => { settleCount++; await new Promise((r) => setTimeout(r, 10)); return { success: true, transaction: String(settleCount).repeat(64), payer: 'GPAYER' }; },
    },
  });
  const file = path.join(tmpDir, 'facilitator-state.json');
  const store = createStateStore(file); store.load();
  const opts = { queue: createSerialQueue(), hasReplay: (fp) => store.hasReplay(fp), markReplay: (fp) => store.markReplay(fp), getScheme };

  const first = await verifyAndSettle(headerFor(1), requirements, opts);
  assert.ok(first.ok && settleCount === 1);
  const replay = await verifyAndSettle(headerFor(1), requirements, opts);
  assert.ok(!replay.ok && /replay/.test(replay.error) && settleCount === 1);
  // Replay survives a restart (fresh store over the same file)
  const store2 = createStateStore(file); store2.load();
  const afterRestart = await verifyAndSettle(headerFor(1), requirements,
    { ...opts, hasReplay: (fp) => store2.hasReplay(fp), markReplay: (fp) => store2.markReplay(fp) });
  assert.ok(!afterRestart.ok && /replay/.test(afterRestart.error) && settleCount === 1);
  // Concurrent duplicates: exactly one settles
  const dup = await Promise.all([
    verifyAndSettle(headerFor(2), requirements, opts),
    verifyAndSettle(headerFor(2), requirements, opts),
  ]);
  assert.equal(dup.filter((x) => x.ok).length, 1);
  assert.equal(settleCount, 2);
  // Verify failure does not burn the payload
  valid = false;
  assert.ok(!(await verifyAndSettle(headerFor(3), requirements, opts)).ok);
  valid = true;
  assert.ok((await verifyAndSettle(headerFor(3), requirements, opts)).ok);
  // Replay persistence failure = fail closed, no settle
  const before = settleCount;
  const closed = await verifyAndSettle(headerFor(4), requirements,
    { ...opts, markReplay: () => { throw new Error('disk full'); } });
  assert.ok(!closed.ok && /persistence failed/.test(closed.error) && settleCount === before);
}


// ---- Persistent indexer + live catalog (injected Horizon, no network) ----
{
  assert.equal(resolveHorizon({}).horizon, 'https://horizon.stellar.org');
  assert.equal(resolveHorizon({ ORBIT_INDEX_NETWORK: 'testnet' }).network, 'testnet');
  assert.throws(() => resolveHorizon({ ORBIT_INDEX_NETWORK: 'evil.example' }), /mainnet or testnet/);
  assert.equal(resolveIndexFile({ ORBIT_INDEX_FILE: 'none' }, '/root'), null);
  assert.equal(resolveIndexFile({}, '/root'), '/root/.orbit-index.json');
  assert.throws(() => createIndexer({ horizon: 'https://evil.example' }), /public Stellar Horizon/);

  const PAYER = 'GAUA7XL5K54CC2DDGP77FJ2YBHRJLT36CPZDXWPM6MP7MANOGG77PNJU';
  const PAYEE = 'GCAQSQVXUJZPDND4EUWQYRCJ64IGQ3REQK2CVSXHUQQ26GCTEMIGJDSC';
  const mkOp = (n, amount, to = PAYEE) => ({
    id: String(284289000000000000n + BigInt(n)), paging_token: String(284289000000000000n + BigInt(n)),
    transaction_hash: n.toString(16).padStart(64, '0'), type: 'invoke_host_function',
    created_at: '2026-12-26T01:00:0' + n + 'Z', source_account: PAYER, to,
    asset_balance_changes: [
      { asset_code: 'USDC', asset_issuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN', amount: String(amount), from: PAYER },
      { asset_code: 'USDC', asset_issuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN', amount: String(amount), to }],
  });
  // Payee extraction: classic `to`, Soroban balance-change leg, self excluded
  assert.equal(extractPayee(mkOp(1, 0.3)), PAYEE);
  assert.equal(extractPayee({ source_account: PAYER, asset_balance_changes: [
    { asset_code: 'USDC', asset_issuer: USDC_ISSUER, to: PAYER, amount: '9' },
    { asset_code: 'USDC', asset_issuer: USDC_ISSUER, to: PAYEE, amount: '0.3' }] }), PAYEE);
  // Unverified-asset legs never mint a payee (fake USDC / XLM swap leg)
  assert.equal(extractPayee({ source_account: PAYER, asset_balance_changes: [
    { asset_code: 'USDC', asset_issuer: 'G' + 'D'.repeat(55), to: PAYEE, amount: '9' }] }), null);
  assert.equal(extractPayee({ source_account: PAYER, asset_balance_changes: [] }), null);

  // Catalog: likely payee only, median/volume/payers derived, self excluded
  const file = path.join(tmpDir, 'index.json');
  const pages = [
    [mkOp(3, 0.3), mkOp(2, 0.1), mkOp(1, 0.2)],
    [mkOp(5, 0.5), mkOp(4, 16.07)], // 16.07 = possible, counted on entry
  ];
  const urls = [];
  const fetchFn = async (url) => {
    if (String(url).includes('/transactions/')) {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    urls.push(url);
    const records = pages[urls.length - 1] || [];
    return { ok: true, json: async () => ({
      _embedded: { records },
      _links: { next: { href: 'https://horizon.stellar.org/operations?cursor=x&order=desc' } },
    }) };
  };
  const idx = createIndexer({ file, fetchFn, logger: { warn() {} } });
  idx.load();
  const r1 = await idx.sync({ pages: 1 });
  assert.equal(r1.added, 3);
  assert.equal(r1.stats.candidate, 3);
  assert.equal(r1.stats.likely, 3);
  assert.equal(r1.catalog.length, 1);
  assert.equal(r1.catalog[0].payee, PAYEE);
  assert.equal(r1.catalog[0].medianUsdc, 0.2);
  assert.equal(r1.catalog[0].volumeUsdc, 0.6);
  // Dedupe: re-ingesting the same operations adds nothing
  assert.equal(idx.ingest(pages[0]), 0);
  // Forward sync resumes from persisted cursor (asc), never re-seeds desc
  const r2 = await idx.sync({ pages: 1 });
  assert.equal(r2.added, 2);
  assert.match(urls[1], /order=asc/);
  assert.ok(urls[1].includes('cursor=' + pages[0][0].paging_token));
  assert.equal(r2.catalog[0].candidate, 5);
  assert.equal(r2.catalog[0].likely, 5);
  assert.equal(r2.catalog[0].possible, 0);
  assert.equal(r2.catalog[0].payments, 5);
  // Persistence across restart + file mode 600
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const idx2 = createIndexer({ file, fetchFn, logger: { warn() {} } });
  idx2.load();
  assert.equal(idx2.stats().retained, 5);
  assert.equal(idx2.stats().indexedTotal, 5);
  assert.equal(idx2.catalog()[0].payee, PAYEE);
  // Possible-only and self payees never mint catalog entries
  const rows = idx2.snapshot().recent;
  assert.equal(buildCatalog(rows.map((r) => ({ ...r, label: 'POSSIBLE_AGENT_PAYMENT', evidenceTier: 'POSSIBLE' }))).length, 0);
  assert.equal(buildCatalog(rows.map((r) => ({ ...r, evidenceTier: 'COUNTEREVIDENCE' }))).length, 0);
  assert.equal(buildCatalog(rows.map((r) => ({ ...r, payee: r.source }))).length, 0);
  // Corrupt index quarantined, starts empty
  fs.writeFileSync(file, '{broken');
  const idx3 = createIndexer({ file, fetchFn, logger: { warn() {} } });
  idx3.load();
  assert.equal(idx3.stats().retained, 0);
  assert.ok(fs.readdirSync(tmpDir).some((f) => f.startsWith('index.json.corrupt-')));
  // Hand-edited bogus rows are dropped on load (no markup/score injection)
  fs.writeFileSync(file, JSON.stringify({ cursor: '123', rows: [
    { id: '1', pagingToken: '1', tx: 'z'.repeat(64), type: '<script>', at: '2026-12-26T01:00:00Z',
      source: null, payee: PAYEE, score: 99, label: 'LIKELY_AGENT_PAYMENT', amountUsdc: 1, reasons: [] },
  ] }));
  const idx4 = createIndexer({ file, fetchFn, logger: { warn() {} } });
  idx4.load();
  assert.equal(idx4.stats().retained, 0);
  // Bad sync params rejected
  await assert.rejects(() => idx4.sync({ direction: 'sideways' }), /forward or backfill/);
}

// ---- Integration: real server subprocess (loopback, temp state, no network
// paths exercised: DENY/NEEDS_APPROVAL/approve-reject never settle) ----
const repoRoot = fileURLToPath(new URL('../', import.meta.url));
function spawnServer(env) {
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: repoRoot,
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', ORBIT_TOKEN: '', ORBIT_INDEXER: 'off', ORBIT_INDEX_FILE: 'none', ORBIT_MERCHANT_PUBKEY: USDC_ISSUER, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = ''; let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.collected = () => ({ out, err });
  return child;
}
async function startServer(env) {
  const child = spawnServer(env);
  const base = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server start timeout: ' + JSON.stringify(child.collected()))), 10000);
    child.stdout.on('data', () => {
      const m = /Orbit Lens http:\/\/[^:]+:(\d+)/.exec(child.collected().out);
      if (m) { clearTimeout(timer); resolve('http://127.0.0.1:' + m[1]); }
    });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error('server exited ' + code + ': ' + JSON.stringify(child.collected()))); });
  });
  return { child, base };
}
async function stopServer(child) {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([
    new Promise((r) => child.on('exit', r)),
    new Promise((r) => setTimeout(() => { child.kill('SIGKILL'); r(); }, 3000).unref()),
  ]);
}
const post = (base, p, bodyObj, headers = {}) => fetch(base + p, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(bodyObj),
});

{ // A) loopback-open + persistence across restart
  const file = path.join(tmpDir, 'integration-state.json');
  let approvalId;
  let s = await startServer({ ORBIT_STATE_FILE: file });
  try {
    assert.equal((await post(s.base, '/api/policy', { dailyCapUsdc: 7 })).status, 200);
    const deny = await (await post(s.base, '/api/agent/run', { id: 'unknown' })).json();
    assert.equal(deny.rec.decision, 'DENY');
    const needs = await (await post(s.base, '/api/agent/run', { id: 'translate' })).json();
    assert.equal(needs.rec.decision, 'NEEDS_APPROVAL');
    approvalId = needs.approvalId;
    assert.ok(approvalId && approvalId !== needs.rec.receipt, 'approval id is unique, not bare receipt');
  } finally { await stopServer(s.child); }
  assert.ok(fs.existsSync(file));
  s = await startServer({ ORBIT_STATE_FILE: file });
  try {
    const st = await (await fetch(s.base + '/api/state')).json();
    assert.equal(st.policy.dailyCapUsdc, 7); // policy persisted
    assert.ok(st.ledger.length >= 2); // ledger persisted
    assert.equal(st.approvals.length, 1); // approval persisted
    const rejected = await (await post(s.base, '/api/approve', { id: approvalId, ok: false })).json();
    assert.equal(rejected.rec.decision, 'DENIED');
    const st2 = await (await fetch(s.base + '/api/state')).json();
    assert.equal(st2.approvals.length, 0);
    assert.equal(st2.indexer.autoSync, false); // tests never hit Horizon
    const idxSnap = await (await fetch(s.base + '/api/indexer')).json();
    assert.equal(idxSnap.stats.network, 'mainnet');
    assert.ok(Array.isArray(idxSnap.catalog));
    const cat = await (await fetch(s.base + '/api/catalog')).json();
    assert.equal(cat.source, 'horizon-indexer');
    assert.ok(cat.demoCatalog.every((c) => /demo list price/.test(c.source)));
    assert.ok(Array.isArray(idxSnap.history.buckets));
    const hist = await (await fetch(s.base + '/api/history?bucketMinutes=60')).json();
    assert.ok(Array.isArray(hist.buckets));
    const health = await (await fetch(s.base + '/api/health')).json();
    assert.equal(health.ok, true);
    const exp = await fetch(s.base + '/api/export?type=catalog&format=csv');
    assert.equal(exp.status, 200);
    assert.match(exp.headers.get('content-type'), /text\/csv/);
    assert.equal((await fetch(s.base + '/api/export?type=nope')).status, 400);
    assert.equal((await fetch(s.base + '/api/export?format=xml')).status, 400);
    assert.equal((await post(s.base, '/api/indexer/sync', { pages: 99 })).status, 400);
    assert.equal((await post(s.base, '/api/indexer/sync', { direction: 'sideways' })).status, 400);
  } finally { await stopServer(s.child); }
}

{ // B) ORBIT_TOKEN set: POSTs + operator GETs require it (even on loopback)
  const token = 'test-token-0123456789abcdef';
  const s = await startServer({ ORBIT_STATE_FILE: path.join(tmpDir, 'auth-state.json'), ORBIT_TOKEN: token });
  try {
    const noAuth = await post(s.base, '/api/policy', {});
    assert.equal(noAuth.status, 401);
    assert.ok(noAuth.headers.get('www-authenticate'));
    assert.equal((await post(s.base, '/api/policy', {}, { authorization: 'Bearer wrong-token-0123456789' })).status, 401);
    assert.equal((await post(s.base, '/api/policy', {}, { authorization: 'Bearer ' + token })).status, 200);
    assert.equal((await post(s.base, '/api/policy', {}, { 'x-orbit-token': token })).status, 200);
    assert.equal((await post(s.base, '/api/agent/run', { id: 'unknown' })).status, 401);
    assert.equal((await post(s.base, '/api/approve', { id: 'x', ok: false })).status, 401);
    assert.equal((await post(s.base, '/api/indexer/sync', { pages: 1 })).status, 401);
    // Operator-state GETs are token-gated in token mode; public reads open
    assert.equal((await fetch(s.base + '/api/state')).status, 401);
    assert.equal((await fetch(s.base + '/api/control')).status, 401);
    assert.equal((await fetch(s.base + '/api/state',
      { headers: { authorization: 'Bearer ' + token } })).status, 200);
    assert.equal((await fetch(s.base + '/api/control',
      { headers: { 'x-orbit-token': token } })).status, 200);
    // Alerts preview (last ledger rec), SDK snippet (agent caps/wallet)
    // and backtest (agent policy) are operator reads too: no token, no data
    for (const route of ['/api/alerts/preview', '/api/sdk', '/api/backtest']) {
      assert.equal((await fetch(s.base + route)).status, 401, route);
      assert.equal((await fetch(s.base + route,
        { headers: { authorization: 'Bearer ' + token } })).status, 200, route);
    }
    assert.equal((await fetch(s.base + '/api/proof')).status, 200);
    // Account/horizon network param validated, never silently testnet
    assert.equal((await fetch(s.base + '/api/account?id=' + 'G' + 'A'.repeat(55)
      + '&network=evil')).status, 400);
    assert.equal((await fetch(s.base + '/api/horizon?network=evil')).status, 400);
  } finally { await stopServer(s.child); }
}

{ // C) fail closed: non-loopback without token, and too-short token
  for (const env of [{ HOST: '0.0.0.0', ORBIT_TOKEN: '' }, { ORBIT_TOKEN: 'short' }]) {
    const child = spawnServer({ ORBIT_STATE_FILE: path.join(tmpDir, 'closed-state.json'), ...env });
    const code = await Promise.race([
      new Promise((r) => child.on('exit', r)),
      new Promise((r) => setTimeout(() => r('timeout'), 10000).unref()),
    ]);
    if (code === 'timeout') { await stopServer(child); assert.fail('server should have refused to start: ' + JSON.stringify(env)); }
    assert.notEqual(code, 0);
    assert.match(child.collected().err, /ORBIT_TOKEN/);
  }
}

{ // D) rate limits: paid < write < read bursts, then 429 + Retry-After
  const s = await startServer({ ORBIT_STATE_FILE: path.join(tmpDir, 'rate-state.json') });
  try {
    let paid402 = 0; let paid429 = null;
    for (let i = 0; i < 40 && !paid429; i++) {
      const r = await fetch(s.base + '/api/paid/weather');
      if (r.status === 402) paid402++; else if (r.status === 429) paid429 = r; else assert.fail('paid status ' + r.status);
    }
    assert.ok(paid429 && paid402 >= DEFAULT_LIMITS.paid.capacity && paid429.headers.get('retry-after'));
    let writeOk = 0; let write429 = null;
    for (let i = 0; i < 60 && !write429; i++) {
      const r = await post(s.base, '/api/policy', {});
      if (r.status === 200) writeOk++; else if (r.status === 429) write429 = r; else assert.fail('write status ' + r.status);
    }
    assert.ok(write429 && writeOk >= DEFAULT_LIMITS.write.capacity);
    let readOk = 0; let read429 = null;
    for (let i = 0; i < 200 && !read429; i++) {
      const r = await fetch(s.base + '/api/state');
      if (r.status === 200) readOk++; else if (r.status === 429) read429 = r; else assert.fail('read status ' + r.status);
    }
    assert.ok(read429 && readOk >= DEFAULT_LIMITS.read.capacity);
  } finally { await stopServer(s.child); }
}


// ---- History chart data, median precision, confidence, export ----
{
  const A = 'G' + 'A'.repeat(55); const B = 'G' + 'B'.repeat(55);
  const row = (id, at, amt, score = 8, label = 'CANDIDATE_AGENT_PAYMENT') => ({
    id: String(id), pagingToken: String(id), tx: 'a'.repeat(64), type: 'invoke_host_function',
    at, source: A, payer: A, payee: B, score, label, evidenceTier: label === 'CANDIDATE_AGENT_PAYMENT' ? 'CANDIDATE' : label === 'POSSIBLE_AGENT_PAYMENT' ? 'POSSIBLE' : 'OTHER', confidencePct: score * 10, amountUsdc: amt, reasons: [] });
  const rows = [
    row(1, '2026-12-26T00:01:00Z', 0.0004),
    row(2, '2026-12-26T00:03:00Z', 0.0006),
    row(3, '2026-12-26T01:02:00Z', 0.02, 6, 'POSSIBLE_AGENT_PAYMENT'),
    row(4, '2026-12-26T03:00:00Z', null, 0, 'OTHER'),
  ];
  const hist = buildHistory(rows, { bucketMinutes: 60 });
  assert.equal(hist.bucketMinutes, 60);
  assert.equal(hist.buckets.length, 4); // empty 02:00 bucket emitted as zero
  assert.equal(hist.buckets[0].likely, 2);
  assert.equal(hist.buckets[0].medianUsdc, 0.0005); // micro median, never $0.00
  assert.equal(hist.buckets[0].avgConfidencePct, 80);
  assert.equal(hist.buckets[2].likely + hist.buckets[2].possible, 0);
  assert.equal(buildHistory([]).buckets.length, 0);
  const cat = buildCatalog(rows);
  assert.equal(cat[0].medianUsdc, 0.0005);
  assert.equal(cat[0].avgConfidencePct, 80); // candidate rows only; possible never enters catalog
  assert.equal(queryCatalog(cat, { q: 'bbb', sort: 'median' }).length, 1);
  assert.equal(queryCatalog(cat, { q: 'ZZZ' }).length, 0);
  assert.equal(queryCatalog(cat, { minLikely: 99 }).length, 0);
  const csv = toCsv([{ a: '=HYPERLINK("x")', b: 'y,z' }], ['a', 'b']);
  assert.ok(csv.includes("'=HYPERLINK")); // formula injection guarded
  assert.ok(csv.includes('"y,z"'));
  const c = classifyOp({ type: 'invoke_host_function', asset_balance_changes: [
    { asset_code: 'USDC', asset_issuer: USDC_ISSUER, amount: '0.0004' }] });
  assert.equal(c.confidencePct, c.score * 10);
  const agg2 = aggregate([
    { type: 'invoke_host_function', source_account: A, asset_balance_changes: [
      { asset_code: 'USDC', asset_issuer: USDC_ISSUER, amount: '0.0004', from: A },
      { asset_code: 'USDC', asset_issuer: USDC_ISSUER, amount: '0.0004', to: B }] },
    { type: 'invoke_host_function', source_account: A, asset_balance_changes: [
      { asset_code: 'USDC', asset_issuer: USDC_ISSUER, amount: '0.0006', from: A },
      { asset_code: 'USDC', asset_issuer: USDC_ISSUER, amount: '0.0006', to: B }] },
  ]);
  assert.equal(agg2.medianLikelyUsdc, 0.0005); // even-count median, 6dp
}


// ---- Control plane: agents, velocity, kill switch, backtest, risk, route ----
{
  const a = structuredClone(DEFAULT_AGENTS[0]);
  assert.equal(validateAgent(a).agent.id, 'research-agent');
  assert.ok(validateAgent({ ...a, id: 'Bad Id!' }).error);
  assert.ok(validateAgent({ ...a, wallet: 'SSECRETKEY' }).error); // secrets refused
  assert.ok(validateAgent({ ...a, hourlyCapUsdc: 99 }).error); // velocity cannot exceed daily
  assert.ok(validateAgent({ ...a, approvalAboveUsdc: 99 }).error);
  assert.equal(evaluateAgent(a, {}, { host:'api.weather.example', category:'data', amountUsdc:0.05, evidenceScore:92 }).decision, 'ALLOW');
  assert.equal(evaluateAgent({ ...a, status:'killed' }, {}, { host:'api.weather.example', amountUsdc:0.05 }).decision, 'DENY');
  assert.match(evaluateAgent({ ...a, status:'killed' }, {}, { host:'api.weather.example', amountUsdc:0.05 }).reasons[0], /kill switch/);
  assert.equal(evaluateAgent({ ...a, status:'paused' }, {}, { host:'api.weather.example', amountUsdc:0.05 }).decision, 'DENY');
  assert.equal(evaluateAgent(a, { spentHour:1.49 }, { host:'api.weather.example', amountUsdc:0.05 }).decision, 'DENY'); // hourly velocity
  assert.equal(evaluateAgent(a, { callsHour:60 }, { host:'api.weather.example', amountUsdc:0.05 }).decision, 'DENY');
  assert.equal(evaluateAgent({ ...a, minEvidenceScore:60 }, {}, { host:'api.weather.example', amountUsdc:0.05, evidenceScore:20 }).decision, 'DENY');
  assert.equal(evaluateAgent({ ...a, denylist:['api.weather.example'] }, {}, { host:'api.weather.example', amountUsdc:0.05 }).decision, 'DENY');
  const now = new Date('2026-12-26T12:00:00Z');
  const u = usageFromLedger([
    { at:'2026-12-26T11:30:00Z', amountUsdc:0.10, decision:'ALLOW' },
    { at:'2026-12-26T01:00:00Z', amountUsdc:0.20, decision:'APPROVED' },
    { at:'2026-12-20T01:00:00Z', amountUsdc:9, decision:'ALLOW' },
    { at:'2026-12-26T11:45:00Z', amountUsdc:5, decision:'DENY' },
  ], a.id, now);
  assert.equal(u.spentHour, 0.10); assert.equal(u.spentToday, 0.30); assert.equal(u.callsToday, 2);
  const bt = backtest(a, [
    { at:'2026-12-26T00:01:00Z', amountUsdc:0.05, evidenceScore:92 },
    { at:'2026-12-26T00:02:00Z', amountUsdc:0.35, evidenceScore:92 },
    { at:'2026-12-26T00:03:00Z', amountUsdc:20, evidenceScore:92 },
  ]);
  assert.equal(bt.allow, 1); assert.equal(bt.needsApproval, 1); assert.equal(bt.deny, 1);
  assert.equal(bt.blockedVolumeUsdc, 20);
  const risk = walletRisk([
    { direction:'out', amount:100, counterparty:'GDEST', at:new Date().toISOString() },
    { direction:'out', amount:1, counterparty:'GDEST', at:new Date().toISOString() },
    { direction:'out', amount:1, counterparty:'GDEST', at:new Date().toISOString() },
  ], []);
  assert.ok(risk.score >= 40 && risk.factors.length >= 2);
  assert.equal(walletRisk([], [{ asset_code:'USDC', balance:'5' }]).level, 'low');
  const route = planRoute({ from:'stellar', to:'base', amountUsdc:10, destination:'0x' + '1'.repeat(40) });
  assert.equal(route.destinationValid, true); assert.equal(route.steps.length, 5);
  assert.equal(planRoute({ from:'stellar', to:'base', amountUsdc:10, destination:'bad' }).destinationValid, false);
  assert.ok(planRoute({ from:'stellar', to:'stellar', amountUsdc:10 }).error);
  assert.match(alertPayload({ decision:'DENY', api:'X', amountUsdc:1, reasons:['cap'], receipt:'abc' }).body.text, /Orbit Lens DENY/);
  assert.equal(alertPayload({ decision:'ALLOW' }, 'webhook').body.source, 'orbit-lens');
  assert.match(sdkSnippet(a), /fail closed/);
  // Mobile overflow regression guard: the exact CSS rules that fixed the
  // user screenshot (proof memo 417px, chart min-width, badge min-width).
  const css = fs.readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  assert.match(css, /\.proofGrid\{grid-template-columns:repeat\(4,minmax\(0,1fr\)\)\}/);
  assert.match(css, /\.proofCell b\{overflow-wrap:anywhere/);
  assert.match(css, /\.chartWrap svg\{min-width:0/);
  assert.match(css, /\.scoreBadge\{min-width:0\}/);
  assert.match(css, /minmax\(min\(250px,100%\),1fr\)/);
}

// ---- Classifier eval harness + prune chain + settlement verify ----
{
  const ev = evaluateClassifier();
  assert.equal(ev.cases, GOLDEN_CASES.length);
  assert.ok(ev.f1 >= 0.95, 'classifier F1 gate: ' + ev.f1);
  assert.equal(ev.failures.length, 0, JSON.stringify(ev.failures));
  // Self-transfer invoke must be counter-evidence (eval-caught bug).
  const selfTx = classifyOp({ type:'invoke_host_function', source_account:'G'+'A'.repeat(55),
    asset_balance_changes:[{ asset_code:'USDC', asset_issuer:USDC_ISSUER, amount:'0.05',
      from:'G'+'A'.repeat(55), to:'G'+'A'.repeat(55), type:'transfer' }] });
  assert.equal(selfTx.label, 'OTHER'); assert.equal(selfTx.evidenceTier, 'COUNTEREVIDENCE');
  // Prune chain: deterministic, order-independent input, tamper-evident.
  const mkRow = (i) => ({ id:String(i), pagingToken:String(i), tx:'a'.repeat(64),
    at:'2026-12-26T00:00:00Z', label:'OTHER', evidenceTier:'OTHER', amountUsdc:null, payer:null, payee:null });
  const rows = Array.from({ length: INDEX_ROW_CAP + 5 }, (_, i) => mkRow(i + 1));
  const proof = pruneWithProof(rows, PRUNE_GENESIS);
  assert.equal(proof.kept.length, INDEX_ROW_CAP); assert.equal(proof.pruned.length, 5);
  assert.match(proof.chain, /^[0-9a-f]{64}$/);
  assert.equal(foldPruneChain(PRUNE_GENESIS, [...proof.pruned].reverse()), proof.chain);
  const tampered = proof.pruned.map((r, i) => i === 0 ? { ...r, amountUsdc: 999 } : r);
  assert.notEqual(foldPruneChain(PRUNE_GENESIS, tampered), proof.chain);
  // Settlement verification with mock Horizon: exact leg passes,
  // wrong payee/amount fails, spoofed issuer never counts.
  const PAYEE = 'G' + 'B'.repeat(55);
  const mockFetch = async (url) => ({ ok: true, json: async () => url.includes('/operations')
    ? { _embedded: { records: [{ type:'invoke_host_function', asset_balance_changes:[
        { asset_code:'USDC', asset_issuer:USDC_ISSUER, amount:'0.0500000', from:'G'+'A'.repeat(55), to:PAYEE, type:'transfer' },
        { asset_code:'USDC', asset_issuer:'G'+'D'.repeat(55), amount:'9.0000000', from:'G'+'A'.repeat(55), to:PAYEE, type:'transfer' }] }] } }
    : { hash:'b'.repeat(64), successful:true, ledger:123, created_at:'2026-12-26T00:00:00Z', source_account:'G'+'A'.repeat(55), operation_count:1 } });
  const okV = await verifySettlementTx('b'.repeat(64), { fetchFn: mockFetch, expected:{ payTo:PAYEE, amountUsdc:0.05 } });
  assert.equal(okV.ok, true); assert.equal(okV.legs.length, 1);
  const badV = await verifySettlementTx('b'.repeat(64), { fetchFn: mockFetch, expected:{ payTo:'G'+'C'.repeat(55), amountUsdc:9 } });
  assert.equal(badV.ok, false);
  assert.equal((await verifySettlementTx('nope', { fetchFn: mockFetch })).ok, false);
  assert.equal(stableLegs([{ type:'payment', asset_code:'USDC', asset_issuer:USDC_ISSUER, amount:'1', source_account:'G'+'A'.repeat(55), to:PAYEE }]).length, 1);
  // Static persistence: IndexedDB + import/export present in shipped UI.
  const appJs = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(appJs, /indexedDB\.open\('orbit-lens'/);
  assert.match(appJs, /sanitizeLocalIndex/);
  assert.match(appJs, /impIndexFile/);
  // On-chain enforcement model: agent alone can never settle.
  const { canSettle, guardDecision } = await import('../src/enforcement.js');
  assert.equal(canSettle({ agentSigned: true, guardSigned: false }), false);
  assert.equal(canSettle({ agentSigned: false, guardSigned: true }), false);
  assert.equal(canSettle({ agentSigned: true, guardSigned: true }), true);
  assert.equal(guardDecision('ALLOW'), true);
  assert.equal(guardDecision('APPROVED'), true);
  assert.equal(guardDecision('DENY'), false);
  assert.equal(guardDecision('NEEDS_APPROVAL'), false);
  const enf = JSON.parse(fs.readFileSync(new URL('../public/enforcement-proof.json', import.meta.url), 'utf8'));
  assert.match(enf.denyCase.agentOnlyResult, /op_bad_auth/);
  assert.match(enf.allowCase.txHash, /^[0-9a-f]{64}$/);
}


// ---- Audit regression 26 Dec: 10 static-audit bugs stay fixed ----
{
  const a = structuredClone(DEFAULT_AGENTS[0]);
  // 1 evidence floor fail-closed on missing/NaN
  assert.equal(evaluateAgent({ ...a, minEvidenceScore: 60 }, {}, { host: 'api.weather.example', amountUsdc: 0.05 }).decision, 'DENY');
  assert.equal(evaluateAgent({ ...a, minEvidenceScore: 60 }, {}, { host: 'api.weather.example', amountUsdc: 0.05, evidenceScore: NaN }).decision, 'DENY');
  // 2 cap 0 = deny-all everywhere + ordering unconditional
  assert.equal(evaluateAgent({ ...a, dailyCapUsdc: 0 }, {}, { host: 'api.weather.example', amountUsdc: 0.05 }).decision, 'DENY');
  assert.equal(evaluateAgent({ ...a, hourlyCapUsdc: 0 }, {}, { host: 'api.weather.example', amountUsdc: 0.05 }).decision, 'DENY');
  assert.ok(validateAgent({ ...a, dailyCapUsdc: 0 }).error);
  assert.ok(validatePolicyPatch(DEFAULT_POLICY, { dailyCapUsdc: 0 }).error);
  assert.equal(evaluate({ ...DEFAULT_POLICY, dailyCapUsdc: 0 }, 0, { host: 'api.weather.example', category: 'data', amountUsdc: 0.05 }).decision, 'DENY');
  // 4 unknown/secret-like fields stripped
  const v = validateAgent({ ...a, secretKey: 'SXXXX', evil: 1 });
  assert.ok(!('secretKey' in v.agent) && !('evil' in v.agent));
  // 5 backtest of paused agent replays caps, not pause
  const bt = backtest({ ...a, status: 'paused' }, [{ at: '2026-12-26T00:00:00Z', amountUsdc: 0.05 }]);
  assert.equal(bt.allow, 1);
  // 6 receipt hash binds nested objects
  assert.notEqual(receiptHash({ a: { x: 1 } }), receiptHash({ a: { x: 2 } }));
  assert.equal(receiptHash({ a: { x: 1, y: 2 } }), receiptHash({ a: { y: 2, x: 1 } }));
  // 7 replay fingerprint canonical over decoded payload
  assert.equal(paymentFingerprint({ a: 1, b: { c: 2, d: 3 } }), paymentFingerprint({ b: { d: 3, c: 2 }, a: 1 }));
  // 10 loopback octet validation
  assert.ok(!isLoopbackHost('127.999.999.999') && !isLoopbackHost('127.01.0.1') && isLoopbackHost('127.0.0.1'));
  // 3 state ledger sanitisation: NaN amount / bad decision / extra fields dropped
  const f2 = path.join(tmpDir, 'evil-state.json');
  fs.writeFileSync(f2, JSON.stringify({ ledger: [
    { at: new Date().toISOString(), decision: 'ALLOW', amountUsdc: 'NaNish', secret: 'x' },
    { at: new Date().toISOString(), decision: 'ALLOW', amountUsdc: 0.1, secret: 'x' },
    { at: 'junk', decision: 'ALLOW', amountUsdc: 0.1 },
    { at: new Date().toISOString(), decision: 'HACK', amountUsdc: 0.1 }],
    approvals: [{ id: 'bad', expiresAt: Date.now() + 60000 }] }));
  const dEvil = createStateStore(f2).load();
  assert.equal(dEvil.ledger.length, 1);
  assert.ok(!('secret' in dEvil.ledger[0]));
  assert.equal(dEvil.approvals.length, 0);
  // 8/9 server source guards (symlink realpath + account 502 mapping)
  const srv = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(srv, /realpathSync\(fp\)/);
  assert.match(srv, /account read failed/);
}

{
  // Deep analytics + policy simulation (pure, derived, fail-closed)
  const { analyzeIndex, simulatePolicy } = await import('../src/analytics.js');
  const rows = [
    { label: 'CANDIDATE_AGENT_PAYMENT', evidenceTier: 'VERIFIED_PROTOCOL_SHAPE', evidenceScore: 90, amountUsdc: 0.05, payer: 'GA', payee: 'GP1', at: '2026-12-26T10:00:00Z' },
    { label: 'CANDIDATE_AGENT_PAYMENT', evidenceTier: 'CANDIDATE', evidenceScore: 60, amountUsdc: 0.05, payer: 'GA', payee: 'GP1', at: '2026-12-26T10:00:30Z' },
    { label: 'POSSIBLE_AGENT_PAYMENT', evidenceTier: 'POSSIBLE', evidenceScore: null, amountUsdc: 1, payer: 'GB', payee: 'GP2', at: '2026-12-26T11:00:00Z' },
    { label: 'OTHER', evidenceTier: 'OTHER', amountUsdc: 99, payer: 'GC', payee: 'GP3', at: '2026-12-26T12:00:00Z' },
    null, 'junk',
  ];
  const an = analyzeIndex(rows, [{ payee: 'GP1' }]);
  assert.equal(an.generatedFrom.scored, 3);
  assert.equal(an.concentration.uniquePayees, 2);
  assert.ok(an.concentration.hhi > 0.8 && an.concentration.top1SharePct > 90);
  assert.equal(an.graph.repeatEdges, 1);
  assert.equal(an.amountDistributionUsdc.median, 0.05);
  assert.equal(an.evidenceFunnel.graded, 2);
  assert.equal(analyzeIndex(null, null).volumeUsdc, 0);
  const sim = simulatePolicy([{ medianUsdc: 0.05 }, { medianUsdc: 0.3 }, { medianUsdc: 2 }, { medianUsdc: null }],
    { perCallCapUsdc: 0.5, approvalAboveUsdc: 0.25 });
  assert.deepEqual([sim.allow, sim.needsApproval, sim.deny], [1, 1, 1]);
  assert.equal(simulatePolicy([{ medianUsdc: 0.01 }], { perCallCapUsdc: 0, approvalAboveUsdc: 0 }).deny, 1);
  assert.ok(simulatePolicy([], { perCallCapUsdc: 0.1, approvalAboveUsdc: 0.2 }).error);
  // Soroban contract source guards: deny paths + replay + kill present
  const rs = fs.readFileSync(new URL('../contracts/orbit-guard-policy/src/lib.rs', import.meta.url), 'utf8');
  for (const needle of ['PayeeNotAllowlisted', 'DuplicateNonce', 'DailyCapExceeded', 'kill_agent', 'checked_add']) {
    assert.ok(rs.includes(needle), needle);
  }
}


// ---- Audit regression 26 Dec #2: CSRF/XSS/fail-open batch ----
{
  const a = structuredClone(DEFAULT_AGENTS[0]);
  // Policy/control fail closed on malformed figures, never coerce
  assert.equal(evaluate({ ...DEFAULT_POLICY, dailyCapUsdc: NaN }, 0,
    { host: 'api.weather.example', amountUsdc: 0.05 }).decision, 'DENY');
  assert.equal(evaluate(DEFAULT_POLICY, NaN,
    { host: 'api.weather.example', amountUsdc: 0.05 }).decision, 'DENY');
  assert.ok(validatePolicyPatch(DEFAULT_POLICY, { dailyCapUsdc: null }).error);
  assert.ok(validatePolicyPatch(DEFAULT_POLICY, { dailyCapUsdc: true }).error);
  assert.ok(validateAgent({ ...a, status: 'pausedd' }).error); // typo never re-activates
  assert.ok(validateAgent({ ...a, dailyCapUsdc: null }).error);
  assert.equal(evaluateAgent({ ...a, allowlist: [] }, {},
    { host: 'api.weather.example', amountUsdc: 0.05 }).decision, 'DENY'); // empty = deny-all
  assert.equal(evaluateAgent(a, { spentToday: NaN },
    { host: 'api.weather.example', amountUsdc: 0.05 }).decision, 'DENY');
  assert.ok(planRoute({ from: '__proto__', to: 'base', amountUsdc: 1 }).error);
  assert.ok(planRoute({ from: 'constructor', to: 'base', amountUsdc: 1 }).error);
  assert.equal(walletRisk([], [{ asset_code: 'USDC', asset_issuer: 'G' + 'D'.repeat(55), balance: '5' }]).hasUsdc, false);
  // Classifier: network-specific issuer + malformed ops/amounts
  const A = 'G' + 'A'.repeat(55); const B = 'G' + 'B'.repeat(55);
  const testnetLeg = { type: 'invoke_host_function', source_account: A, asset_balance_changes: [
    { asset_code: 'USDC', asset_issuer: USDC_ISSUER, amount: '0.05', from: A, to: B, type: 'transfer' }] };
  assert.equal(classifyOp(testnetLeg, 'mainnet').label, 'OTHER'); // testnet issuer unverified on mainnet
  assert.equal(classifyOp(testnetLeg, 'testnet').label, 'CANDIDATE_AGENT_PAYMENT');
  assert.equal(classifyOp(null).label, 'OTHER');
  assert.equal(classifyOp({ type: 'payment', asset_code: 123, amount: '-5' }).label, 'OTHER');
  assert.equal(classifyOp({ type: 'invoke_host_function', asset_balance_changes: [null,
    { asset_code: 'USDC', asset_issuer: USDC_ISSUER, amount: '0.05evil', from: A, to: B }] }).label, 'OTHER');
  assert.equal(aggregate(null).total, 0);
  assert.equal(aggregate([{ type: '__proto__' }]).byType['__proto__'], 1);
  // Evidence: missing successful / missing balance legs fail closed
  const fx2 = JSON.parse(fs.readFileSync(new URL('./fixtures-evidence.json', import.meta.url), 'utf8'));
  const noSuccess = { ...fx2.verified.tx }; delete noSuccess.successful;
  assert.notEqual(classifyEvidence(noSuccess, { network: 'testnet', op: fx2.verified.op }).tier,
    'VERIFIED_PROTOCOL_SHAPE');
  assert.notEqual(classifyEvidence(fx2.verified.tx, { network: 'testnet', op: {} }).tier,
    'VERIFIED_PROTOCOL_SHAPE');
  // Facilitator: deep nesting rejected, settle without tx hash rejected
  let deepPayload = { n: 1 };
  for (let i = 0; i < 60; i++) deepPayload = { n: deepPayload };
  const deepHeader = Buffer.from(JSON.stringify({ x402Version: 2, accepted: {}, payload: deepPayload })).toString('base64');
  assert.equal(decodePaymentSignature(deepHeader), null);
  const reqs = { scheme: 'exact', network: 'stellar:testnet', amount: '500000',
    asset: TESTNET.usdcContract, payTo: B };
  const hdr = Buffer.from(JSON.stringify({ x402Version: 2, accepted: reqs, payload: { n: 9 } })).toString('base64');
  const noHash = await verifyAndSettle(hdr, reqs, { queue: createSerialQueue(),
    hasReplay: () => false, markReplay: () => {},
    getScheme: async () => ({ facilitator: 'GF', scheme: {
      verify: async () => ({ isValid: true, payer: A }),
      settle: async () => ({ success: true, transaction: 'not-a-hash' }) } }) });
  assert.equal(noHash.ok, false);
  const verifyThrows = await verifyAndSettle(hdr, reqs, { queue: createSerialQueue(),
    hasReplay: () => false, markReplay: () => {},
    getScheme: async () => ({ facilitator: 'GF', scheme: {
      verify: async () => { throw new Error('rpc down'); },
      settle: async () => ({ success: true, transaction: 'a'.repeat(64) }) } }) });
  assert.equal(verifyThrows.ok, false);
  // Verify: network-specific legs + payment/balance dedupe
  assert.equal(stableLegs([{ type: 'payment', asset_code: 'USDC', asset_issuer: USDC_ISSUER,
    amount: '1', source_account: A, to: B,
    asset_balance_changes: [{ asset_code: 'USDC', asset_issuer: USDC_ISSUER, amount: '1', from: A, to: B }] }],
    'testnet').length, 1);
  assert.equal(stableLegs([{ type: 'payment', asset_code: 'USDC', asset_issuer: USDC_ISSUER,
    amount: '1', source_account: A, to: B }], 'mainnet').length, 0);
  // Indexer load whitelist + CSV header guard + catalog no-mutate
  const idxFile = path.join(tmpDir, 'evil-index.json');
  fs.writeFileSync(idxFile, JSON.stringify({ rows: [{
    id: '123', pagingToken: '123', tx: 'a'.repeat(64), type: 'invoke_host_function',
    at: '2026-12-26T00:00:00Z', source: A, payer: A, payee: B, score: 8,
    label: 'CANDIDATE_AGENT_PAYMENT', evidenceTier: 'CANDIDATE', amountUsdc: 0.05,
    reasons: [], secret: 'leak-me', function: 'x'.repeat(500) }] }));
  const evilIdx = createIndexer({ file: idxFile }); evilIdx.load();
  assert.equal(evilIdx.data.rows.length, 1);
  assert.ok(!('secret' in evilIdx.data.rows[0]));
  assert.ok(evilIdx.data.rows[0].function.length <= 64);
  assert.ok(toCsv([{ '=cmd': 'x' }], ['=cmd']).startsWith("'=cmd"));
  assert.ok(toCsv([{ a: '  =2+2' }], ['a']).includes("'  =2+2"));
  const catIn = [{ payee: B, likely: 1, volumeUsdc: 1 }, { payee: A, likely: 2, volumeUsdc: 2 }];
  queryCatalog(catIn, { sort: 'volume' });
  assert.equal(catIn[0].payee, B); // input not mutated
  // State spent aggregate survives ledger eviction + explorer sanitised
  const { recordSpend, spentFloorUsdc } = await import('../src/state.js');
  const stFile = path.join(tmpDir, 'spent-state.json');
  const stStore = createStateStore(stFile); const stData = stStore.load();
  recordSpend(stData, 0.4); stStore.save();
  const stReload = createStateStore(stFile).load();
  assert.equal(spentFloorUsdc(stReload), 0.4);
  fs.writeFileSync(stFile, JSON.stringify({ ledger: [{
    at: new Date().toISOString(), decision: 'ALLOW', amountUsdc: 0.1,
    explorer: 'javascript:alert(1)', txHash: 'junk' }] }));
  const stEvil = createStateStore(stFile).load();
  assert.ok(!('explorer' in stEvil.ledger[0]) && !('txHash' in stEvil.ledger[0]));
  assert.equal(spentFloorUsdc(stEvil), 0.1); // floor rebuilt from ledger
  // Analytics simulate missing params is an error, not deny-all
  const { simulatePolicy: sim2 } = await import('../src/analytics.js');
  assert.ok(sim2([{ medianUsdc: 0.05 }], { perCallCapUsdc: null, approvalAboveUsdc: null }).error);
  // Rate limiter memory hard cap under IP spray
  const rl2 = createRateLimiter();
  for (let i = 0; i < 9000; i++) rl2.check('10.0.' + (i >> 8) + '.' + (i & 255), 'read');
  assert.ok(rl2.size() <= 8192, 'buckets bounded: ' + rl2.size());
  // Static UI: no inline handlers (CSP), safeHref + delegation present
  const appJs2 = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.ok(!appJs2.includes('onclick='), 'no inline onclick');
  assert.match(appJs2, /data-action/);
  assert.match(appJs2, /safeHref/);
  const html2 = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html2, /Content-Security-Policy/);
  // Docs copy in sync with public
  for (const f of ['app.js', 'index.html', 'style.css', 'orbit-evidence.js']) {
    assert.equal(fs.readFileSync(new URL('../docs/' + f, import.meta.url), 'utf8'),
      fs.readFileSync(new URL('../public/' + f, import.meta.url), 'utf8'), 'docs/' + f + ' in sync');
  }
  // Contract source: approval records nothing until admin-approved
  const rs2 = fs.readFileSync(new URL('../contracts/orbit-guard-policy/src/lib.rs', import.meta.url), 'utf8');
  for (const needle of ['NeedsApproval', 'authorize_approved', 'extend_ttl', 'SelfPayment']) {
    assert.ok(rs2.includes(needle), needle);
  }
}

{ // Server integration: CSRF / Host / method / strict approve / reserve
  const s = await startServer({ ORBIT_STATE_FILE: 'none' });
  try {
    const stateRes = await fetch(s.base + '/api/state');
    assert.match(stateRes.headers.get('content-security-policy') || '', /script-src 'self'/);
    assert.equal(stateRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(stateRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(stateRes.headers.get('referrer-policy'), 'no-referrer');
    assert.match(stateRes.headers.get('permissions-policy') || '', /camera=\(\)/);
    assert.equal(stateRes.headers.get('cross-origin-opener-policy'), 'same-origin');
    assert.equal(stateRes.headers.get('cache-control'), 'no-store');
    const headRes = await fetch(s.base + '/index.html', { method: 'HEAD' });
    assert.equal(headRes.headers.get('x-frame-options'), 'DENY');
    assert.match(headRes.headers.get('permissions-policy') || '', /payment=\(\)/);
    // Cross-origin POST (CSRF from a visited page) forbidden
    const csrf = await post(s.base, '/api/policy', { dailyCapUsdc: 1 },
      { origin: 'https://evil.example' });
    assert.equal(csrf.status, 403);
    // Simple-request content type cannot drive state changes
    const simple = await fetch(s.base + '/api/policy', { method: 'POST',
      headers: { 'content-type': 'text/plain' }, body: '{"dailyCapUsdc":1}' });
    assert.equal(simple.status, 415);
    // Method routing
    assert.equal((await fetch(s.base + '/api/policy')).status, 405);
    assert.equal((await post(s.base, '/api/scan', {})).status, 405);
    assert.equal((await fetch(s.base + '/api/state', { method: 'DELETE' })).status, 405);
    // Stringly-typed reject must not approve
    const runRes = await (await post(s.base, '/api/agent/run', { id: 'translate' })).json();
    assert.equal(runRes.rec.decision, 'NEEDS_APPROVAL');
    const stNow = await (await fetch(s.base + '/api/state')).json();
    const approvalId = stNow.approvals[0].id;
    assert.ok(!('result' in stNow.approvals[0])); // result not leaked in state
    assert.equal((await post(s.base, '/api/approve', { id: approvalId, ok: 'false' })).status, 400);
    const rejected = await (await post(s.base, '/api/approve', { id: approvalId, ok: false })).json();
    assert.equal(rejected.rec.decision, 'DENIED');
    // Unknown agent never falls back to another agent's caps
    assert.equal((await post(s.base, '/api/control/evaluate',
      { agentId: 'nope', host: 'api.weather.example', amountUsdc: 0.05 })).status, 404);
    assert.equal((await fetch(s.base + '/api/backtest?agentId=nope')).status, 404);
    assert.equal((await fetch(s.base + '/api/wallet?address=' + 'G' + 'A'.repeat(55)
      + '&network=evil')).status, 400);
    // Reserve path: ALLOW consumes velocity budget across calls
    const reserve = await (await post(s.base, '/api/control/evaluate',
      { agentId: 'research-agent', host: 'api.weather.example', amountUsdc: 0.05,
        evidenceScore: 92, reserve: true })).json();
    assert.equal(reserve.decision, 'ALLOW'); assert.equal(reserve.reserved, true);
    assert.equal(reserve.usage.spentToday, 0.05);
    // Static: traversal + unknown extension 404, dashboard 200
    assert.equal((await fetch(s.base + '/../.keys/testnet.json')).status, 404);
    assert.equal((await fetch(s.base + '/%2e%2e%2f.keys%2ftestnet.json')).status, 404);
    assert.equal((await fetch(s.base + '/app.js')).status, 200);
    // DNS-rebinding Host guard (raw http: fetch forbids Host override)
    const http = await import('node:http');
    const hostStatus = await new Promise((resolve, reject) => {
      const req = http.get(s.base + '/api/state',
        { headers: { host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
    });
    assert.equal(hostStatus, 403);
  } finally { await stopServer(s.child); }
}

// ---- Audit regression pack (queue bound, fingerprint, velocity floor,
// worker guard, README proof links, network labels) ----
{
  // Queue: overflow rejected classified, waiter timeout never runs job
  const q = createSerialQueue({ maxPending: 2, waitTimeoutMs: 30 });
  let releaseFirst; const gate = new Promise((r) => { releaseFirst = r; });
  const first = q.enqueue(() => gate.then(() => 'first'));
  let waiterRan = false;
  const waiter = q.enqueue(async () => { waiterRan = true; return 'waiter'; });
  await assert.rejects(q.enqueue(async () => 'overflow'),
    (e) => e.code === 'queue_full');
  await assert.rejects(waiter, (e) => e.code === 'queue_timeout');
  releaseFirst();
  assert.equal(await first, 'first');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(waiterRan, false); // timed-out job must never sign/run
  assert.equal(await q.enqueue(async () => 'after'), 'after'); // not poisoned

  // Queue mutex: a waiter timing out must NOT let the next job start
  // while the first still runs (audit PoC maxActive=2 -> tx_bad_seq)
  const mq = createSerialQueue({ maxPending: 8, waitTimeoutMs: 120 });
  let active = 0; let maxActive = 0;
  const tracked = (ms, v) => async () => {
    active += 1; maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, ms));
    active -= 1; return v;
  };
  const mFirst = mq.enqueue(tracked(200, 'first'));
  const mWaiter = mq.enqueue(tracked(1, 'waiter')); // times out waiting
  await assert.rejects(mWaiter, (e) => e.code === 'queue_timeout');
  // Enqueued after the waiter timed out, while first still runs: with
  // the old chain this started immediately, in parallel with first.
  const mThird = mq.enqueue(tracked(1, 'third'));
  assert.equal(await mFirst, 'first');
  assert.equal(await mThird, 'third');
  assert.equal(maxActive, 1); // never two jobs at once

  // Facilitator: queue overflow is a classified ok:false, not a throw
  const fullQ = createSerialQueue({ maxPending: 1, waitTimeoutMs: 60000 });
  let releaseQ; const qGate = new Promise((r) => { releaseQ = r; });
  const occupying = fullQ.enqueue(() => qGate);
  const reqs = { scheme: 'exact', network: 'stellar:testnet', amount: '100000',
    asset: 'C' + 'A'.repeat(55), payTo: 'G' + 'B'.repeat(55), maxTimeoutSeconds: 120,
    extra: { areFeesSponsored: true } };
  const hdr = Buffer.from(JSON.stringify({ x402Version: 2, accepted: reqs,
    payload: { transaction: 'signed-xdr' } })).toString('base64');
  const overflow = await verifyAndSettle(hdr, reqs,
    { queue: fullQ, hasReplay: () => false, markReplay: () => {},
      getScheme: async () => null });
  assert.equal(overflow.ok, false); assert.equal(overflow.code, 'queue_full');
  releaseQ(); await occupying;

  // Fingerprint: mutable wrapper fields cannot mint a fresh fingerprint
  const base = { x402Version: 2, resource: { url: 'https://a.example/x' },
    accepted: { ...reqs }, payload: { transaction: 'signed-xdr' } };
  const mutated = { ...base, resource: { url: 'https://b.example/y' },
    accepted: { ...reqs, extra: { areFeesSponsored: true, note: 'hi' } },
    extensions: { anything: 1 } };
  assert.equal(paymentFingerprint(base), paymentFingerprint(mutated));
  assert.notEqual(paymentFingerprint(base),
    paymentFingerprint({ ...base, payload: { transaction: 'other-xdr' } }));
  assert.deepEqual(fingerprintMaterial(mutated), { transaction: 'signed+xdg==' }); // urlsafe-shaped tx canonicalised

  // Per-agent velocity floor survives ledger eviction + restart
  const { recordAgentSpend, agentUsageFloor } = await import('../src/state.js');
  const vFile = path.join(tmpDir, 'velocity-state.json');
  const vStore = createStateStore(vFile); const vData = vStore.load();
  recordAgentSpend(vData, 'research-agent', 0.4);
  recordAgentSpend(vData, 'research-agent', 0.1);
  vData.ledger = []; // every ALLOW row evicted by DENY flood
  vStore.save();
  const vReload = createStateStore(vFile).load();
  const floor = agentUsageFloor(vReload, 'research-agent');
  assert.equal(floor.spentToday, 0.5);
  assert.equal(floor.spentHour, 0.5);
  assert.equal(floor.callsToday, 2);
  const merged = mergeUsage(usageFromLedger([], 'research-agent'), floor);
  assert.equal(merged.spentWeek, 0.5);
  const agent = { ...DEFAULT_AGENTS[0], dailyCapUsdc: 0.55, hourlyCapUsdc: 0.55,
    weeklyCapUsdc: 5, perCallCapUsdc: 0.5, approvalAboveUsdc: 0.5 };
  assert.equal(evaluateAgent(agent, merged,
    { host: 'api.weather.example', amountUsdc: 0.1 }).decision, 'DENY');

  // Worker guard: atomic claim semantics (DO serialises these)
  const g = emptyGuardState(); const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  assert.equal(guardRate(g, '1.2.3.4', 2, now).limited, false);
  assert.equal(guardRate(g, '1.2.3.4', 2, now).limited, false);
  assert.equal(guardRate(g, '1.2.3.4', 2, now).limited, true);
  assert.deepEqual(guardReserve(g, 'a'.repeat(64), day, 1, now), { ok: true });
  assert.deepEqual(guardReserve(g, 'a'.repeat(64), day, 1, now),
    { ok: false, reason: 'replay' }); // concurrent duplicate blocked
  assert.deepEqual(guardReserve(g, 'b'.repeat(64), day, 1, now),
    { ok: false, reason: 'cap' }); // reservation counts against cap
  guardRelease(g, 'a'.repeat(64)); // verify failed: retry allowed, cap freed
  assert.deepEqual(guardReserve(g, 'a'.repeat(64), day, 1, now), { ok: true });
  assert.deepEqual(guardCommit(g, 'a'.repeat(64), day, 1, now), { ok: true });
  guardRelease(g, 'a'.repeat(64)); // burned: release is a no-op
  assert.deepEqual(guardReserve(g, 'a'.repeat(64), day, 5, now),
    { ok: false, reason: 'replay' });
  assert.deepEqual(guardCommit(g, 'a'.repeat(64), day, 5, now),
    { ok: false, reason: 'replay' });
  // Commit without a reservation re-checks the cap: unreserved commits
  // cannot walk past it (cap=1, three direct commits, one settle)
  const g2 = emptyGuardState();
  assert.deepEqual(guardCommit(g2, 'a'.repeat(64), day, 1, now), { ok: true });
  assert.deepEqual(guardCommit(g2, 'b'.repeat(64), day, 1, now),
    { ok: false, reason: 'cap' });
  assert.deepEqual(guardCommit(g2, 'c'.repeat(64), day, 1, now),
    { ok: false, reason: 'cap' });
  assert.equal(g2.settles[day], 1);
  // A live reservation also counts against an unreserved commit
  const g3 = emptyGuardState();
  assert.deepEqual(guardReserve(g3, 'd'.repeat(64), day, 1, now), { ok: true });
  assert.deepEqual(guardCommit(g3, 'e'.repeat(64), day, 1, now),
    { ok: false, reason: 'cap' });
  assert.deepEqual(guardCommit(g3, 'd'.repeat(64), day, 1, now), { ok: true });

  // Worker DO wrapper: concurrent duplicate claims serialise to one win;
  // KV quota failure is a classified 503, never a crash
  const { default: paidWorker, OrbitGuard } = await import('../worker/src/index.js');
  const doStore = new Map();
  const guardDO = new OrbitGuard({ storage: {
    get: async (k) => doStore.get(k),
    put: async (k, v) => doStore.set(k, structuredClone(v)) } });
  const reserveReq = () => guardDO.fetch(new Request('https://guard/guard', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: 'reserve', fp: 'f'.repeat(64), day }) })).then((r) => r.json());
  const claims = await Promise.all([reserveReq(), reserveReq(), reserveReq()]);
  assert.equal(claims.filter((c) => c.ok).length, 1);
  assert.equal(claims.filter((c) => c.reason === 'replay').length, 2);
  // DO binding is required: KV-only (or no guard) fails closed 503,
  // never a silent downgrade to racy KV checks on a money endpoint
  const kvOnly = await paidWorker.fetch(
    new Request('https://x.example/api/paid/orbit-snapshot'),
    { ORBIT_KV: { get: async () => null, put: async () => {} } });
  assert.equal(kvOnly.status, 503);
  const noGuard = await paidWorker.fetch(
    new Request('https://x.example/api/paid/orbit-snapshot'), {});
  assert.equal(noGuard.status, 503);
  // Machine discovery: free, no guard needed, terms + honest scope
  {
    const d = await paidWorker.fetch(new Request('https://x.example/.well-known/x402'), {});
    assert.equal(d.status, 200);
    const dj = await d.json();
    assert.equal(dj.resources[0].priceUsdc, 0.01);
    assert.equal(dj.resources[0].network, 'stellar:pubnet');
    assert.match(dj.honestScope, /does not itself move USDC/);
    assert.match(dj.honestScope, /External users claimed: none yet/);
    assert.equal(d.headers.get('x-content-type-options'), 'nosniff');
    const oa = await paidWorker.fetch(new Request('https://x.example/openapi.json'), {});
    assert.equal(oa.status, 200);
    const oj = await oa.json();
    assert.equal(oj.openapi, '3.1.0');
    assert.ok(oj.paths['/api/paid/orbit-snapshot'].get.responses['402']);
    assert.match(oj.info['x-honest-scope'], /does not itself move USDC/);
  }

  // README: judge path first, mainnet before testnet, 64-char ALLOW hash
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.ok(readme.indexOf('Judge path (60 seconds') < readme.indexOf('### Testnet'));
  assert.ok(readme.indexOf('### Mainnet') < readme.indexOf('### Testnet'));
  assert.ok(readme.includes('55be1c69e12a4c4f9897d913fb69d598482238197781bb7d1d2e2ee0609d8c7f'));
  assert.ok(!readme.includes('55be1c69e12a4c4f9897d913fb69d598482238197781bb7d1d2ee0609d8c7f'));
  assert.ok(readme.includes('c1b923143c76b0f9a09bb13c5aded43781b442130513cb070dbe633f412e7bc8'));
  assert.ok(readme.includes('scripts/verify-mainnet.mjs'));
  assert.match(readme, /does not itself move\s+USDC|does not itself settle USDC/);

  // UI network labels dynamic, never hardcoded mainnet for server receipts
  const appJs3 = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.ok(!appJs3.includes('Settled tx (mainnet)'));
  assert.match(appJs3, /txNetwork\(rec\)/);
  assert.match(appJs3, /api\/account\?network=mainnet/);
}

// Persist fail-closed: a mutation that cannot be persisted is a
// classified 503, never a silent success a restart would resurrect
{
  const blocker = path.join(tmpDir, 'blocker-file');
  fs.writeFileSync(blocker, 'not a directory');
  const s = await startServer({
    ORBIT_STATE_FILE: path.join(blocker, 'state.json') });
  try {
    const r = await post(s.base, '/api/policy', {});
    assert.equal(r.status, 503);
    assert.equal((await r.json()).code, 'persist_failed');
  } finally { await stopServer(s.child); }
}

// Positioning + traction honesty: one canonical sentence everywhere,
// no stale deployment/indexer claims, self-traffic never sold as users
{
  const norm = (s) => s.replace(/\s+/g, ' ');
  const pos = "evidence-and-policy layer for agent payments on Stellar";
  const dossier = fs.readFileSync(new URL('../JUDGE-DOSSIER.md', import.meta.url), 'utf8');
  const indexHtml = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const docsHtml = fs.readFileSync(new URL('../docs/index.html', import.meta.url), 'utf8');
  const readme2 = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  for (const doc of [readme2, dossier, indexHtml]) assert.ok(norm(doc).includes(pos));
  assert.equal(docsHtml, indexHtml); // Pages copy never drifts
  assert.ok(!readme2.includes('Not yet deployed'));
  assert.ok(!dossier.includes('169 payees'));
  assert.ok(readme2.includes('External users/customers claimed: none yet'));
  assert.ok(norm(dossier).includes('No external users or customers are claimed'));
  assert.ok(norm(indexHtml).includes('No external users are claimed yet'));
  assert.ok(readme2.indexOf('Traction, honestly') < readme2.indexOf('## Proof it runs on Stellar'));
  assert.ok(dossier.indexOf('Verify in 60 seconds') < dossier.indexOf('Verify deeper in 5 minutes'));
  assert.ok(readme2.includes('https://youtu.be/95CmLMSA_fw'));
}

// Classifier + indexer stats honesty: denominators, intervals and
// snapshot arithmetic must reconcile on every surface, forever.
{
  const ev = evaluateClassifier();
  assert.equal(ev.positives + ev.negatives, ev.cases);
  assert.equal(ev.tp + ev.fp + ev.fn + ev.tn, ev.cases);
  assert.deepEqual(
    [ev.cases, ev.positives, ev.negatives, ev.tp, ev.fp, ev.fn, ev.tn],
    [34, 9, 25, 9, 0, 0, 25]);
  assert.equal(ev.precision, 1); assert.equal(ev.recall, 1); assert.equal(ev.f1, 1);
  // Perfect on 9 positives is [0.701, 1] at 95%, never certainty.
  assert.equal(ev.wilson95.precision.low, 0.7009);
  assert.equal(ev.wilson95.recall.low, 0.7009);
  assert.equal(ev.wilson95.exactLabelAccuracy.low, 0.8985);
  assert.equal(ev.gate.pass, true); assert.equal(ev.gate.f1Min, 0.95);
  const confusionTotal = Object.values(ev.confusion)
    .reduce((a, row) => a + Object.values(row).reduce((x, y) => x + y, 0), 0);
  assert.equal(confusionTotal, ev.cases);
  assert.equal(ev.confusion.CANDIDATE_AGENT_PAYMENT.CANDIDATE_AGENT_PAYMENT, 9);
  // Indexer snapshot proof: internal arithmetic + docs mirror + the
  // graded/triage counter-evidence split that README/dossier cite.
  const proof = JSON.parse(fs.readFileSync(new URL('../public/indexer-proof.json', import.meta.url), 'utf8'));
  const proofDocs = JSON.parse(fs.readFileSync(new URL('../docs/indexer-proof.json', import.meta.url), 'utf8'));
  assert.deepEqual(proofDocs, proof);
  assert.equal(proof.counterevidenceGraded + proof.counterevidenceTriage, proof.counterevidence);
  assert.equal(proof.evidenceGraded,
    proof.verified + proof.strong + proof.candidate + proof.counterevidenceGraded);
  assert.equal(proof.verified + proof.strong + proof.candidate + proof.counterevidence
    + proof.possible + proof.otherRetained, proof.retained);
  assert.equal(proof.history.buckets.reduce((a, b) => a + b.ops, 0), proof.retained);
  assert.equal(proof.history.buckets.reduce((a, b) => a + b.counterevidence, 0),
    proof.counterevidenceGraded);
  assert.ok(proof.indexedTotal > proof.retained); // cumulative vs retained window
  assert.ok(proof.denominators && proof.denominators.tierCounts.includes('retained'));
  // No surface may resurrect the pre-grading 169-payee claim or sum
  // triage counter-evidence against the envelope-graded denominator.
  for (const rel of ['../README.md', '../JUDGE-DOSSIER.md', '../SUBMIT-PACK-20261226.md',
    '../docs/dorahacks-submission-draft.md']) {
    const doc = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.ok(!doc.includes('169 catalog payees') && !doc.includes('169 payees'), rel);
    assert.ok(!/211[^.]*256 counter/.test(doc.replace(/\s+/g, ' ')), rel);
    assert.ok(doc.includes('233,154'), rel);
  }
  // Live stats() carries the same split + denominators as the proof.
  const stIdx = createIndexer({ file: null, fetchFn: async () => { throw new Error('offline'); }, logger: { warn() {} } });
  const st = stIdx.snapshot().stats;
  assert.equal(st.counterevidenceGraded + st.counterevidenceTriage, st.counterevidence);
  assert.ok(st.denominators.indexedTotal.includes('cumulative'));
}

// ---- Upgrade: intent attestation + counterfactual (innovation),
// payment binding + key separation + audit chain (security),
// SDK/MCP/pricing surface (market). Local only, honest scope. ----
{
  const A = 'GAWKHZ5EFZB2FLVW5K3B4B2TCFMPTTBFKEIBVXQGU5B6SNYA453EPYK6', B = 'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL', C = 'GBGEGVP3YMCJJZLYG4AT6VZPJWC52TWULR637HMS7SQP3DZQ6IDU7446';
  const base = { agent: A, payee: B, amountUsdc: 0.05, host: 'api.weather.example',
    resource: '/api/paid/weather', nonce: 'nonce-0001', evidenceScore: 92 };
  const out = attestIntent(base, { now: 1_700_000_000_000, payeeSeen: true });
  assert.equal(out.decision.decision, 'ALLOW');
  assert.match(out.intentId, /^[0-9a-f]{64}$/);
  assert.equal(out.risk.band, 'low');
  assert.ok(out.counterfactual.rows.some((r) => r.name === 'strict'));
  assert.ok(out.counterfactual.rows.some((r) => r.name === 'permissive'));
  assert.match(out.honestScope, /does not move USDC/);
  // Binding: any field drift after attestation fails closed
  assert.equal(verifyIntentBinding(out.intent, out.intentId, { now: 1_700_000_100_000 }).ok, true);
  assert.equal(verifyIntentBinding({ ...out.intent, amountUsdc: 5 }, out.intentId, { now: 1_700_000_100_000 }).ok, false);
  assert.equal(verifyIntentBinding({ ...out.intent, payee: C }, out.intentId, { now: 1_700_000_100_000 }).ok, false);
  assert.equal(verifyIntentBinding({ ...out.intent, resource: '/other' }, out.intentId, { now: 1_700_000_100_000 }).ok, false);
  assert.equal(verifyIntentBinding(out.intent, out.intentId, { now: 1_700_000_000_000 + 301_000 }).ok, false); // expired
  // Validation: self-pay, excess precision, bad nonce/host all rejected
  assert.ok(normalizeIntent({ ...base, payee: A }).error);
  assert.ok(normalizeIntent({ ...base, amountUsdc: 0.12345678 }).error);
  assert.ok(normalizeIntent({ ...base, nonce: 'x' }).error);
  assert.ok(normalizeIntent({ ...base, host: 'not a host' }).error);
  assert.ok(normalizeIntent({ ...base, amountUsdc: true }).error);
  // Counterfactual flip is named, not left to binary search
  const denied = attestIntent({ ...base, amountUsdc: 2, nonce: 'nonce-0002' },
    { now: 1_700_000_000_000 });
  assert.equal(denied.decision.decision, 'DENY');
  assert.match(denied.counterfactual.smallestFlip, /perCallCapUsdc/);
  assert.equal(denied.counterfactual.rows.find((r) => r.name === 'permissive').decision, 'ALLOW');
  // Risk factors are named and weighted
  const risky = attestIntent({ ...base, nonce: 'nonce-0003', evidenceScore: 10 },
    { now: 1_700_000_000_000, velocityLastHour: 25 });
  assert.ok(risky.risk.score >= 50);
  assert.ok(risky.risk.factors.some((f) => f.name === 'evidence-weak'));
  // Nonce one-shot
  const reg = createNonceRegistry();
  assert.equal(reg.claim(A, 'nonce-n1-01', out.intent.expiresAt, 1_700_000_000_000), true);
  assert.equal(reg.claim(A, 'nonce-n1-01', out.intent.expiresAt, 1_700_000_000_000), false);
  assert.equal(reg.claim(B, 'nonce-n1-01', out.intent.expiresAt, 1_700_000_000_000), true);

  // Key separation: reuse across roles is detected, required = throws
  assert.equal(checkKeySeparation({ facilitator: A, contractAdmin: B, deployer: C }).ok, true);
  const shared = checkKeySeparation({ facilitator: A, contractAdmin: A });
  assert.equal(shared.ok, false);
  assert.deepEqual(shared.shared[0].roles.sort(), ['contractAdmin', 'facilitator']);
  assert.throws(() => assertKeySeparation({ facilitator: A, deployer: A }, { required: true }),
    /key separation/);
  assert.equal(checkKeySeparation({ facilitator: 'nope' }).ok, false);
  assert.match(checkKeySeparation({}).scope, /unknown, not proven separate/);

  // Audit chain: append, verify, edit/delete breaks at the link
  const chain = [];
  auditAppend(chain, { kind: 'intent', intentId: out.intentId, secret: 'never-stored' });
  auditAppend(chain, { kind: 'decision', decision: 'ALLOW' });
  assert.equal(auditVerify(chain).ok, true);
  assert.ok(!JSON.stringify(chain).includes('never-stored'));
  const edited = JSON.parse(JSON.stringify(chain)); edited[0].kind = 'forged';
  assert.equal(auditVerify(edited).ok, false);
  const deleted = [chain[1]];
  assert.equal(auditVerify(deleted).ok, false);

  // Pricing model: arithmetic reconciles, tiers labelled, no fake traction
  const eco = unitEconomics({ callsPerDay: 1000, expectedMonthlyLossUsdc: 100 });
  assert.equal(eco.daily.grossUsdc, 1000 * LIVE_PRICE_USDC);
  assert.ok(Math.abs(eco.daily.sellerNetUsdc
    - (eco.daily.grossUsdc - eco.daily.facilitatorUsdc - eco.daily.networkFeesUsdc)) < 1e-6);
  assert.equal(eco.monthly.guardBreaksEven, true); // 80 avoided > 49 cost
  assert.match(eco.honestScope, /external users claimed: none yet/);
  assert.ok(eco.tiers.some((t) => /not live/.test(t.status)));
  assert.ok(unitEconomics({ callsPerDay: -1 }).error);
  assert.ok(unitEconomics({ facilitatorFeePct: 101 }).error);

  // SDK client + MCP manifest: decision/read only, no signing surface
  const calls = [];
  const client = new OrbitLensClient({ guardUrl: 'https://guard.example', token: 't',
    fetchFn: async (url, init) => { calls.push([url, init]);
      return { status: 200, headers: new Headers(), text: async () => '{"ok":true}' }; } });
  await client.evaluateSpend({ host: 'api.weather.example', amountUsdc: 0.05 });
  assert.match(calls[0][0], /\/api\/control\/evaluate$/);
  assert.equal(calls[0][1].headers.authorization, 'Bearer t');
  const manifest = mcpManifest();
  assert.equal(manifest.tools.length, MCP_TOOLS.length);
  assert.ok(manifest.tools.every((t) => !/sign|spend_funds|pay_now/.test(t.name)));
  assert.match(manifest.description, /no signing, no custody/);
}

// ---- Layer 2: persistence, classifier hardening, docs drift guard ----
{
  const A = 'GAWKHZ5EFZB2FLVW5K3B4B2TCFMPTTBFKEIBVXQGU5B6SNYA453EPYK6', B = 'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL';
  // Deep secret strip: nested token/authorization never enter the chain
  const chain = [];
  auditAppend(chain, { kind: 'x', auth: { token: 'nested-secret', ok: 1 },
    list: [{ password: 'p', v: 2 }], authorization: 'Bearer nope' });
  const ser = JSON.stringify(chain);
  assert.ok(!ser.includes('nested-secret') && !ser.includes('Bearer nope'));
  assert.ok(ser.includes('"ok":1') && ser.includes('"v":2'));
  assert.equal(auditVerify(chain).ok, true);
  // Full chain fails closed, never evicts history
  const full = Array.from({ length: AUDIT_CAP }, (_, i) => ({ seq: i }));
  assert.throws(() => auditAppend(full, { kind: 'x' }), /audit chain full/);
  // Boolean evidence/ttl rejected, not coerced
  const base = { agent: A, payee: B, amountUsdc: 0.05, host: 'api.weather.example',
    resource: '/r', nonce: 'nonce-1001' };
  assert.ok(normalizeIntent({ ...base, evidenceScore: true }).error);
  assert.ok(normalizeIntent({ ...base, ttlSec: true }).error);
  // Nonce registry snapshot/restore: restart cannot resurrect a nonce
  const reg = createNonceRegistry();
  const exp = new Date(Date.now() + 300_000).toISOString();
  assert.equal(reg.claim(A, 'nonce-1001', exp), true);
  const restored = createNonceRegistry({ initial: reg.entries() });
  assert.equal(restored.claim(A, 'nonce-1001', exp), false);
  assert.equal(createNonceRegistry({ initial: [{ key: 'junk', exp: Date.now() + 9e9 }] }).size(), 0);
  // State persistence roundtrip: audit chain + nonces survive, tamper visible
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-layer2-'));
  const file = path.join(dir, 'state.json');
  const store = createStateStore(file); const data = store.load();
  auditAppend(data.auditChain, { kind: 'intent-attestation', intentId: 'a'.repeat(64) });
  data.intentNonces = reg.entries();
  store.save();
  const reloaded = createStateStore(file).load();
  assert.equal(auditVerify(reloaded.auditChain).ok, true);
  assert.equal(reloaded.intentNonces.length, 1);
  assert.equal(createNonceRegistry({ initial: reloaded.intentNonces })
    .claim(A, 'nonce-1001', exp), false);
  const tampered = JSON.parse(fs.readFileSync(file, 'utf8'));
  tampered.auditChain[0].kind = 'forged';
  fs.writeFileSync(file, JSON.stringify(tampered));
  const afterTamper = createStateStore(file).load();
  assert.equal(afterTamper.auditChain.length, 1); // kept, not silently reset
  assert.equal(auditVerify(afterTamper.auditChain).ok, false);
  fs.rmSync(dir, { recursive: true, force: true });
  // Classifier: unnamed parties cannot be a candidate; eval grew to 34
  assert.equal(GOLDEN_CASES.length, 34);
  const ev = evaluateClassifier();
  assert.equal(ev.f1, 1); assert.equal(ev.exactLabelAccuracy, 1);
  assert.ok(ev.wilson95.precision.low > 0.6);
  // Offline demo runs with no network/keys and proves its own claims
  const demo = runDemo(1_700_000_000_000);
  assert.equal(demo.decision.decision, 'ALLOW');
  assert.equal(demo.nonceClaimedOnce, true);
  assert.equal(demo.nonceReplayAccepted, false);
  assert.equal(demo.amountDriftAccepted, false);
  assert.equal(demo.audit.ok, true);
  assert.equal(demo.classifierEval.cases, 34);
  // Docs drift guard: every /api/ route named in docs/API.md exists in
  // server.mjs or worker source; SECURITY.md keeps limitations honest
  const apiDoc = fs.readFileSync(new URL('../docs/API.md', import.meta.url), 'utf8');
  const serverSrc = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  const workerSrc = fs.readFileSync(new URL('../worker/src/index.js', import.meta.url), 'utf8');
  const routes = [...new Set([...apiDoc.matchAll(/\/api\/[a-z][a-z/-]*/g)].map((m) => m[0].replace(/\/$/, '')))];
  assert.ok(routes.length >= 20);
  for (const r of routes) {
    // Exact route, or a documented child of a prefix route (/api/paid/*)
    const parent = r.slice(0, r.lastIndexOf('/') + 1);
    assert.ok(serverSrc.includes(r) || workerSrc.includes(r)
      || serverSrc.includes("startsWith('" + parent + "')"),
      'docs/API.md route not in code: ' + r);
  }
  const secDoc = fs.readFileSync(new URL('../SECURITY.md', import.meta.url), 'utf8');
  assert.match(secDoc, /payment-bound authorization is live/);
  assert.match(secDoc, /settlement is not yet\s+forced/);
  assert.match(secDoc, /No external users yet/);
  assert.ok(!/S[A-Z2-7]{55}/.test(apiDoc + secDoc), 'no secret-shaped strings in docs');
}

// ---- Audit highs regression: fingerprint re-encoding replay, crafted
// intent self-computed id, key-separation fail-open, audit override ----
{
  // 1. Same signed XDR re-encoded (whitespace/newlines, missing
  // padding, urlsafe alphabet) must collide on ONE fingerprint in
  // both the facilitator (Buffer) and the worker guard (atob/btoa).
  const txBytes = Buffer.from([0xfb, 0xff, 0xfe, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06]);
  const canonicalTx = txBytes.toString('base64'); // standard alphabet, padded
  const urlsafeTx = txBytes.toString('base64url'); // -_ alphabet, unpadded
  assert.ok(canonicalTx.includes('+') && canonicalTx.includes('/') && canonicalTx.endsWith('=='));
  assert.ok(urlsafeTx.includes('-') && urlsafeTx.includes('_') && !urlsafeTx.endsWith('='));
  const variants = [
    canonicalTx,
    urlsafeTx,
    canonicalTx.replace(/=+$/, ''), // missing padding
    urlsafeTx + '==', // urlsafe with padding restored
    canonicalTx.replace(/(.{4})/g, '$1\n'), // newlines
    '  ' + canonicalTx.slice(0, 6) + ' \t\r\n' + canonicalTx.slice(6) + '  ',
    urlsafeTx.slice(0, 5) + '\n' + urlsafeTx.slice(5),
  ];
  const fpOf = (tx) => paymentFingerprint({ payload: { transaction: tx } });
  for (const v of variants) {
    assert.equal(facilitatorCanonicalTx(v), canonicalTx, 'facilitator canonical: ' + JSON.stringify(v));
    assert.equal(workerCanonicalTx(v), canonicalTx, 'worker canonical: ' + JSON.stringify(v));
    assert.equal(fpOf(v), fpOf(canonicalTx), 'variant must collide: ' + JSON.stringify(v));
    assert.deepEqual(fingerprintMaterial({ payload: { transaction: v } }),
      { transaction: canonicalTx });
    // Worker hash input and facilitator fingerprint are the same bytes.
    assert.equal(
      createHash('sha256').update(canonicalJson(fingerprintMaterial({ payload: { transaction: v } }))).digest('hex'),
      fpOf(v));
  }
  // A different transaction still differs.
  const otherTx = Buffer.from([0xfb, 0xff, 0xfe, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x07]).toString('base64');
  assert.notEqual(fpOf(otherTx), fpOf(canonicalTx));
  assert.notDeepEqual(fingerprintMaterial({ payload: { transaction: otherTx } }),
    { transaction: canonicalTx });
  // Non-base64 strings hash raw and stay distinct (fail-safe): bad
  // alphabet, internal/excess padding, core length % 4 === 1.
  for (const raw of ['not!base64', 'not!base64 ', 'ab=c', 'abcd=', 'abcde', '', '   ']) {
    assert.equal(facilitatorCanonicalTx(raw), raw, 'raw kept: ' + JSON.stringify(raw));
    assert.equal(workerCanonicalTx(raw), raw, 'worker raw kept: ' + JSON.stringify(raw));
  }
  assert.notEqual(fpOf('not!base64'), fpOf('not!base64 '));
  assert.notEqual(fpOf('abcd='), fpOf('abcd'));

  // 2. Crafted intent with a self-computed id must not verify: fields
  // and TTL window are re-validated, because a hash is not a signature.
  const A = 'GAWKHZ5EFZB2FLVW5K3B4B2TCFMPTTBFKEIBVXQGU5B6SNYA453EPYK6', B = 'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL',
    C = 'GBGEGVP3YMCJJZLYG4AT6VZPJWC52TWULR637HMS7SQP3DZQ6IDU7446',
    D = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
  const now0 = 1_700_000_000_000;
  const attested = attestIntent(
    { agent: A, payee: B, amountUsdc: 0.05, host: 'api.weather.example',
      resource: '/api/paid/weather', nonce: 'nonce-crafted-1', evidenceScore: 92 },
    { now: now0 });
  const crafted = (patch) => {
    const intent = { ...attested.intent, ...patch };
    return verifyIntentBinding(intent, intentId(intent), { now: now0 + 1000 });
  };
  assert.equal(crafted({}).ok, true); // honest intent still verifies
  assert.equal(crafted({ evidenceScore: null }).ok, true);
  const iso = (ms) => new Date(ms).toISOString();
  assert.equal(crafted({ expiresAt: iso(now0 + 3600_000) }).ok, true); // TTL boundary
  for (const [label, patch] of [
    ['expiry years out', { expiresAt: iso(now0 + 10 * 365 * 86400_000) }],
    ['ttl over max', { expiresAt: iso(now0 + 3601_000) }],
    ['ttl zero', { expiresAt: iso(now0) }],
    ['expiry before issued', { expiresAt: iso(now0 - 1000) }],
    ['amount string', { amountUsdc: '0.05' }],
    ['amount negative', { amountUsdc: -1 }],
    ['amount zero', { amountUsdc: 0 }],
    ['amount over cap', { amountUsdc: 1_000_001 }],
    ['amount >7dp', { amountUsdc: 0.12345678 }],
    ['amount boolean', { amountUsdc: true }],
    ['agent == payee', { payee: A }],
    ['agent invalid', { agent: 'not-an-account' }],
    ['payee invalid', { payee: 'G' + 'a'.repeat(55) }],
    ['wrong asset', { asset: 'XLM' }],
    ['wrong network', { network: 'stellar:testnet' }],
    ['extra key', { admin: true }],
    ['host uppercase', { host: 'API.WEATHER.EXAMPLE' }],
    ['host invalid', { host: 'not a host' }],
    ['resource whitespace', { resource: '/api paid' }],
    ['resource padded', { resource: ' /api/paid/weather' }],
    ['nonce short', { nonce: 'x' }],
    ['category uppercase', { category: 'API' }],
    ['category too long', { category: 'a'.repeat(65) }],
    ['evidence over 100', { evidenceScore: 101 }],
    ['evidence string', { evidenceScore: '92' }],
    ['issuedAt non-canonical', { issuedAt: '2023-11-14T22:13:20Z' }],
    ['expiresAt garbage', { expiresAt: 'tomorrow' }],
  ]) {
    const r = crafted(patch);
    assert.equal(r.ok, false, 'crafted intent must fail: ' + label);
    assert.match(r.reason, /invalid intent/, label + ' reason: ' + r.reason);
  }
  const missingKey = { ...attested.intent }; delete missingKey.nonce;
  assert.equal(verifyIntentBinding(missingKey, intentId(missingKey), { now: now0 + 1000 }).ok, false);
  assert.equal(verifyIntentBinding([attested.intent], attested.intentId, { now: now0 }).ok, false);

  // 3. Key separation required mode fails closed when unproven;
  // report-only mode is unchanged.
  for (const [label, roles] of [
    ['empty', {}], ['undefined', undefined], ['null', null],
    ['only facilitator', { facilitator: A }],
    ['missing merchant', { facilitator: A, contractAdmin: B }],
    ['merchant invalid', { facilitator: A, contractAdmin: B, merchant: 'nope' }],
    ['facilitator == merchant', { facilitator: A, contractAdmin: B, merchant: A }],
    ['deployer == facilitator', { facilitator: A, contractAdmin: B, merchant: C, deployer: A }],
    ['deployer invalid', { facilitator: A, contractAdmin: B, merchant: C, deployer: 'nope' }],
  ]) {
    assert.throws(() => assertKeySeparation(roles, { required: true }),
      (e) => e.code === 'key_separation_violation', 'required must fail: ' + label);
  }
  assert.match(
    (() => { try { assertKeySeparation({}, { required: true }); } catch (e) { return e.message; } })(),
    /undeclared required role\(s\): facilitator, contractAdmin, merchant/);
  // Required passes only with the trio declared distinct; deployer
  // optional, distinct when declared.
  assert.equal(assertKeySeparation(
    { facilitator: A, contractAdmin: B, merchant: C }, { required: true }).ok, true);
  assert.equal(assertKeySeparation(
    { facilitator: A, contractAdmin: B, merchant: C, deployer: D }, { required: true }).ok, true);
  // Report-only: no throw, same report shape as before.
  assert.equal(assertKeySeparation({}).ok, true);
  assert.match(assertKeySeparation({}).scope, /unknown, not proven separate/);
  assert.equal(assertKeySeparation({ facilitator: A, contractAdmin: A }).ok, false);
  assert.equal(assertKeySeparation(undefined).ok, true);

  // 4. Audit chain: entry cannot override seq/prev/hash, deep secrets
  // are truncated (never raw), cyclic/deep/non-JSON entries are
  // rejected with a classified error and leave the chain untouched.
  const chain = [];
  const rec0 = auditAppend(chain,
    { kind: 'x', seq: 999, prev: 'forged-prev', hash: 'f'.repeat(64) });
  assert.equal(rec0.seq, 0);
  assert.notEqual(rec0.prev, 'forged-prev');
  assert.notEqual(rec0.hash, 'f'.repeat(64));
  const rec1 = auditAppend(chain, { kind: 'y', seq: 0, prev: 'forged-prev' });
  assert.equal(rec1.seq, 1);
  assert.equal(rec1.prev, rec0.hash);
  assert.equal(auditVerify(chain).ok, true);

  let deepSecret = { token: 'deep-secret-value', v: 1 };
  for (let i = 0; i < 12; i++) deepSecret = { nest: deepSecret };
  auditAppend(chain, { kind: 'deep', deep: deepSecret });
  const ser = JSON.stringify(chain);
  assert.ok(!ser.includes('deep-secret-value'), 'deep secret must not enter the chain');
  assert.ok(ser.includes('[truncated:depth]'), 'beyond depth cap is truncated, not raw');
  assert.equal(auditVerify(chain).ok, true);

  const lenBefore = chain.length;
  const cyclic = { kind: 'cyc' }; cyclic.self = cyclic;
  assert.throws(() => auditAppend(chain, cyclic),
    (e) => e.code === 'audit_entry_invalid' && /cyclic/.test(e.message));
  let tooDeep = { v: 1 };
  for (let i = 0; i < 40; i++) tooDeep = { nest: tooDeep };
  assert.throws(() => auditAppend(chain, { kind: 'deep', deep: tooDeep }),
    (e) => e.code === 'audit_entry_invalid' && /depth/.test(e.message));
  assert.throws(() => auditAppend(chain, { kind: 'x', n: NaN }),
    (e) => e.code === 'audit_entry_invalid');
  assert.throws(() => auditAppend(chain, { kind: 'x', big: 1n }),
    (e) => e.code === 'audit_entry_invalid');
  assert.equal(chain.length, lenBefore, 'rejected entries leave the chain untouched');
  // __proto__ keys are dropped, never assigned into the chain copy.
  const protoRec = auditAppend(chain,
    JSON.parse('{"kind":"proto","__proto__":{"polluted":1},"nested":{"__proto__":{"polluted":2}}}'));
  assert.equal({}.polluted, undefined);
  assert.ok(!Object.hasOwn(protoRec, '__proto__'));
  assert.equal(auditVerify(chain).ok, true);
  // Shared (non-cyclic) references are legitimate JSON and append fine.
  const sharedRef = { v: 1 };
  auditAppend(chain, { kind: 'dag', a: sharedRef, b: sharedRef });
  assert.equal(auditVerify(chain).ok, true);
  // A crafted persisted record nested beyond the cap fails verify
  // instead of crashing canonical().
  const craftedRec = { ...chain[0], deep: tooDeep };
  const deepVerify = auditVerify([craftedRec]);
  assert.equal(deepVerify.ok, false);
  assert.match(deepVerify.reason, /too deep/);
}

// ---- Intent must go through evaluateAgent for registered agents ----
// Regression: bare evaluate() ALLOWed killed/denylisted agents under
// their evidence floor and ignored per-agent velocity usage.
{
  const A = 'GAWKHZ5EFZB2FLVW5K3B4B2TCFMPTTBFKEIBVXQGU5B6SNYA453EPYK6', B = 'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL';
  const base = { agent: A, payee: B, amountUsdc: 0.05,
    host: 'api.weather.example', resource: '/api/paid/weather',
    nonce: 'nonce-agent-1', evidenceScore: 92 };
  const agent = structuredClone(DEFAULT_AGENTS[0]);
  const okOut = attestIntent(base, { agent, usage: {}, payeeSeen: true });
  assert.equal(okOut.decision.decision, 'ALLOW');
  const killed = attestIntent({ ...base, nonce: 'nonce-agent-2' },
    { agent: { ...agent, status: 'killed' }, usage: {} });
  assert.equal(killed.decision.decision, 'DENY');
  assert.ok(killed.decision.reasons.some((r) => /kill switch/.test(r)));
  assert.equal(killed.counterfactual.rows[0].decision, 'DENY');
  const deniedHost = attestIntent({ ...base, nonce: 'nonce-agent-3' },
    { agent: { ...agent, denylist: ['api.weather.example'] }, usage: {} });
  assert.equal(deniedHost.decision.decision, 'DENY');
  assert.ok(deniedHost.decision.reasons.some((r) => /denylisted/.test(r)));
  const lowEvidence = attestIntent(
    { ...base, nonce: 'nonce-agent-4', evidenceScore: 10 },
    { agent: { ...agent, minEvidenceScore: 90 }, usage: {} });
  assert.equal(lowEvidence.decision.decision, 'DENY');
  assert.ok(lowEvidence.decision.reasons.some((r) => /below floor/.test(r)));
  const velocity = attestIntent({ ...base, nonce: 'nonce-agent-5' },
    { agent, usage: { spentHour: 1.49, spentToday: 1.49, spentWeek: 1.49,
      callsHour: 1, callsToday: 1 } });
  assert.equal(velocity.decision.decision, 'DENY');
  assert.ok(velocity.decision.reasons.some((r) => /hourly velocity/.test(r)));
  // Pricing honesty: paid-snapshot is resource price, take-rate proposed.
  const econ = unitEconomics({});
  assert.ok(econ.tiers.some((t) => t.name === 'paid-snapshot'
    && /no facilitator take-rate/.test(t.status)));
  assert.ok(econ.tiers.some((t) => t.name === 'facilitator-take-rate'
    && /not charged/.test(t.status)));
  assert.match(econ.honestScope, /assumptions, not measured/);
}

// ---- Deep-audit regression: evidence exactness, intent binding, MCP ----
{
  const fx = JSON.parse(fs.readFileSync(new URL('./fixtures-evidence.json', import.meta.url), 'utf8'));
  const raw = Buffer.from(fx.verified.tx.envelope_xdr, 'base64');
  for (const cut of [10, 50, 100]) {
    const t = raw.subarray(0, raw.length - cut).toString('base64');
    assert.notEqual(classifyEvidence({ ...fx.verified.tx, envelope_xdr: t },
      { network: fx.verified.network, op: fx.verified.op }).tier,
      'VERIFIED_PROTOCOL_SHAPE', 'truncated envelope must not verify');
  }
  const padded = Buffer.concat([raw, Buffer.from([0, 0, 0, 1])]).toString('base64');
  assert.notEqual(classifyEvidence({ ...fx.verified.tx, envelope_xdr: padded },
    { network: fx.verified.network, op: fx.verified.op }).tier,
    'VERIFIED_PROTOCOL_SHAPE', 'padded envelope must not verify');
  const noOp = classifyEvidence(fx.verified.tx, { network: fx.verified.network });
  assert.equal(noOp.tier, 'STRONG_SAC_TRANSFER', 'no balance cross-check caps tier');
  assert.ok(noOp.evidenceScore <= 92);
  // Intent: bad checksum, foreign resource URL, impostor asset binding
  const A = 'GAWKHZ5EFZB2FLVW5K3B4B2TCFMPTTBFKEIBVXQGU5B6SNYA453EPYK6';
  const B = 'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL';
  const base = { agent: A, payee: B, amountUsdc: 0.05, host: 'api.weather.example',
    resource: '/api/paid/weather', nonce: 'nonce-deep-1', evidenceScore: 92 };
  assert.ok(attestIntent({ ...base, agent: 'G' + 'A'.repeat(55) }).error,
    'bad StrKey checksum rejected');
  assert.ok(attestIntent({ ...base, resource: 'https://evil.example/steal' }).error,
    'foreign resource URL rejected');
  const ok = attestIntent(base, { payeeSeen: true });
  assert.equal(ok.intent.assetContract,
    'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75');
  const impostor = { ...ok.intent, issuer: A };
  assert.match(verifyIntentBinding(impostor, intentId(impostor)).reason, /impostor/);
  // MCP stdio handler: initialize, tools/list, tools/call, unknown
  const { createMcpHandler } = await import('../src/mcp-server.mjs');
  const handle = createMcpHandler({
    pricing: async () => ({ body: { livePriceUsdc: 0.01 } }),
  });
  const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.result.serverInfo.name, 'orbit-lens');
  const list = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.ok(list.result.tools.some((t) => t.name === 'orbit_attest_intent'));
  const call = await handle({ jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'orbit_pricing', arguments: {} } });
  assert.equal(call.result.structuredContent.livePriceUsdc, 0.01);
  const bad = await handle({ jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'orbit_spend_everything', arguments: {} } });
  assert.ok(bad.error, 'unknown MCP tool rejected');
}

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('all tests passed (policy, classifier v3 + envelope evidence, x402 terms, facilitator decode+replay/queue, auth, rate limit, persistent state, persistent indexer + live catalog + history/median/confidence/export, control plane + mobile overflow guard, classifier eval F1 gate + prune hash-chain + settlement verify + IndexedDB persistence, server integration)');
