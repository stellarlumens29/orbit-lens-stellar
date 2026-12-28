// Audit regressions 27 Dec 2026: every fix from the deep in-control
// audit gets a failing-before/passing-after assertion here.
// Run: node test/audit-regressions.mjs (wired into npm test)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { normalizeIntent, attestIntent, verifyIntentBinding, intentId, createNonceRegistry } from '../src/intent.js';
import { evaluateAgent, DEFAULT_AGENTS } from '../src/control.js';
import { evaluate, DEFAULT_POLICY } from '../src/policy.js';
import { emptyGuardState, normalizeGuardState, guardRate, guardReserve, guardCommit, guardRelease, MAX_RATE_KEYS } from '../worker/src/guard.js';
import { auditAppend, auditVerify } from '../src/audit.js';
import { stableLegs, verifySettlementTx } from '../src/verify.js';
import { decodePaymentSignature, sanitizeReason } from '../src/facilitator.js';
import { classifyOp, extractParties } from '../src/classify.js';
import { OrbitLensClient } from '../src/client.js';
import { createMcpHandler } from '../src/mcp-server.mjs';

const A = 'GAWKHZ5EFZB2FLVW5K3B4B2TCFMPTTBFKEIBVXQGU5B6SNYA453EPYK6';
const B = 'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL';
const baseIntent = { agent: A, payee: B, amountUsdc: 0.05, host: 'api.weather.example',
  resource: '/api/paid/weather', nonce: 'nonce-0001', evidenceScore: 92 };

// Intent resource binding: protocol-relative, credentialed, foreign
// and non-http resources must not attest or verify.
for (const resource of ['//evil.example/x', '/\\evil.example/x',
  'https://user:pass@api.weather.example/x', 'ftp://api.weather.example/x',
  'https://evil.example/x']) {
  assert.ok(normalizeIntent({ ...baseIntent, resource }).error, resource);
}
assert.ok(!normalizeIntent({ ...baseIntent, resource: 'https://api.weather.example/x' }).error);
assert.ok(normalizeIntent({ ...baseIntent, method: 'BREW' }).error);
{
  const ok = attestIntent(baseIntent, { payeeSeen: true });
  const crafted = { ...ok.intent, resource: 'https://evil.example/x' };
  assert.equal(verifyIntentBinding(crafted, intentId(crafted)).ok, false,
    'self-computed id over foreign resource must not verify');
  const crafted2 = { ...ok.intent, resource: '//evil.example/x' };
  assert.equal(verifyIntentBinding(crafted2, intentId(crafted2)).ok, false);
}
// Nonce release: persist-failure rollback makes the nonce retryable.
{
  const reg = createNonceRegistry();
  const exp = new Date(Date.now() + 60000).toISOString();
  assert.equal(reg.claim(A, 'nonce-0001', exp), true);
  assert.equal(reg.claim(A, 'nonce-0001', exp), false);
  assert.equal(reg.release(A, 'nonce-0001'), true);
  assert.equal(reg.claim(A, 'nonce-0001', exp), true);
}

// evaluateAgent fail-closed shapes (substring allowlist, unknown
// status, out-of-range evidence).
{
  const agent = structuredClone(DEFAULT_AGENTS[0]);
  const req = { host: 'api.weather.example', category: 'data', amountUsdc: 0.05, evidenceScore: 92 };
  assert.equal(evaluateAgent(agent, {}, req).decision, 'ALLOW');
  assert.equal(evaluateAgent({ ...agent, allowlist: 'api.weather.example.evil.com' }, {}, req).decision, 'DENY');
  assert.equal(evaluateAgent({ ...agent, status: 'actve' }, {}, req).decision, 'DENY');
  assert.equal(evaluateAgent(agent, {}, { ...req, evidenceScore: 1000 }).decision, 'DENY');
  assert.equal(evaluateAgent({ ...agent, blockedCategories: ['GAMBLING'] }, {},
    { ...req, category: 'gambling' }).decision, 'DENY');
}
// policy evaluate: uppercase blocked category still blocks.
assert.equal(evaluate({ ...DEFAULT_POLICY, blockedCategories: ['GAMBLING'] }, 0,
  { host: 'api.weather.example', category: 'gambling', amountUsdc: 0.05 }).decision, 'DENY');

// Worker guard: corrupt state, proto keys, rate memory bound.
{
  assert.deepEqual(normalizeGuardState(null), emptyGuardState());
  assert.deepEqual(normalizeGuardState({ replay: [] }), emptyGuardState());
  const st = { replay: { x: null, '__proto__': { status: 'burned', at: Date.now() } }, settles: {}, rates: {} };
  assert.equal(guardReserve(st, '__proto__', '2026-12-27', 25).ok, false);
  assert.equal({}.polluted, undefined);
  assert.equal(guardCommit(emptyGuardState(), '__proto__', '2026-12-27', 25).ok, false);
  assert.equal(guardRelease({ replay: null }, '__proto__').ok, true);
  const spray = emptyGuardState();
  const now = Date.now();
  for (let i = 0; i < MAX_RATE_KEYS; i++) guardRate(spray, `10.0.${i >> 8}.${i & 255}`, 30, now);
  assert.equal(guardRate(spray, '203.0.113.9', 30, now).limited, true,
    'new IP beyond rate-key cap is limited, storage bounded');
  assert.equal(guardRate(spray, '10.0.0.1', 30, now).limited, false,
    'existing client unaffected by spray cap');
}

// Audit: secret values redacted, tail truncation needs pinned head.
{
  const chain = [];
  auditAppend(chain, { kind: 'x', note: 'S' + 'A'.repeat(55), apiKey: 'whatever' });
  assert.ok(!JSON.stringify(chain).includes('S' + 'A'.repeat(55)));
  assert.ok(!JSON.stringify(chain).includes('whatever'));
  auditAppend(chain, { kind: 'y' });
  const head = auditVerify(chain).head;
  const truncated = chain.slice(0, 1);
  assert.equal(auditVerify(truncated).ok, true, 'prefix alone is valid (documented)');
  assert.equal(auditVerify(truncated, { expectedHead: head }).ok, false);
  assert.equal(auditVerify(truncated, { expectedLength: 2 }).ok, false);
  assert.equal(auditVerify(chain, { expectedHead: head, expectedLength: 2 }).ok, true);
}

// Verify: mint/burn legs are not payment legs; hash mismatch and
// incomplete operations fail.
{
  const issuer = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
  const legs = stableLegs([{ type: 'invoke_host_function', asset_balance_changes: [
    { asset_code: 'USDC', asset_issuer: issuer, amount: '0.0100000', from: A, to: B, type: 'mint' },
    { asset_code: 'USDC', asset_issuer: issuer, amount: '0.0100000', from: A, to: B, type: 'transfer' },
  ] }], 'mainnet');
  assert.equal(legs.length, 1);
  const hash = 'a'.repeat(64);
  const fetchFn = async (url) => ({
    ok: true, status: 200,
    json: async () => url.includes('/operations')
      ? { _embedded: { records: [] } }
      : { hash: 'b'.repeat(64), successful: true, ledger: 1, operation_count: 1 },
  });
  const v = await verifySettlementTx(hash, { network: 'mainnet', fetchFn });
  assert.equal(v.ok, false);
  assert.match(v.error, /different transaction hash/);
}

// Facilitator: strict base64, reason sanitization.
{
  const good = Buffer.from(JSON.stringify({ x402Version: 2, accepted: {}, payload: {} })).toString('base64');
  assert.ok(decodePaymentSignature(good));
  assert.equal(decodePaymentSignature('!!!' + good), null);
  assert.equal(sanitizeReason('S' + 'A'.repeat(55), 'fallback'), 'fallback');
  assert.equal(sanitizeReason('insufficient balance', 'fallback'), 'insufficient balance');
}

// Classify: no input mutation, mint legs name no parties.
{
  const op = { type: 42, asset_balance_changes: [] };
  classifyOp(op);
  assert.equal(op.type, 42);
  const issuer = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
  const parties = extractParties({ type: 'invoke_host_function', source_account: A,
    asset_balance_changes: [{ asset_code: 'USDC', asset_issuer: issuer,
      amount: '1.0000000', from: A, to: B, type: 'mint' }] });
  assert.equal(parties.payer, null);
  assert.equal(parties.payee, null);
}

// Client: extra.intent cannot replace the attested intent.
{
  let sent = null;
  const client = new OrbitLensClient({ guardUrl: 'https://guard.example.test',
    fetchFn: async (url, init) => { sent = JSON.parse(init.body);
      return { status: 200, headers: new Headers(), text: async () => '{}' }; } });
  await client.attestIntent({ nonce: 'real' }, { intent: { nonce: 'evil' }, agentId: 'a1' });
  assert.equal(sent.intent.nonce, 'real');
  assert.equal(sent.agentId, 'a1');
}

// MCP: payment_terms returns terms body; notifications get no reply.
{
  const handle = createMcpHandler({
    paymentTerms: async () => ({ status: 402, paymentRequired: 'hdr', body: { accepts: [] } }),
  });
  const call = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'orbit_payment_terms', arguments: {} } });
  assert.deepEqual(call.result.structuredContent.terms, { accepts: [] });
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: {} }), null);
  const badArgs = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'orbit_payment_terms', arguments: null } });
  // null arguments default to {} in the handler dispatch; a non-object
  // (array) must be a classified -32602, never a crash leak.
  const badArgs2 = await handle({ jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'orbit_payment_terms', arguments: [1] } });
  assert.ok(badArgs.result || badArgs.error);
  assert.equal(badArgs2.error.code, -32602);
}

// Server integration: persist failure rolls back policy + intent
// nonce (503 must not silently take effect / burn the nonce).
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-audit-'));
  const blocker = path.join(tmpDir, 'blocker-file');
  fs.writeFileSync(blocker, 'not a directory');
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', ORBIT_INDEXER: 'off',
      ORBIT_INDEX_FILE: 'none', ORBIT_STATE_FILE: path.join(blocker, 'state.json') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  try {
    const base = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('start timeout: ' + out)), 10000);
      const iv = setInterval(() => {
        const m = /Orbit Lens http:\/\/[^:]+:(\d+)/.exec(out);
        if (m) { clearInterval(iv); clearTimeout(timer); resolve('http://127.0.0.1:' + m[1]); }
      }, 50);
      child.on('exit', (c) => { clearInterval(iv); clearTimeout(timer); reject(new Error('exit ' + c + ': ' + out)); });
    });
    const post = (p, body) => fetch(base + p, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const pol = await post('/api/policy', { dailyCapUsdc: 9 });
    assert.equal(pol.status, 503);
    const state = await (await fetch(base + '/api/state')).json();
    assert.equal(state.policy.dailyCapUsdc, 5, 'failed persist must not change live policy');
    const intentBody = { intent: baseIntent };
    assert.equal((await post('/api/intent', intentBody)).status, 503);
    assert.equal((await post('/api/intent', intentBody)).status, 503,
      'retry after persist failure is 503 again, never 409 nonce-burned');
    const scan = await fetch(base + '/api/scan?network=evil');
    assert.equal(scan.status, 400);
  } finally {
    child.kill('SIGTERM');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// --- second pass: corrupt guard values, strict types, binding ---
{
  // Negative settle count must not under-count the daily cap.
  const st = emptyGuardState();
  st.settles['2026-12-27'] = -100;
  const fp = 'a'.repeat(64);
  assert.equal(guardReserve(st, fp, '2026-12-27', 1, Date.parse('2026-12-27T12:00:00Z')).ok, true);
  assert.equal(guardReserve(st, 'b'.repeat(64), '2026-12-27', 1, Date.parse('2026-12-27T12:00:00Z')).ok, false,
    'cap binds after corrupt negative settle count is dropped');
  assert.equal(guardReserve(emptyGuardState(), fp, '2026-12-27', NaN).ok, false, 'NaN cap fails closed');
  assert.equal(guardRate(emptyGuardState(), '1.2.3.4', NaN).limited, true, 'NaN rate limit fails closed');
  // Future-dated reservation expires instead of holding cap forever.
  const fut = emptyGuardState();
  const now = Date.now();
  fut.replay[fp] = { status: 'reserved', at: now + 86400e3, day: new Date(now).toISOString().slice(0, 10) };
  assert.equal(guardReserve(fut, fp, new Date(now).toISOString().slice(0, 10), 25, now).ok, true);
}
{
  // Strict numeric intent fields: hex-string amount never attests.
  assert.ok(normalizeIntent({ ...baseIntent, amountUsdc: '0x10' }).error);
  assert.ok(normalizeIntent({ ...baseIntent, amountUsdc: '0.05' }).error);
  assert.ok(normalizeIntent({ ...baseIntent, ttlSec: '300' }).error);
  assert.ok(normalizeIntent({ ...baseIntent, category: 'x'.repeat(65) }).error);
  // Registered wallet binding + counterfactual flip honesty.
  const agent = { ...structuredClone(DEFAULT_AGENTS[0]), wallet: B, status: 'killed' };
  assert.ok(attestIntent(baseIntent, { agent, usage: {} }).error,
    'intent agent != registered wallet rejected');
  const killed = attestIntent({ ...baseIntent, agent: B, payee: A }, { agent, usage: {} });
  assert.equal(killed.decision.decision, 'DENY');
  assert.match(killed.counterfactual.smallestFlip, /DENY/);
  assert.doesNotMatch(killed.counterfactual.smallestFlip, /already allowed/);
}
{
  // Crafted agent shapes: NaN floor / junk expiry / null usage deny.
  const agent = structuredClone(DEFAULT_AGENTS[0]);
  const req = { host: 'api.weather.example', category: 'data', amountUsdc: 0.05, evidenceScore: 92 };
  assert.equal(evaluateAgent({ ...agent, minEvidenceScore: NaN }, {}, req).decision, 'DENY');
  assert.equal(evaluateAgent({ ...agent, expiresAt: 'junk' }, {}, req).decision, 'DENY');
  assert.equal(evaluateAgent(agent, { spentToday: null }, req).decision, 'DENY');
  assert.equal(evaluate({ ...DEFAULT_POLICY, dailyCapUsdc: '5' }, 0,
    { host: 'api.weather.example', category: 'data', amountUsdc: 0.05 }).decision, 'DENY');
}
{
  const { unitEconomics } = await import('../src/pricing.js');
  assert.ok(unitEconomics(null).daily, 'pricing null input is defaults, not a crash');
  assert.ok(unitEconomics({ callsPerDay: [] }).error);
  const { paymentRequired } = await import('../src/stellar.js');
  assert.throws(() => paymentRequired({ resource: '/x', description: 'x',
    amountUsdc: 0.00000001, payTo: B }), /7-decimal/);
  assert.throws(() => paymentRequired({ resource: '/x', description: 'x',
    amountUsdc: 0.05, payTo: 'not-an-account' }), /payTo/);
  const { classifyOp: co } = await import('../src/classify.js');
  const issuer = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
  assert.equal(co({ type: 'invoke_host_function', source_account: A,
    asset_balance_changes: [{ asset_code: 'USDC', asset_issuer: issuer,
      amount: '1.0000000', from: A, to: B, type: 'transfer' }] }, 'evil').label, 'OTHER',
    'unknown network verifies no issuer');
  assert.equal(stableLegs([{ type: 'payment', asset_code: 'USDC', asset_issuer: issuer,
    amount: '1', source_account: A, to: B }], 'evil').length, 0);
  const { checkKeySeparation } = await import('../src/audit.js');
  assert.equal(checkKeySeparation({ facilitator: 'G' + 'A'.repeat(55) }).ok, false,
    'checksum-invalid facilitator declaration is invalid');
  const { queryCatalog } = await import('../src/indexer.js');
  assert.deepEqual(queryCatalog([], { sort: '__proto__' }), []);
}

{
  // Pass 3: integer stroop caps, sub-micro accounting, self-transfer
  // verify, MCP schema enforcement, public bundle drift.
  const pol = { ...DEFAULT_POLICY, dailyCapUsdc: 0.5, perCallCapUsdc: 0.5, approvalAboveUsdc: 0.5 };
  assert.equal(evaluate(pol, 0.3, { host: 'api.weather.example', category: 'data', amountUsdc: 0.2 }).decision,
    'ALLOW', 'exact boundary 0.3+0.2=0.5 not float-denied');
  assert.equal(evaluate({ ...pol, perCallCapUsdc: 0, approvalAboveUsdc: 0 }, 0,
    { host: 'api.weather.example', category: 'data', amountUsdc: 0.00000001 }).decision,
    'DENY', 'sub-stroop amount ceils, never under zero cap');
  const { recordSpend, spentFloorUsdc, recordAgentSpend, agentUsageFloor } = await import('../src/state.js');
  const st = { spentDays: {}, agentUsage: {} };
  recordSpend(st, 0.0000001); recordAgentSpend(st, 'agent-a', 0.0000001);
  assert.ok(spentFloorUsdc(st) >= 0.000001, 'sub-micro spend counted (ceil)');
  assert.ok(agentUsageFloor(st, 'agent-a').spentToday >= 0.000001);
  const issuer = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
  assert.equal(stableLegs([{ type: 'payment', asset_code: 'USDC', asset_issuer: issuer,
    amount: '0.05', source_account: B, to: B }], 'mainnet').length, 0,
    'self-transfer is not a payment leg');
  const handler = createMcpHandler({ discovery: async () => ({ body: null }),
    pricing: async () => ({ body: {} }) });
  const bad = await handler({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'orbit_pricing', arguments: { evil: 1 } } });
  assert.equal(bad.error.code, -32602, 'MCP additionalProperties enforced');
  const nullOut = await handler({ jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'orbit_discovery', arguments: {} } });
  assert.deepEqual(nullOut.result.structuredContent, { result: null });
  const bundle = fs.readFileSync(new URL('../public/orbit-evidence.js', import.meta.url), 'utf8');
  const classifySrc = fs.readFileSync(new URL('../src/classify.js', import.meta.url), 'utf8')
    .replace(/^export\s+/gm, '');
  assert.ok(bundle.includes(classifySrc), 'public evidence bundle must not drift from src/classify.js');
}


// ---- Medium/low audit pass (28 Dec): fail-closed regressions ----
{
  const { sdkSnippet, mergeUsage, planRoute } = await import('../src/control.js');
  const snippet = sdkSnippet(structuredClone(DEFAULT_AGENTS[0]));
  assert.match(snippet, /decision !== 'ALLOW'/, 'SDK snippet refuses unknown decision');
  assert.match(snippet, /AbortSignal\.timeout\(10000\)/, 'SDK snippet has fetch timeout');
  assert.match(snippet, /redirect: 'error'/);
  assert.equal(mergeUsage({ spentToday: '5' }, {}).spentToday, Infinity,
    'invalid usage figure poisons merge, never coerces to zero');
  assert.equal(evaluateAgent(structuredClone(DEFAULT_AGENTS[0]), null,
    { host: 'api.weather.example', category: 'data', amountUsdc: 0.05 }).decision, 'DENY');
  assert.equal(evaluateAgent(structuredClone(DEFAULT_AGENTS[0]), {}, null).decision, 'DENY');
  assert.ok(planRoute({ amountUsdc: '0x10', destination: B }).error, 'hex route amount rejected');
  assert.equal(planRoute({ amountUsdc: 1, to: 'solana', destination: '1'.repeat(44) }).destinationValid,
    false, 'solana destination must decode to 32 bytes');
}
{
  for (const resource of ['/a/../b', '/a/%2e%2e/b', '/a%2fb', '/x#frag', '/x\\y',
    'http://api.weather.example/x', 'https://api.weather.example:8443/x']) {
    assert.ok(normalizeIntent({ ...baseIntent, resource }).error, resource);
  }
  assert.ok(normalizeIntent(baseIntent, { now: NaN }).error, 'non-finite now rejected');
  const reg = createNonceRegistry();
  const far = new Date(Date.now() + 10 * 3600e3).toISOString();
  assert.equal(reg.claim(A, 'nonce-far-01', far), false, 'nonce expiry beyond window rejected');
  assert.equal(reg.claim('not-an-account', 'nonce-0002',
    new Date(Date.now() + 60000).toISOString()), false);
}
{
  const { unitEconomics } = await import('../src/pricing.js');
  assert.ok(unitEconomics({ callsPerDay: '0x10' }).error, 'hex pricing input rejected');
  const { createSerialQueue } = await import('../src/queue.js');
  const q = createSerialQueue({ waitTimeoutMs: Infinity });
  assert.equal(await q.enqueue(async () => 42), 42, 'Infinity wait timeout supported');
  await assert.rejects(() => q.enqueue(null), TypeError);
  const { createRateLimiter } = await import('../src/ratelimit.js');
  const rl = createRateLimiter();
  assert.equal(rl.check('203.0.113.1', 'read', -1).allowed, false, 'negative cost denied');
  assert.equal(rl.check('203.0.113.1', 'read', NaN).allowed, false, 'NaN cost denied');
  assert.equal(rl.check('203.0.113.1', 'nope', 1).allowed, false, 'unknown class fail-closed');
  const { canSettle } = await import('../src/enforcement.js');
  assert.equal(canSettle({ agentSigned: 'yes', guardSigned: 1 }), false,
    'truthy non-boolean signatures do not count');
  assert.equal(canSettle({ agentSigned: true, guardSigned: true }), true);
}
{
  const { analyzeIndex } = await import('../src/analytics.js');
  const empty = analyzeIndex([], []);
  assert.equal(empty.peakHourUtc ?? empty.hours?.peakHourUtc ?? null, null,
    'no scored rows means no peak hour');
  const { evaluateClassifier, wilson95 } = await import('../src/evaluate.js');
  const ev = evaluateClassifier([]);
  assert.equal(ev.cases, 0);
  assert.ok(ev.gate && ev.gate.pass === false, 'empty eval cannot pass gate');
  assert.ok(wilson95(NaN, 0) === null || wilson95(NaN, 0).every((v) => Number.isFinite(v)), 'wilson invalid input guarded');
  const { parseAmount } = await import('../src/classify.js');
  assert.equal(parseAmount('1.00000001'), 0, 'sub-stroop amount rejected');
  assert.equal(parseAmount('0.0500000'), 0.05);
}
{
  // Verify: lowercase asset code normalised; non-array ops classified.
  const issuer = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
  assert.equal(stableLegs([{ type: 'payment', asset_code: 'usdc', asset_issuer: issuer,
    amount: '0.05', source_account: A, to: B }], 'mainnet').length, 1);
  const bad = await verifySettlementTx('a'.repeat(64), {
    network: 'mainnet', expectedPayee: B, expectedAmountUsdc: '0x1',
    fetchFn: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  }).catch((e) => ({ ok: false, error: String(e.message || e) }));
  assert.equal(bad.ok, false, 'hex expected amount never verifies');
}
{
  // Audit redaction: hex private key + mnemonic-shaped phrase.
  const chain = [];
  auditAppend(chain, { type: 'note', detail: 'key ' + 'ab'.repeat(32) });
  assert.ok(!JSON.stringify(chain).includes('ab'.repeat(32)), '64-hex secret redacted');
  const chain2 = [];
  auditAppend(chain2, { type: 'note',
    detail: 'legal winner thank year wave sausage worth useful legal winner thank yellow' });
  assert.ok(!JSON.stringify(chain2).includes('sausage'), 'mnemonic phrase redacted');
  assert.equal(auditVerify(chain).ok, true);
}
{
  // Guard: null state, fractional cap, stale day, invalid rate suffix.
  const today = new Date().toISOString().slice(0, 10);
  assert.equal(guardRate(null, '203.0.113.2', 30).limited, true);
  assert.equal(guardReserve(emptyGuardState(), 'a'.repeat(64), today, 2.5).ok, false,
    'fractional cap rejected');
  assert.equal(guardReserve(emptyGuardState(), 'b'.repeat(64), '2020-01-01', 25).ok, false,
    'reserve day must be today');
  assert.equal(guardCommit(emptyGuardState(), 'c'.repeat(64), '2020-01-01', 25).ok, false,
    'unreserved commit day must be today');
  const st = emptyGuardState();
  st.rates = { '203.0.113.3:notanumber': 5, '203.0.113.4:1': 5 };
  guardRate(st, '203.0.113.5', 30);
  assert.ok(!('203.0.113.3:notanumber' in st.rates), 'invalid rate key pruned');
}
{
  // MCP: upstream error body is isError; non-integer codes normalised.
  const handler = createMcpHandler({
    discovery: async () => ({ body: { error: 'upstream broke' } }),
    pricing: async () => ({ body: {} }),
  });
  const res = await handler({ jsonrpc: '2.0', id: 9, method: 'tools/call',
    params: { name: 'orbit_discovery', arguments: {} } });
  assert.equal(res.result.isError, true, 'upstream error body marked isError');
}
{
  // Static guards for spend/deploy scripts: confirm gates + preflight
  // ordering must stay (scripts themselves are never run in tests).
  const read = (f) => fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8');
  assert.match(read('scripts/pay-public-endpoint.mjs'), /ORBIT_CONFIRM_MAINNET_PAY/);
  assert.match(read('scripts/usdc-mainnet-settle.mjs'), /ORBIT_CONFIRM_MAINNET_SETTLE/);
  assert.match(read('scripts/usdc-mainnet-settle.mjs'), /does not verify on-chain/);
  assert.match(read('scripts/soroban-deploy-mainnet.mjs'), /ORBIT_CONFIRM_MAINNET_DEPLOY/);
  const deploy = read('scripts/deploy-paid-worker.py');
  assert.ok(deploy.indexOf('load_facilitator_secret()') < deploy.indexOf('deploy_multipart(acct'),
    'deploy preflights secret before deploying');
  assert.match(deploy, /derive_public_key/);
  assert.match(read('scripts/x402-pay-demo.mjs'), /BigInt\(r\.amount\) > 0n/);
  const supply = read('scripts/check-supply-chain.mjs');
  assert.match(supply, /\.github\/workflows\/ci\.yml/, 'supply checker validates real workflow');
}


{
  // Key separation maximal (28 Dec): agent role, rotation plan,
  // deploy-script refusals, contract transfer_admin source.
  const { checkKeySeparation, keyRotationPlan } = await import('../src/audit.js');
  assert.equal(checkKeySeparation({ facilitator: A, agent: A }).ok, false,
    'facilitator=agent reuse detected');
  const sharedPlan = keyRotationPlan({ facilitator: A, contractAdmin: A, merchant: B });
  assert.equal(sharedPlan.provenSeparate, false);
  assert.ok(sharedPlan.blockers.some((x) => x.includes('facilitator+contractAdmin')));
  const emptyPlan = keyRotationPlan({});
  assert.equal(emptyPlan.provenSeparate, false, 'undeclared never proves separation');
  assert.equal(emptyPlan.missing.length, 3);
  const okPlan = keyRotationPlan({ facilitator: A, contractAdmin: B, merchant: 'GBGEGVP3YMCJJZLYG4AT6VZPJWC52TWULR637HMS7SQP3DZQ6IDU7446' });
  assert.equal(okPlan.provenSeparate, true);
  assert.equal(okPlan.blockers.length, 0);
  const read = (f) => fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8');
  assert.match(read('scripts/deploy-paid-worker.py'), /facilitator key equals/);
  assert.match(read('scripts/soroban-deploy-mainnet.mjs'), /must differ from facilitator/);
  assert.match(read('contracts/orbit-guard-policy/src/lib.rs'), /transfer_admin/);
  assert.match(read('contracts/orbit-guard-policy-opt/src/lib.rs'), /transfer_admin/);
  assert.match(read('scripts/key-separation-check.mjs'), /secret-shaped/);
}

{
  // Learned allowlist (28 Dec): proposal-only, self-traffic and wash
  // patterns never qualify, operator approval always required.
  const { deriveAllowlistProposals } = await import('../src/learned-allowlist.js');
  const now = Date.parse('2026-12-28T12:00:00Z');
  const payers = [B, 'GBGEGVP3YMCJJZLYG4AT6VZPJWC52TWULR637HMS7SQP3DZQ6IDU7446', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'];
  const seller = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
  const rows = [];
  for (let i = 0; i < 6; i++) rows.push({ payer: payers[i % 3], payee: seller,
    success: true, amountStroops: '100000', at: now - i * 86_400_000 });
  // Self-traffic + own-payer rows must not inflate a second payee.
  const wash = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBRY4';
  for (let i = 0; i < 9; i++) rows.push({ payer: wash, payee: wash, success: true, at: now });
  for (let i = 0; i < 9; i++) rows.push({ payer: A, payee: wash, success: true, at: now });
  rows.push({ payer: 'junk', payee: seller, success: true, at: now });
  rows.push({ payer: payers[0], payee: seller, success: true, at: now + 86_400_000 });
  const out = deriveAllowlistProposals(rows, { now, ownPayers: [A] });
  assert.equal(out.proposals.length, 1);
  assert.equal(out.proposals[0].payee, seller);
  assert.equal(out.proposals[0].autoApply, false);
  assert.equal(out.proposals[0].requiresOperatorApproval, true);
  assert.equal(out.proposals[0].distinctPayers, 3);
  assert.ok(!out.proposals.some((r) => r.payee === wash), 'wash payee never proposed');
  assert.ok(!out.rejected.some((r) => r.payee === wash), 'self/own traffic is not evidence at all');
  const stale = deriveAllowlistProposals(rows.map((r) => ({ ...r, at: now - 90 * 86_400_000 })), { now });
  assert.equal(stale.proposals.length, 0, 'stale history never proposes');
  const read = (f) => fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8');
  assert.match(read('contracts/orbit-guard-policy/src/lib.rs'), /authorize_bound/);
  assert.match(read('contracts/orbit-guard-policy-opt/src/lib.rs'), /authorize_bound/);
  assert.match(read('contracts/orbit-guard-policy/src/lib.rs'), /get_bound/);
}

console.log('audit-regressions: all assertions passed');
