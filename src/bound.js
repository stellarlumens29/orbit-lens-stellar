// Payment-bound record enforcement (Orbit Guard v3 authorize_bound).
// The contract records exact payee+amount+asset+expiry+intent-hash for
// (agent, nonce). Before a facilitator settles, the server re-reads that
// record from chain and refuses to settle when it is missing or any term
// differs from the payment being settled. Fail closed on every doubt:
// a bound check that cannot be proven is a rejection, never a pass.
// Pure validator here; chain reads are injected (fetchBound) so tests
// and the Worker share the exact same decision logic.
export const GUARD_CONTRACT_MAINNET =
  'CCFXBVBFVSDC7F56SNNH574JNYM2HCLLU52XUZSJ2QZ3G46GZS3P4LZ7';

const ACCT = /^[GC][A-Z2-7]{55}$/;
const HASH = /^[0-9a-f]{64}$/;

function normHash(v) {
  if (typeof v === 'string') {
    const s = v.toLowerCase().replace(/^0x/, '');
    return HASH.test(s) ? s : null;
  }
  if (v instanceof Uint8Array && v.length === 32) {
    return [...v].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  return null;
}
function normAmount(v) {
  if (typeof v === 'bigint') return v >= 0n ? v.toString() : null;
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return String(v);
  if (typeof v === 'string' && /^\d+$/.test(v)) return BigInt(v).toString();
  return null;
}

// record: {payee, amount, asset, expiryLedger|expiry_ledger, intentHash|intent_hash} | null
// expected: {payee, amount, asset, intentHash?, latestLedger}
// Returns {ok:true} or {ok:false, code, error} — codes are stable for tests/judges.
export function validateBoundRecord(record, expected) {
  const bad = (code, error) => ({ ok: false, code, error });
  if (!expected || typeof expected !== 'object') return bad('bound_expected_missing', 'bound terms missing');
  if (!ACCT.test(String(expected.payee || ''))) return bad('bound_expected_missing', 'bound payee missing');
  if (normAmount(expected.amount) === null) return bad('bound_expected_missing', 'bound amount missing');
  if (!ACCT.test(String(expected.asset || ''))) return bad('bound_expected_missing', 'bound asset missing');
  if (!Number.isSafeInteger(expected.latestLedger) || expected.latestLedger < 0) {
    return bad('bound_ledger_unknown', 'latest ledger unknown, refusing to settle bound payment');
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return bad('bound_missing', 'no authorize_bound record for this agent and nonce; refusing to settle');
  }
  if (record.payee !== expected.payee) return bad('bound_payee_mismatch', 'bound record payee does not match payment payee');
  if (normAmount(record.amount) === null || normAmount(record.amount) !== normAmount(expected.amount)) {
    return bad('bound_amount_mismatch', 'bound record amount does not match payment amount');
  }
  if (record.asset !== expected.asset) return bad('bound_asset_mismatch', 'bound record asset does not match payment asset');
  const expiry = record.expiryLedger ?? record.expiry_ledger;
  if (!Number.isSafeInteger(expiry) || expiry < expected.latestLedger) {
    return bad('bound_expired', 'bound record expired or expiry unreadable');
  }
  const recHash = normHash(record.intentHash ?? record.intent_hash);
  if (!recHash || /^0+$/.test(recHash)) return bad('bound_intent_mismatch', 'bound record intent hash missing or zero');
  if (expected.intentHash !== undefined && expected.intentHash !== null) {
    const want = normHash(expected.intentHash);
    if (!want || want !== recHash) return bad('bound_intent_mismatch', 'bound record intent hash does not match');
  }
  return { ok: true, expiryLedger: expiry, intentHash: recHash };
}

// Parse bound headers. Presence of a nonce header opts the payment into
// bound enforcement even when the operator has not required it globally.
// Returns null when no bound headers, {agent?, nonce, intentHash?} when
// well-formed, or {error} when present but malformed (fail closed).
export function parseBoundHeaders(get) {
  const nonce = get('x-orbit-bound-nonce');
  const agent = get('x-orbit-bound-agent');
  const intentHash = get('x-orbit-bound-intent-hash');
  if (nonce === null && agent === null && intentHash === null) return null;
  if (typeof nonce !== 'string' || !/^\d{1,19}$/.test(nonce)) {
    return { error: 'x-orbit-bound-nonce must be an unsigned integer' };
  }
  const out = { nonce: BigInt(nonce) };
  if (agent !== null) {
    if (!ACCT.test(agent)) return { error: 'x-orbit-bound-agent malformed' };
    out.agent = agent;
  }
  if (intentHash !== null) {
    const h = normHash(intentHash);
    if (!h) return { error: 'x-orbit-bound-intent-hash malformed' };
    out.intentHash = h;
  }
  return out;
}

// Default chain read: simulate get_bound(agent, nonce) on Soroban RPC.
// Read-only, nothing signed or spent. Returns {record, latestLedger};
// record is null when the contract holds no bound record. Throws on
// transport/shape failure — callers must fail closed.
export async function fetchBoundRecord({ rpcUrl, contractId, agent, nonce, networkPassphrase }) {
  const SDK = await import('@stellar/stellar-sdk');
  const server = new SDK.rpc.Server(rpcUrl);
  const account = await server.getAccount(agent);
  const contract = new SDK.Contract(contractId);
  const tx = new SDK.TransactionBuilder(account, {
    fee: '100', networkPassphrase,
  }).addOperation(contract.call(
    'get_bound',
    SDK.nativeToScVal(agent, { type: 'address' }),
    SDK.nativeToScVal(BigInt(nonce), { type: 'u64' }),
  )).setTimeout(30).build();
  const sim = await server.simulateTransaction(tx);
  if (SDK.rpc.Api.isSimulationError(sim)) {
    throw new Error('get_bound simulation failed');
  }
  const latestLedger = sim.latestLedger;
  const retval = sim.result?.retval;
  if (!retval) throw new Error('get_bound returned no value');
  const native = SDK.scValToNative(retval);
  if (native === null || native === undefined) return { record: null, latestLedger };
  if (typeof native !== 'object') throw new Error('get_bound returned unexpected shape');
  return {
    latestLedger,
    record: {
      payee: String(native.payee),
      amount: native.amount,
      asset: String(native.asset),
      expiryLedger: Number(native.expiry_ledger),
      intentHash: normHash(native.intent_hash) ?? native.intent_hash,
    },
  };
}
