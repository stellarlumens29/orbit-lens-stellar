// Evidence-grade protocol classifier for Stellar agent payments.
//
// Horizon operation rows are only triage: they do not name the Soroban
// function, the authorization entries, or who sponsored the fee. This
// module decodes the transaction envelope itself (a small, bounded XDR
// reader for the exact shapes x402/MPP can settle) and grades the result
// against the published protocol shapes:
//
//   x402 exact on Stellar: ONE invokeHostFunction calling
//   transfer(from,to,amount) on a SEP-41 token contract; the payer signs
//   a Soroban authorization entry for exactly that call; the facilitator
//   rebuilds the transaction with its own account as source and sponsors
//   the fee. Classic Stellar assets are NOT supported by the scheme.
//   MPP charge on Stellar: the same SAC transfer, but the client signs
//   the envelope (pull), optionally with sponsored fees / fee bump, or
//   broadcasts itself (push).
//
// Because both protocols settle as the same SAC transfer, on-chain data
// alone can verify the *protocol shape* and sponsorship pattern; it
// cannot prove which HTTP dialect negotiated it. Labels say exactly
// that. Anything that cannot meet the shape (swap/trade/deposit
// functions, path payments, classic payments, self-transfers,
// multi-operation bundles, auth mismatches) is counter-evidence and is
// demoted, never rounded up.
//
// The parser is deliberately bounded: fixed input cap, recursion cap,
// array caps, and it only fully parses the single-invoke shape that can
// ever verify. Other operation bodies are identified by type and the
// transaction is graded from that fact alone.

export const KNOWN_SAC_CONTRACTS = {
  // Circle USDC Stellar Asset Contracts. Mainnet id derived from
  // Asset('USDC', GA5ZSEJY...).contractId(Networks.PUBLIC) and observed
  // live on mainnet; testnet id is the official x402 docs contract.
  mainnet: {
    CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75:
      { asset: 'USDC', issuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN', decimals: 7 },
  },
  testnet: {
    CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA:
      { asset: 'USDC', issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5', decimals: 7 },
  },
};

export const EVIDENCE_TIERS = [
  'VERIFIED_PROTOCOL_SHAPE',
  'STRONG_SAC_TRANSFER',
  'CANDIDATE',
  'POSSIBLE',
  'COUNTEREVIDENCE',
  'OTHER',
];

const MAX_XDR_BYTES = 256 * 1024;
const MAX_DEPTH = 8;
const MAX_ITEMS = 256;
const ACCOUNT_RE = /^[GC][A-Z2-7]{55}$/;

// ---- StrKey encoding (base32 + CRC16-XModem), G/C/M accounts ----
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function crc16(buf) {
  let crc = 0;
  for (const byte of buf) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
    crc &= 0xffff;
  }
  return crc;
}
export function strKeyEncode(versionByte, payload) {
  const body = new Uint8Array(1 + payload.length + 2);
  body[0] = versionByte;
  body.set(payload, 1);
  const crc = crc16(body.subarray(0, 1 + payload.length));
  body[1 + payload.length] = crc & 0xff;
  body[2 + payload.length] = (crc >> 8) & 0xff;
  let out = '';
  let bits = 0; let value = 0;
  for (const byte of body) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
const accountKey = (raw32) => strKeyEncode(48, raw32); // G
const contractKey = (raw32) => strKeyEncode(16, raw32); // C
// Raw ed25519 payload of a G strkey as hex, to bind an auth-entry
// signature's public_key to the payer account (length alone proves
// nothing). Returns null on any malformed input.
export function isValidStrKey(strkey, versions = [48, 16]) {
  if (typeof strkey !== 'string' || strkey.length !== 56) return false;
  let bits = 0; let value = 0; const bytes = [];
  for (const ch of strkey) {
    const idx = B32.indexOf(ch);
    if (idx < 0) return false;
    value = (value << 5) | idx; bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  if (bytes.length !== 35 || !versions.includes(bytes[0])) return false;
  const crc = crc16(Uint8Array.from(bytes.slice(0, 33)));
  return bytes[33] === (crc & 0xff) && bytes[34] === ((crc >> 8) & 0xff);
}
export function strKeyRawHex(strkey) {
  if (typeof strkey !== 'string' || strkey.length !== 56) return null;
  let bits = 0; let value = 0; const bytes = [];
  for (const ch of strkey) {
    const idx = B32.indexOf(ch);
    if (idx < 0) return null;
    value = (value << 5) | idx; bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  if (bytes.length !== 35) return null;
  return bytes.slice(1, 33).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---- bounded XDR reader ----
class Xdr {
  constructor(bytes) { this.b = bytes; this.o = 0; }
  need(n) { if (this.o + n > this.b.length) throw new Error('xdr truncated'); }
  u32() {
    this.need(4);
    const v = (this.b[this.o] * 0x1000000) + (this.b[this.o + 1] << 16)
      + (this.b[this.o + 2] << 8) + this.b[this.o + 3];
    this.o += 4; return v >>> 0;
  }
  i32() { const v = this.u32(); return v > 0x7fffffff ? v - 0x100000000 : v; }
  u64() { const hi = BigInt(this.u32()); const lo = BigInt(this.u32()); return (hi << 32n) | lo; }
  i64() { const v = this.u64(); return v > 0x7fffffffffffffffn ? v - (1n << 64n) : v; }
  i128() {
    const hi = this.i64(); const lo = this.u64();
    return (hi << 64n) | lo;
  }
  bytes(n) { this.need(n); const v = this.b.subarray(this.o, this.o + n); this.o += n; return v; }
  opaque() {
    const n = this.u32();
    if (n > MAX_XDR_BYTES) throw new Error('xdr opaque too large');
    const v = this.bytes(n);
    const pad = (4 - (n % 4)) % 4;
    this.bytes(pad);
    return v;
  }
  string() { return new TextDecoder().decode(this.opaque()); }
  vecLen() {
    const n = this.u32();
    if (n > MAX_ITEMS) throw new Error('xdr vector too large');
    return n;
  }
  opt() { return this.u32() !== 0; }
}

function readMuxed(x) {
  const type = x.u32();
  if (type === 0) return accountKey(x.bytes(32));
  if (type === 256) { const id = x.u64(); const raw = x.bytes(32); return { muxedId: id.toString(), account: accountKey(raw) }; }
  throw new Error('unknown muxed account type ' + type);
}
const muxedAccount = (m) => (typeof m === 'string' ? m : m.account);

function readScAddress(x) {
  const type = x.u32();
  if (type === 0) { // account: PublicKey union
    const pk = x.u32();
    if (pk !== 0) throw new Error('unknown public key type');
    return accountKey(x.bytes(32));
  }
  if (type === 1) return contractKey(x.bytes(32));
  if (type === 2) { x.u64(); return accountKey(x.bytes(32)); } // muxed -> base account
  throw new Error('unsupported ScAddress type ' + type);
}

// ScVal subset: address + integers are returned natively; everything
// else is skipped structurally so argument lists stay aligned.
function readScVal(x, depth = 0) {
  if (depth > MAX_DEPTH) throw new Error('scval too deep');
  const type = x.u32();
  switch (type) {
    case 0: return { type: 'bool', value: x.u32() !== 0 };
    case 1: return { type: 'void', value: null };
    case 3: return { type: 'u32', value: x.u32() };
    case 4: return { type: 'i32', value: x.i32() };
    case 5: case 7: case 8: return { type: 'u64', value: x.u64().toString() };
    case 6: return { type: 'i64', value: x.i64().toString() };
    case 9: { const hi = x.u64(); const lo = x.u64(); return { type: 'u128', value: ((hi << 64n) | lo).toString() }; }
    case 10: return { type: 'i128', value: x.i128().toString() };
    case 11: case 12: { x.bytes(32); return { type: 'i256', value: null }; }
    case 13: return { type: 'bytes', value: [...x.opaque()].map((b) => b.toString(16).padStart(2, '0')).join('') };
    case 14: return { type: 'string', value: x.string() };
    case 15: return { type: 'symbol', value: x.string() };
    case 16: { // vec (optional)
      if (!x.opt()) return { type: 'vec', value: null };
      const n = x.vecLen(); const items = [];
      for (let i = 0; i < n; i++) items.push(readScVal(x, depth + 1));
      return { type: 'vec', value: items };
    }
    case 17: { // map (optional)
      if (!x.opt()) return { type: 'map', value: null };
      const n = x.vecLen(); const entries = [];
      for (let i = 0; i < n; i++) entries.push([readScVal(x, depth + 1), readScVal(x, depth + 1)]);
      return { type: 'map', value: entries };
    }
    case 18: return { type: 'address', value: readScAddress(x) };
    case 19: { // ledger key contract instance: executable + optional storage map
      const ex = x.u32();
      if (ex === 0) x.bytes(32); else if (ex !== 1) throw new Error('unknown executable type');
      if (x.opt()) { const n = x.vecLen(); for (let i = 0; i < n; i++) { readScVal(x, depth + 1); readScVal(x, depth + 1); } }
      return { type: 'contract_instance', value: null };
    }
    case 20: return { type: 'ledger_key_contract_instance', value: null };
    case 21: return { type: 'ledger_key_nonce', value: x.i64().toString() };
    case 22: return { type: 'executable_tag', value: x.string() };
    case 2: { const et = x.u32(); x.u32(); return { type: 'error', value: et }; }
    default: throw new Error('unsupported ScVal type ' + type);
  }
}

function readInvocation(x, depth = 0) {
  if (depth > MAX_DEPTH) throw new Error('invocation too deep');
  const fnType = x.u32();
  let fn = null;
  if (fnType === 0) {
    const contract = readScAddress(x);
    const name = x.string();
    const n = x.vecLen(); const args = [];
    for (let i = 0; i < n; i++) args.push(readScVal(x));
    fn = { contract, function: name, args };
  }
  // create-contract host functions are not payment shapes; we do not
  // parse their bodies (the tier is already decided by fnType !== 0),
  // but sub-invocations follow, so signal unparsed instead of guessing.
  if (fnType !== 0) throw new Error('non-contract invocation');
  const subs = x.vecLen();
  const subInvocations = [];
  for (let i = 0; i < subs; i++) subInvocations.push(readInvocation(x, depth + 1));
  return { ...fn, subInvocations };
}

function signatureInfo(scval) {
  // SEP-41 auth signature: vec of {public_key, signature} maps.
  try {
    const vec = scval?.value;
    if (!Array.isArray(vec) || !vec.length) return { present: false };
    const first = vec[0]?.value;
    if (!Array.isArray(first)) return { present: false };
    let publicKey = null; let signature = null;
    for (const [k, v] of first) {
      // Bytes-typed values only: a string ScVal carrying 128 hex
      // chars is not a signature, whatever its length.
      if (k?.value === 'public_key' && v?.type === 'bytes') publicKey = v?.value;
      if (k?.value === 'signature' && v?.type === 'bytes') signature = v?.value;
    }
    return {
      present: Boolean(signature && signature.length >= 128),
      publicKeyHex: publicKey || null,
      signers: vec.length,
    };
  } catch { return { present: false }; }
}

function readAuthEntry(x) {
  const credType = x.u32();
  let credentials;
  if (credType === 0) {
    credentials = { type: 'source_account' };
  } else if (credType === 1 || credType === 2) {
    const address = readScAddress(x);
    const nonce = x.i64().toString();
    const expirationLedger = x.u32();
    const signature = signatureInfo(readScVal(x));
    credentials = {
      type: credType === 1 ? 'address' : 'address_v2',
      address, nonce, expirationLedger, signature,
    };
  } else {
    throw new Error('unsupported credentials type ' + credType);
  }
  const rootInvocation = readInvocation(x);
  return { credentials, rootInvocation };
}

function skipSignerKey(x) {
  const type = x.u32();
  if (type === 0 || type === 1 || type === 2) { x.bytes(32); return; }
  if (type === 3) { x.bytes(32); x.opaque(); return; }
  throw new Error('unknown signer key type ' + type);
}

function readPreconditions(x) {
  const type = x.u32();
  if (type === 0) return { type: 'none' };
  if (type === 1) return { type: 'timebounds', minTime: x.u64().toString(), maxTime: x.u64().toString() };
  if (type === 2) {
    const out = { type: 'v2' };
    if (x.opt()) out.timeBounds = [x.u64().toString(), x.u64().toString()];
    if (x.opt()) out.ledgerBounds = [x.u32(), x.u32()];
    if (x.opt()) out.minSeqNum = x.i64().toString();
    out.minSeqAge = x.u64().toString();
    out.minSeqLedgerGap = x.u32();
    const n = x.vecLen();
    for (let i = 0; i < n; i++) skipSignerKey(x);
    return out;
  }
  throw new Error('unknown preconditions type ' + type);
}

function readMemo(x) {
  const type = x.u32();
  if (type === 0) return { type: 'none', value: null };
  if (type === 1) return { type: 'text', value: x.string() };
  if (type === 2) return { type: 'id', value: x.u64().toString() };
  if (type === 3) return { type: 'hash', value: [...x.bytes(32)].map((b) => b.toString(16).padStart(2, '0')).join('') };
  if (type === 4) return { type: 'return', value: [...x.bytes(32)].map((b) => b.toString(16).padStart(2, '0')).join('') };
  throw new Error('unknown memo type ' + type);
}

const OP_TYPES = [
  'create_account', 'payment', 'path_payment_strict_receive', 'manage_sell_offer',
  'create_passive_sell_offer', 'set_options', 'change_trust', 'allow_trust',
  'account_merge', 'inflation', 'manage_data', 'bump_sequence', 'manage_buy_offer',
  'path_payment_strict_send', 'create_claimable_balance', 'claim_claimable_balance',
  'begin_sponsoring_future_reserves', 'end_sponsoring_future_reserves',
  'revoke_sponsorship', 'clawback', 'clawback_claimable_balance',
  'set_trustline_flags', 'liquidity_pool_deposit', 'liquidity_pool_withdraw',
  'invoke_host_function', 'extend_footprint_ttl', 'restore_footprint',
];

function skipAccountId(x) { const pk = x.u32(); if (pk !== 0) throw new Error('unknown public key type'); x.bytes(32); }
function skipAsset(x) {
  const t = x.u32();
  if (t === 0) return;
  if (t === 1) { x.bytes(4); skipAccountId(x); return; }
  if (t === 2) { x.bytes(12); skipAccountId(x); return; }
  throw new Error('unknown asset type ' + t);
}
function skipLedgerKey(x) {
  const t = x.u32();
  if (t === 0) { skipAccountId(x); return; } // account
  if (t === 1) { skipAccountId(x); skipAsset(x); return; } // trustline
  if (t === 2) { skipAccountId(x); x.i64(); return; } // offer
  if (t === 3) { skipAccountId(x); x.string(); return; } // data
  if (t === 4) { const bt = x.u32(); if (bt !== 0) throw new Error('unknown balance id type'); x.bytes(32); return; }
  if (t === 5) { x.bytes(32); return; } // liquidity pool
  if (t === 6) { readScAddress(x); readScVal(x); x.u32(); return; } // contract data
  if (t === 7) { x.bytes(32); return; } // contract code
  if (t === 8) { x.u32(); return; } // config setting
  if (t === 9) { x.bytes(32); return; } // ttl
  throw new Error('unknown ledger key type ' + t);
}
function readSorobanData(x) {
  const ext = x.u32();
  if (ext !== 0) throw new Error('unsupported soroban data ext ' + ext);
  const footprint = {};
  for (const name of ['readOnly', 'readWrite']) {
    const n = x.vecLen(); footprint[name] = n;
    for (let i = 0; i < n; i++) skipLedgerKey(x);
  }
  const instructions = x.u32(); const diskReadBytes = x.u32(); const writeBytes = x.u32();
  const resourceFee = x.i64().toString();
  return { footprint, instructions, diskReadBytes, writeBytes, resourceFee };
}

function readTransaction(x) {
  const source = muxedAccount(readMuxed(x));
  const fee = x.u32();
  const sequence = x.i64().toString();
  const preconditions = readPreconditions(x);
  const memo = readMemo(x);
  const opCount = x.vecLen();
  const operations = [];
  for (let i = 0; i < opCount; i++) {
    const opSource = x.opt() ? muxedAccount(readMuxed(x)) : null;
    const bodyType = x.u32();
    const type = OP_TYPES[bodyType] || ('unknown_' + bodyType);
    if (bodyType !== 24) {
      // Only the invoke shape can verify; record the type and stop.
      // Remaining bytes are not needed to grade this transaction.
      operations.push({ type, source: opSource, parsed: false });
      return { source, fee, sequence, preconditions, memo, operationCount: opCount, operations, truncated: true };
    }
    const hostType = x.u32();
    if (hostType !== 0) {
      operations.push({ type, source: opSource, parsed: false, hostFunctionType: hostType });
      return { source, fee, sequence, preconditions, memo, operationCount: opCount, operations, truncated: true };
    }
    const contract = readScAddress(x);
    const fn = x.string();
    const argCount = x.vecLen(); const args = [];
    for (let a = 0; a < argCount; a++) args.push(readScVal(x));
    const authCount = x.vecLen(); const auth = [];
    for (let a = 0; a < authCount; a++) auth.push(readAuthEntry(x));
    operations.push({
      type, source: opSource, parsed: true,
      invoke: { contract, function: fn, args }, auth,
    });
  }
  // Transaction ext union must be present and consumed: v0 empty,
  // v1 carries SorobanTransactionData (footprint + resources + fee).
  const ext = x.u32();
  let sorobanData = null;
  if (ext === 1) sorobanData = readSorobanData(x);
  else if (ext !== 0) throw new Error('unsupported transaction ext ' + ext);
  return { source, fee, sequence, preconditions, memo, operationCount: opCount, operations, sorobanData, truncated: false };
}

function readSignatures(x) {
  const count = x.vecLen();
  const sigs = [];
  for (let i = 0; i < count; i++) {
    const hint = [...x.bytes(4)].map((b) => b.toString(16).padStart(2, '0')).join('');
    const sig = x.bytes(x.u32());
    sigs.push({ hint, bytes: sig.length });
  }
  return sigs;
}

export function decodeEnvelope(envelopeXdrBase64) {
  if (typeof envelopeXdrBase64 !== 'string' || !envelopeXdrBase64) {
    throw new Error('missing envelope xdr');
  }
  // Cap before decode and require strict base64: Buffer/atob tolerate
  // junk placement that must not grade as a real envelope.
  if (envelopeXdrBase64.length > Math.ceil(MAX_XDR_BYTES / 3) * 4 + 4) {
    throw new Error('envelope too large');
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(envelopeXdrBase64)
    || envelopeXdrBase64.length % 4 === 1) {
    throw new Error('envelope is not strict base64');
  }
  const bin = typeof Buffer !== 'undefined'
    ? Buffer.from(envelopeXdrBase64, 'base64')
    : Uint8Array.from(atob(envelopeXdrBase64), (c) => c.charCodeAt(0));
  if (bin.length > MAX_XDR_BYTES) throw new Error('envelope too large');
  const x = new Xdr(bin);
  const envType = x.u32();
  if (envType === 2) {
    const tx = readTransaction(x);
    const signatures = tx.truncated ? [] : readSignatures(x);
    // Exact consumption: a truncated or padded envelope must never
    // grade as verified — trailing bytes are a different transaction.
    if (!tx.truncated && x.o !== bin.length) {
      throw new Error('envelope has trailing bytes');
    }
    return { envelopeType: 'tx', feeBump: null, signatures, ...tx };
  }
  if (envType === 5) {
    const feeSource = muxedAccount(readMuxed(x));
    const fee = x.i64().toString();
    const innerType = x.u32();
    if (innerType !== 2) throw new Error('fee bump inner is not a v1 transaction');
    const tx = readTransaction(x);
    const innerSignatures = tx.truncated ? [] : readSignatures(x);
    let signatures = [];
    if (!tx.truncated) {
      const ext = x.u32();
      if (ext !== 0) throw new Error('unsupported fee bump ext ' + ext);
      signatures = readSignatures(x);
      if (x.o !== bin.length) throw new Error('envelope has trailing bytes');
    }
    return { envelopeType: 'fee_bump', feeBump: { feeSource, fee }, signatures, innerSignatures, ...tx };
  }
  if (envType === 0) return { envelopeType: 'tx_v0', feeBump: null, operationCount: null, operations: [], truncated: true };
  throw new Error('unsupported envelope type ' + envType);
}

const sameArgs = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Grade one Horizon transaction record (+ optionally its operation row
// for balance-change cross-checks) against the protocol shapes.
// Returns a deterministic tier, a 0-100 evidence score, the individual
// checks, and counter-evidence. Never claims which HTTP dialect
// negotiated the payment: x402 exact and MPP charge settle identically.
export function classifyEvidence(tx, { network = 'mainnet', op = null } = {}) {
  const checks = [];
  const counter = [];
  const check = (id, label, status, detail) => checks.push({ id, label, status, detail });
  let decoded = null;
  try {
    decoded = decodeEnvelope(tx?.envelope_xdr);
  } catch (e) {
    return {
      tier: 'COUNTEREVIDENCE', evidenceScore: 0, protocol: 'unparsed',
      payer: null, payee: null, amountBaseUnits: null, amountUsdc: null,
      contract: null, function: null, sponsor: null, checks,
      counterevidence: ['envelope could not be decoded: ' + String(e.message || e).slice(0, 120)],
      decoded: null,
    };
  }

  // Strict: a record missing `successful` is unknown, not a pass.
  const successful = tx?.successful === true;
  check('successful', 'transaction succeeded on-chain', successful ? 'pass' : 'fail',
    successful ? 'ledger ' + (tx?.ledger ?? '?') : 'failed/unconfirmed transactions settle nothing');
  if (!successful) counter.push('transaction not confirmed successful');

  const horizonOpCount = Number(tx?.operation_count);
  const single = decoded.operationCount === 1 && decoded.operations.length === 1
    && (!Number.isFinite(horizonOpCount) || horizonOpCount === 1);
  check('single_op', 'exactly one operation', single ? 'pass' : 'fail',
    single ? 'single invoke, no bundled side effects'
      : (decoded.operationCount ?? '?') + ' operations bundled');
  if (!single) counter.push('multi-operation bundle is not an x402 exact / MPP charge settlement');

  const operation = decoded.operations[0] || null;
  const invoke = operation?.invoke || null;
  if (operation && operation.type !== 'invoke_host_function') {
    check('invoke', 'Soroban invokeHostFunction', 'fail',
      operation.type + ' cannot settle x402 exact or MPP charge (SEP-41 SAC transfer only)');
    counter.push(operation.type + ' is not a SAC transfer');
  } else {
    check('invoke', 'Soroban invokeHostFunction', invoke ? 'pass' : 'fail',
      invoke ? 'contract invocation present' : 'host function is not a contract invoke');
    if (!invoke) counter.push('host function is not a contract invocation');
  }

  const sacTable = Object.hasOwn(KNOWN_SAC_CONTRACTS, network) ? KNOWN_SAC_CONTRACTS[network] : {};
  const knownSac = invoke ? sacTable[invoke.contract] || null : null;
  check('known_sac', 'known stablecoin SAC contract', knownSac ? 'pass' : 'unknown',
    knownSac ? knownSac.asset + ' SAC ' + invoke.contract.slice(0, 8) + '…'
      : 'contract ' + (invoke?.contract?.slice(0, 8) || '?') + '… is not a registry-verified SAC');
  const fnName = typeof invoke?.function === 'string'
    ? invoke.function.replace(/[^A-Za-z0-9_]/g, '').slice(0, 64) : '';
  const isTransfer = fnName === 'transfer' && invoke.args.length === 3
    && invoke.args[0].type === 'address' && invoke.args[1].type === 'address'
    && invoke.args[2].type === 'i128';
  check('transfer_fn', 'transfer(from, to, amount) call', isTransfer ? 'pass' : 'fail',
    invoke ? fnName + '(' + invoke.args.length + ' args)' : 'no invocation');
  if (invoke && !isTransfer) {
    counter.push('function ' + (fnName || '?') + ' is not a SEP-41 transfer (swap/trade/deposit shape)');
  }

  const payer = isTransfer ? invoke.args[0].value : null;
  const payee = isTransfer ? invoke.args[1].value : null;
  const amountBase = isTransfer ? invoke.args[2].value : null;
  const amountUsdc = (() => {
    if (!knownSac || amountBase === null) return null;
    const base = BigInt(amountBase);
    // Exact decimal only within safe-integer range; huge i128 amounts
    // must not collapse to a lossy/Infinity float that later persists.
    if (base > BigInt(Number.MAX_SAFE_INTEGER) || base < -BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(base) / 10 ** knownSac.decimals;
  })();
  if (payer && payee && payer === payee) counter.push('self-transfer: payer equals payee');
  check('distinct_parties', 'payer and payee differ',
    payer && payee ? (payer === payee ? 'fail' : 'pass') : 'unknown',
    payer && payee ? payer.slice(0, 6) + '… → ' + payee.slice(0, 6) + '…' : 'parties unknown');
  check('positive_amount', 'positive transfer amount',
    amountBase !== null ? (BigInt(amountBase) > 0n ? 'pass' : 'fail') : 'unknown',
    amountBase !== null ? amountBase + ' base units' : 'amount unknown');
  if (amountBase !== null && BigInt(amountBase) <= 0n) counter.push('non-positive transfer amount');
  const payerIsAccount = Boolean(payer && payer.startsWith('G'));
  const payeeIsAccount = Boolean(payee && payee.startsWith('G'));
  check('account_parties', 'payer and payee are accounts, not contracts',
    payer && payee ? (payerIsAccount && payeeIsAccount ? 'pass' : 'fail') : 'unknown',
    payer && payee
      ? payerIsAccount && payeeIsAccount
        ? 'both parties are classic accounts (agent wallet -> payee account)'
        : 'contract party: ' + (!payerIsAccount ? 'payer is a contract' : 'payee is a contract')
          + ' (deposit/funding shape unless signed-auth sponsored)'
      : 'parties unknown');

  // Authorization: the payer must have authorized exactly this call.
  const auth = operation?.auth || [];
  const rootMatchesEntry = (entry) => entry
    && entry.rootInvocation.contract === invoke?.contract
    && entry.rootInvocation.function === 'transfer'
    && sameArgs(entry.rootInvocation.args, invoke?.args)
    && entry.rootInvocation.subInvocations.length === 0;
  const payerAuths = auth.filter((a) => a.credentials.type !== 'source_account'
    && a.credentials.address === payer);
  const payerAuth = payerAuths.find((a) => rootMatchesEntry(a)) || payerAuths[0] || null;
  const sourceAuth = auth.find((a) => a.credentials.type === 'source_account');
  const rootMatches = rootMatchesEntry;
  let authMode = 'none';
  if (payerAuth && rootMatches(payerAuth)) authMode = 'payer_signed_auth_entry';
  else if (sourceAuth && rootMatches(sourceAuth)
    && (operation?.source || decoded.source) === payer) authMode = 'payer_is_tx_source';
  check('payer_auth', 'payer authorized exactly this transfer',
    authMode !== 'none' ? 'pass' : 'fail',
    authMode === 'payer_signed_auth_entry'
      ? 'signed Soroban auth entry binds contract, function, from, to and amount'
      : authMode === 'payer_is_tx_source'
        ? 'payer is transaction source with source-account credentials'
        : auth.length ? 'auth entries do not bind the payer to this exact call'
          : 'no authorization entries');
  if (isTransfer && authMode === 'none') counter.push('no payer authorization for this exact transfer');

  let expiryOk = null;
  let sigBoundLocal = false;
  if (payerAuth) {
    const ledger = Number(tx?.ledger);
    const exp = payerAuth.credentials.expirationLedger;
    expiryOk = Number.isFinite(ledger) ? (exp >= ledger && exp - ledger <= 720) : null;
    check('auth_expiry', 'auth entry expiry is short-lived',
      expiryOk === null ? 'unknown' : expiryOk ? 'pass' : 'fail',
      'expires ledger ' + exp + (Number.isFinite(ledger) ? ', settled ledger ' + ledger : ''));
    if (expiryOk === false) counter.push('auth entry expiry is not short-lived');
    const sig = payerAuth.credentials.signature;
    const payerRaw = strKeyRawHex(payer);
    const sigBound = Boolean(sig?.present && sig.publicKeyHex && payerRaw
      && String(sig.publicKeyHex).toLowerCase() === payerRaw
      && (sig.signatureBytes === undefined || sig.signatureBytes === 64)
      && (sig.signers === undefined || (Number.isInteger(sig.signers) && sig.signers >= 1 && sig.signers <= 20)));
    check('auth_signature', 'auth entry carries a payer-bound signature',
      sigBound ? 'pass' : 'fail',
      sigBound
        ? (sig.signers || 1) + ' signer(s), public_key matches the payer account'
        : 'signature missing, malformed, or public_key does not match payer');
    if (!sigBound) counter.push('auth entry signature missing or not payer-bound');
    // Do not mutate decoded auth; track binding in a local.
    sigBoundLocal = sigBound;
  }

  // Sponsorship pattern separates facilitator/server-sponsored
  // settlement from a plain self-submitted transfer.
  const feePayerRaw = decoded.feeBump?.feeSource || tx?.fee_account || decoded.source;
  const feePayer = typeof feePayerRaw === 'string' && /^[GC][A-Z2-7]{55}$/.test(feePayerRaw)
    ? feePayerRaw : decoded.source;
  const sponsored = Boolean(payer) && (decoded.source !== payer || feePayer !== payer);
  check('sponsorship', 'fee/source sponsored by a third party',
    payer ? (sponsored ? 'pass' : 'unknown') : 'unknown',
    payer
      ? sponsored
        ? 'tx source ' + decoded.source.slice(0, 6) + '…, fee payer '
          + String(feePayer).slice(0, 6) + '…, payer ' + payer.slice(0, 6) + '…'
        : 'payer submitted and paid its own fee (direct transfer shape)'
      : 'payer unknown');

  // Balance-change cross-check from the Horizon operation row, when the
  // caller has it: the ledger must show the same debit/credit pair.
  let balanceMatch = null;
  const changes = Array.isArray(op?.asset_balance_changes) ? op.asset_balance_changes : null;
  if (op && !changes && knownSac && payer && payee) {
    // Caller supplied an operation row with no balance changes: that is
    // a failed cross-check, not a skipped one.
    balanceMatch = false;
    check('balance_match', 'Horizon balance changes match the call', 'fail',
      'operation row carries no asset_balance_changes');
    counter.push('balance changes do not match the transfer call');
  }
  if (op && tx?.hash && op.transaction_hash && op.transaction_hash !== tx.hash) {
    // An operation row from a DIFFERENT transaction must not supply
    // the balance legs that promote this envelope to VERIFIED.
    balanceMatch = false;
    check('balance_match', 'Horizon balance changes match the call', 'fail',
      'operation row belongs to a different transaction');
    counter.push('balance changes do not match the transfer call');
  } else if (changes && knownSac && payer && payee && amountBase !== null) {
    // Transfer legs only: a mint to the payee + burn from the payer
    // is not a payer->payee payment (same rule as verify/classify).
    const legs = changes.filter((c) => c && c.asset_code === knownSac.asset
      && c.asset_issuer === knownSac.issuer && (!c.type || c.type === 'transfer'));
    // Exact decimal -> base units (float compare loses precision on
    // large amounts and parseFloat accepts trailing junk).
    const toBase = (a) => {
      if (typeof a !== 'string' || !/^\d+(\.\d{1,7})?$/.test(a.trim())) return null;
      const [whole, frac = ''] = a.trim().split('.');
      return BigInt(whole) * 10n ** BigInt(knownSac.decimals)
        + BigInt(frac.padEnd(knownSac.decimals, '0') || '0');
    };
    const wantBase = BigInt(amountBase);
    // One direct payer->payee leg. Two unrelated legs (payer->X and
    // Y->payee, same amount) are a swap shape, not this payment.
    balanceMatch = legs.some((c) => c.from === payer && c.to === payee
      && toBase(c.amount) === wantBase);
    check('balance_match', 'Horizon balance changes match the call',
      balanceMatch ? 'pass' : 'fail',
      balanceMatch ? 'direct payer-to-payee leg equals the transfer amount'
        : 'balance legs do not match from/to/amount');
    if (!balanceMatch) counter.push('balance changes do not match the transfer call');
  }

  if (balanceMatch === null && knownSac && payer && payee) {
    check('balance_match', 'Horizon balance changes match the call', 'unknown',
      'no operation row supplied; balance legs not cross-checked');
  }
  const hardShape = successful && single && isTransfer && payer !== payee
    && amountBase !== null && BigInt(amountBase) > 0n && authMode !== 'none'
    && balanceMatch !== false && expiryOk !== false
    // Signed-auth shape with a missing/unbound signature is not hard
    // shape at all; unknown expiry/balance still cap at STRONG.
    && (authMode !== 'payer_signed_auth_entry' || sigBoundLocal);
  // A payer-submitted transfer into a contract is a deposit/funding
  // shape, not an account payee receiving an agent payment. Only a
  // payer-signed, sponsored settlement may keep a contract payee, and
  // then only at STRONG, never VERIFIED.
  const contractPartyWeak = hardShape && !(payerIsAccount && payeeIsAccount)
    && !(authMode === 'payer_signed_auth_entry' && sponsored && payerIsAccount);
  if (contractPartyWeak) {
    counter.push('transfer involves a contract party without signed-auth sponsored settlement (deposit/funding shape)');
  }
  let tier; let protocol;
  if (hardShape && knownSac && payerIsAccount && payeeIsAccount
    && authMode === 'payer_signed_auth_entry' && balanceMatch === true
    && sigBoundLocal && expiryOk === true && sponsored) {
    tier = 'VERIFIED_PROTOCOL_SHAPE';
    protocol = 'x402 exact / MPP sponsored-charge shape (facilitator or server sponsored)';
  } else if (hardShape && knownSac && !contractPartyWeak) {
    tier = 'STRONG_SAC_TRANSFER';
    protocol = authMode === 'payer_signed_auth_entry'
      ? 'signed-auth SAC transfer (x402/MPP compatible, sponsorship not proven)'
      : 'payer-submitted SAC transfer (MPP pull/push or direct transfer)';
  } else if (hardShape && !contractPartyWeak) {
    tier = 'STRONG_SAC_TRANSFER';
    protocol = 'SEP-41-shaped transfer on an unverified contract';
  } else if (counter.length) {
    tier = 'COUNTEREVIDENCE';
    protocol = 'not an agent-payment protocol shape';
  } else {
    tier = 'CANDIDATE';
    protocol = 'unresolved candidate';
  }

  const weights = {
    successful: 10, single_op: 15, invoke: 10, known_sac: 15, transfer_fn: 15,
    distinct_parties: 5, positive_amount: 5, account_parties: 10, payer_auth: 15, auth_expiry: 3,
    auth_signature: 4, sponsorship: 3, balance_match: 10,
  };
  let earned = 0; let possible = 0;
  for (const c of checks) {
    const w = weights[c.id] || 0;
    possible += w;
    if (c.status === 'pass') earned += w;
    else if (c.status === 'unknown') earned += w * 0.25;
  }
  let evidenceScore = possible ? Math.round((earned / possible) * 100) : 0;
  if (balanceMatch !== true) evidenceScore = Math.min(evidenceScore, 92);
  if (!knownSac && invoke) evidenceScore = Math.min(evidenceScore, 85);

  return {
    tier, evidenceScore, protocol, authMode, sponsored,
    payer, payee, amountBaseUnits: amountBase, amountUsdc,
    contract: invoke?.contract || null,
    function: fnName || null,
    sponsor: sponsored ? feePayer : null,
    txSource: decoded.source, feePayer, envelopeType: decoded.envelopeType,
    memo: decoded.memo?.type === 'text'
      ? { type: 'text', value: String(decoded.memo.value || '').slice(0, 128) } : decoded.memo,
    checks, counterevidence: counter, decoded,
  };
}
