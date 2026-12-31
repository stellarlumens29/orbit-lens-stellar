// Bound-record enforcement tests: missing/mismatched authorize_bound
// record must refuse settle (settle never called, payload not burned);
// exact record settles; unbound payments unchanged.
import assert from 'node:assert/strict';
import { validateBoundRecord, parseBoundHeaders } from '../src/bound.js';
import { validateBoundRecord as workerValidate } from '../worker/src/bound.js';
import { verifyAndSettle } from '../src/facilitator.js';

const PAYER = 'GAWKHZ5EFZB2FLVW5K3B4B2TCFMPTTBFKEIBVXQGU5B6SNYA453EPYK6';
const PAYEE = 'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL';
const ASSET = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75';
const HASH = '54045032b2768dd30baaa34790cf2887f9efb277702d00e31e4a80077361fe4b';
const REQ = {
  scheme: 'exact', network: 'stellar:pubnet', amount: '100000',
  asset: ASSET, payTo: PAYEE, maxTimeoutSeconds: 120,
  extra: { areFeesSponsored: true },
};
const good = {
  payee: PAYEE, amount: 100000n, asset: ASSET,
  expiryLedger: 99999999, intentHash: HASH,
};
const exp = { payee: PAYEE, amount: '100000', asset: ASSET, intentHash: HASH, latestLedger: 66000000 };

assert.equal(validateBoundRecord(good, exp).ok, true);
assert.equal(workerValidate(good, exp).ok, true, 'worker validator identical decision');
for (const [rec, code] of [
  [null, 'bound_missing'],
  [{ ...good, payee: PAYER }, 'bound_payee_mismatch'],
  [{ ...good, amount: 99999n }, 'bound_amount_mismatch'],
  [{ ...good, asset: PAYEE }, 'bound_asset_mismatch'],
  [{ ...good, expiryLedger: 65999999 }, 'bound_expired'],
  [{ ...good, intentHash: '0'.repeat(64) }, 'bound_intent_mismatch'],
  [{ ...good, intentHash: 'a'.repeat(64) }, 'bound_intent_mismatch'],
]) {
  const r = validateBoundRecord(rec, exp);
  assert.equal(r.ok, false, code);
  assert.equal(r.code, code);
}
assert.equal(validateBoundRecord(good, { ...exp, latestLedger: undefined }).code, 'bound_ledger_unknown');
assert.equal(parseBoundHeaders(() => null), null);
assert.equal(parseBoundHeaders((n) => n === 'x-orbit-bound-nonce' ? '7' : null).nonce, 7n);
assert.ok(parseBoundHeaders((n) => n === 'x-orbit-bound-nonce' ? '-1' : null).error);
assert.ok(parseBoundHeaders((n) => n === 'x-orbit-bound-agent' ? 'junk' : null).error);

function header() {
  return Buffer.from(JSON.stringify({
    x402Version: 2, accepted: REQ,
    payload: { transaction: Buffer.from('signed-tx-' + Math.random()).toString('base64') },
  })).toString('base64');
}
async function run(bound) {
  let settles = 0; const burned = new Set();
  const out = await verifyAndSettle(header(), REQ, {
    net: { network: 'stellar:pubnet' },
    hasReplay: (fp) => burned.has(fp), markReplay: (fp) => burned.add(fp),
    getScheme: async () => ({
      facilitator: 'GBLIFPUXIGNVJUELQ544VQAR5XEUKGBZ53KL5IHMFIRISQWS4C7IJV7I',
      scheme: {
        verify: async () => ({ isValid: true, payer: PAYER }),
        settle: async () => { settles++; return { success: true, transaction: 'a'.repeat(64), payer: PAYER }; },
      },
    }),
    bound,
  });
  return { out, settles, burned: burned.size };
}
const fetchRec = (record) => async () => ({ record, latestLedger: 66000000 });

let r = await run({ required: true, nonce: 1n, intentHash: HASH, fetchBound: fetchRec(null) });
assert.equal(r.out.ok, false); assert.equal(r.out.code, 'bound_missing');
assert.equal(r.settles, 0, 'missing bound: settle never called');
assert.equal(r.burned, 0, 'missing bound: payload not burned, retryable');

r = await run({ required: true, nonce: 1n, fetchBound: fetchRec({ ...good, amount: 1n }) });
assert.equal(r.out.code, 'bound_amount_mismatch'); assert.equal(r.settles, 0);

r = await run({ required: true, fetchBound: fetchRec(good) });
assert.equal(r.out.code, 'bound_missing', 'required without nonce rejected'); assert.equal(r.settles, 0);

r = await run({ nonce: 1n, agent: PAYEE, fetchBound: fetchRec(good) });
assert.equal(r.out.code, 'bound_agent_mismatch'); assert.equal(r.settles, 0);

r = await run({ nonce: 1n, fetchBound: async () => { throw new Error('rpc down'); } });
assert.equal(r.out.code, 'bound_unreadable'); assert.equal(r.settles, 0); assert.equal(r.burned, 0);

r = await run({ required: true, nonce: 1n, intentHash: HASH, fetchBound: fetchRec(good) });
assert.equal(r.out.ok, true, 'exact bound record settles'); assert.equal(r.settles, 1);

r = await run(undefined);
assert.equal(r.out.ok, true, 'unbound payment unchanged');

console.log('bound-enforcement: all assertions passed');
