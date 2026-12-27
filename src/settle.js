// Real Stellar testnet settlement for Orbit Guard receipts.
// The agent keypair lives ONLY in .keys/testnet.json (gitignored, chmod 600).
// No secret ever leaves this machine; only the tx hash is published.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, createPrivateKey, createPublicKey } from 'node:crypto';
import { strKeyEncode, isValidStrKey } from './evidence.js';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const KEY_FILE = path.join(root, '.keys', 'testnet.json');
export const PROOF_FILE = path.join(root, 'public', 'proof.json');
export const HORIZON_TESTNET = 'https://horizon-testnet.stellar.org';
export const EXPLORER_TX = (hash) => `https://horizon-testnet.stellar.org/transactions/${hash}`;

const PUB_RE = /^G[A-Z2-7]{55}$/;
const SECRET_RE = /^S[A-Z2-7]{55}$/;
const validParty = (party, needSecret) => Boolean(party)
  && PUB_RE.test(party.publicKey || '')
  && (!needSecret || SECRET_RE.test(party.secret || ''));

// Derive the G address from an S secret (ed25519 seed) so a tampered
// key file cannot pair one account's publicKey with another's secret.
export function derivePublicKey(secret) {
  if (!isValidStrKey(secret, [144])) return null; // S version byte 144
  const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0; let value = 0; const bytes = [];
  for (const ch of secret) {
    value = (value << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  const seed = Buffer.from(bytes.slice(1, 33));
  const pkcs8 = Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
  const pub = createPublicKey(createPrivateKey(
    { key: pkcs8, format: 'der', type: 'pkcs8' }));
  const spki = pub.export({ format: 'der', type: 'spki' });
  return strKeyEncode(48, spki.subarray(spki.length - 32));
}

export function loadKeys() {
  try {
    if (!fs.existsSync(KEY_FILE)) return null;
    const keys = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'));
    // A tampered/malformed key file must not redirect paid terms to an
    // arbitrary payTo or make the facilitator look ready without a
    // usable secret.
    if (!validParty(keys.agent, true) || !validParty(keys.merchant, false)) return null;
    if (derivePublicKey(keys.agent.secret) !== keys.agent.publicKey) return null;
    if (keys.facilitator && (!validParty(keys.facilitator, true)
      || derivePublicKey(keys.facilitator.secret) !== keys.facilitator.publicKey)) {
      delete keys.facilitator;
    }
    const pubs = [keys.agent.publicKey, keys.merchant.publicKey,
      keys.facilitator?.publicKey].filter(Boolean);
    if (new Set(pubs).size !== pubs.length) return null;
    return keys;
  } catch { return null; }
}

// Atomic write via tmp+rename: never follows a pre-planted symlink at
// the target path, and the file lands with 0600 from the start.
function writeFileAtomic(file, payload, mode = 0o600) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    const fd = fs.openSync(tmp, 'wx', mode);
    try { fs.writeSync(fd, payload); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    fs.chmodSync(file, mode);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

async function friendbot(pub) {
  const r = await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(pub)}`,
    { signal: AbortSignal.timeout(20000) });
  if (!r.ok && r.status !== 400) throw new Error(`friendbot ${r.status}`);
  return r.status;
}

// Create (once) fresh hackathon-only testnet keypairs: agent + merchant.
export async function ensureKeys(SDK) {
  let keys = loadKeys();
  if (keys && keys.facilitator) return keys;
  if (keys) {
    // Migrate: add a dedicated facilitator account. It must be distinct from
    // payer and merchant — the x402 facilitator safety checks reject any
    // settlement where the facilitator is a party to the transfer.
    const facilitator = SDK.Keypair.random();
    keys.facilitator = { publicKey: facilitator.publicKey(), secret: facilitator.secret() };
    writeFileAtomic(KEY_FILE, JSON.stringify(keys, null, 2));
    await friendbot(keys.facilitator.publicKey);
    return keys;
  }
  const agent = SDK.Keypair.random();
  const merchant = SDK.Keypair.random();
  const facilitator = SDK.Keypair.random();
  keys = {
    network: 'stellar:testnet',
    createdAt: new Date().toISOString(),
    agent: { publicKey: agent.publicKey(), secret: agent.secret() },
    merchant: { publicKey: merchant.publicKey(), secret: merchant.secret() },
    facilitator: { publicKey: facilitator.publicKey(), secret: facilitator.secret() },
  };
  writeFileAtomic(KEY_FILE, JSON.stringify(keys, null, 2));
  try { fs.chmodSync(path.dirname(KEY_FILE), 0o700); } catch { /* best effort */ }
  await friendbot(keys.agent.publicKey);
  await friendbot(keys.merchant.publicKey);
  await friendbot(keys.facilitator.publicKey);
  return keys;
}

// Pay the merchant on testnet with the receipt hash anchored in the memo.
// amountXlm is a real testnet XLM payment; the USDC price in the catalog is
// the x402 list price the policy gate evaluated (labelled as such in the UI).
export async function settleReceipt({ receipt, amountXlm = '0.05', label = 'api' }) {
  if (!/^\d+(\.\d{1,7})?$/.test(String(amountXlm)) || Number(amountXlm) <= 0
    || Number(amountXlm) > 100) throw new Error('invalid settlement amount');
  receipt = String(receipt || '').replace(/[^0-9a-z]/gi, '').slice(0, 16);
  label = String(label || 'api').slice(0, 80);
  const SDK = await import('@stellar/stellar-sdk');
  const keys = await ensureKeys(SDK);
  const server = new SDK.Horizon.Server(HORIZON_TESTNET);
  const agentKp = SDK.Keypair.fromSecret(keys.agent.secret);
  const account = await server.loadAccount(keys.agent.publicKey);
  const memo = `orbitlens:${receipt}`.slice(0, 28);
  const tx = new SDK.TransactionBuilder(account, {
    fee: SDK.BASE_FEE,
    networkPassphrase: SDK.Networks.TESTNET,
  })
    .addOperation(SDK.Operation.payment({
      destination: keys.merchant.publicKey,
      asset: SDK.Asset.native(),
      amount: amountXlm,
    }))
    .addMemo(SDK.Memo.text(memo))
    .setTimeout(120)
    .build();
  tx.sign(agentKp);
  // Submit via native fetch (the SDK's bundled HTTP client mishandles some
  // proxy environments on POST); Horizon accepts the signed XDR as form data.
  const xdr = tx.toEnvelope().toXDR('base64');
  let res;
  try {
    const submitRes = await fetch(`${HORIZON_TESTNET}/transactions`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ tx: xdr }),
      signal: AbortSignal.timeout(30000),
    });
    res = await submitRes.json();
    if (!submitRes.ok) throw new Error(`horizon submit ${submitRes.status}: ${JSON.stringify(res).slice(0, 400)}`);
  } catch (e) {
    if (String(e).includes('horizon submit')) throw e;
    // Fallback for proxy environments that drop Node POSTs: curl the same XDR.
    const { execFileSync } = await import('node:child_process');
    const out = execFileSync('curl', ['-sS', '-X', 'POST', `${HORIZON_TESTNET}/transactions`, '--data-urlencode', `tx=${xdr}`], { encoding: 'utf8', timeout: 20000 });
    res = JSON.parse(out);
    if (!res.hash) throw new Error(`horizon submit failed: ${out.slice(0, 400)}`);
  }
  if (!/^[0-9a-f]{64}$/.test(String(res.hash || ''))) {
    throw new Error('horizon submit returned no transaction hash');
  }
  const proof = {
    network: 'stellar:testnet',
    label,
    receipt,
    memo,
    amountXlm,
    agent: keys.agent.publicKey,
    merchant: keys.merchant.publicKey,
    txHash: res.hash,
    ledger: res.ledger,
    explorer: EXPLORER_TX(res.hash),
    settledAt: new Date().toISOString(),
  };
  writeFileAtomic(PROOF_FILE, JSON.stringify(proof, null, 2), 0o644);
  // Keep the GitHub Pages copy in sync when docs/ exists (judge clone).
  const docsProof = path.join(root, 'docs', 'proof.json');
  if (fs.existsSync(path.dirname(docsProof))) {
    try { writeFileAtomic(docsProof, JSON.stringify(proof, null, 2), 0o644); } catch { /* public proof is canonical */ }
  }
  return proof;
}
