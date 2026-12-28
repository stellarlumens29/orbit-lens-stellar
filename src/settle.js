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
  && typeof party === 'object' && !Array.isArray(party)
  && PUB_RE.test(party.publicKey || '') && isValidStrKey(party.publicKey, [48])
  && (!needSecret || (SECRET_RE.test(party.secret || '')
    && isValidStrKey(party.secret, [144])));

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
    if (fs.statSync(KEY_FILE).size > 64 * 1024) return null;
    const parsed = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    // Whitelist: unknown fields (or a second secret-shaped field) are
    // never retained and written back by ensureKeys migration.
    const keys = {
      network: typeof parsed.network === 'string' ? parsed.network.slice(0, 64) : 'stellar:testnet',
      createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt.slice(0, 64) : null,
      agent: parsed.agent, merchant: parsed.merchant,
    };
    if (parsed.facilitator !== undefined) keys.facilitator = parsed.facilitator;
    // A tampered/malformed key file must not redirect paid terms to an
    // arbitrary payTo or make the facilitator look ready without a
    // usable secret.
    if (!validParty(keys.agent, true) || !validParty(keys.merchant, false)) return null;
    if (derivePublicKey(keys.agent.secret) !== keys.agent.publicKey) return null;
    // Merchant secret is optional for payTo-only use, but when present
    // it must belong to the declared merchant public key; a mismatched
    // pair must never be handed to scripts that sign as merchant.
    if (keys.merchant.secret !== undefined
      && (!SECRET_RE.test(keys.merchant.secret || '')
        || derivePublicKey(keys.merchant.secret) !== keys.merchant.publicKey)) {
      delete keys.merchant.secret;
    }
    for (const role of ['agent', 'merchant', 'facilitator']) {
      if (keys[role]) {
        keys[role] = { publicKey: keys[role].publicKey,
          ...(keys[role].secret ? { secret: keys[role].secret } : {}) };
      }
    }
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
    { signal: AbortSignal.timeout(20000), redirect: 'error' });
  const text = await r.text().catch(() => '');
  if (r.ok) return r.status;
  // 400 is only "already funded" when Horizon says the account exists;
  // any other 400 is a real funding failure, not success.
  if (r.status === 400 && /already|exists|funded/i.test(text.slice(0, 2000))) return r.status;
  throw new Error(`friendbot ${r.status}`);
}

// Create (once) fresh hackathon-only testnet keypairs: agent + merchant.
export async function ensureKeys(SDK) {
  if (!SDK?.Keypair?.random) throw new Error('stellar SDK Keypair unavailable');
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

async function lookupTx(hash) {
  if (!/^[0-9a-f]{64}$/.test(hash)) return null;
  const r = await fetch(`${HORIZON_TESTNET}/transactions/${hash}`,
    { signal: AbortSignal.timeout(15000), redirect: 'error' });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`horizon lookup ${r.status}`);
  const text = await r.text();
  if (text.length > 65536) throw new Error('horizon lookup response too large');
  const body = JSON.parse(text);
  return body && body.hash === hash && body.successful !== false ? body : null;
}

// Pay the merchant on testnet with the receipt hash anchored in the memo.
// amountXlm is a real testnet XLM payment; the USDC price in the catalog is
// the x402 list price the policy gate evaluated (labelled as such in the UI).
export async function settleReceipt(opts = {}) {
  const { receipt: receiptIn, amountXlm = '0.05', label: labelIn = 'api' } =
    opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
  if (typeof amountXlm !== 'string' || !/^\d+(\.\d{1,7})?$/.test(amountXlm)
    || Number(amountXlm) <= 0 || Number(amountXlm) > 100) {
    throw new Error('invalid settlement amount');
  }
  const receipt = String(receiptIn || '').replace(/[^0-9a-z]/gi, '').slice(0, 16);
  if (!receipt) throw new Error('receipt required for settlement memo');
  const label = String(labelIn || 'api').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 80);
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
  const txHash = tx.hash().toString('hex');
  try {
    const submitRes = await fetch(`${HORIZON_TESTNET}/transactions`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ tx: xdr }),
      signal: AbortSignal.timeout(30000),
      redirect: 'error',
    });
    const text = await submitRes.text();
    if (text.length > 65536) throw new Error('horizon submit response too large');
    try { res = JSON.parse(text); } catch { res = null; }
    if (!submitRes.ok) {
      throw new Error(`horizon submit ${submitRes.status}: ${String(res?.title || res?.detail || 'rejected').slice(0, 200)}`);
    }
    if (!res || typeof res !== 'object') {
      // Ambiguous: the POST may have landed. Never resubmit blindly;
      // reconcile by hash first.
      res = await lookupTx(txHash);
      if (!res) throw new Error('horizon submit outcome unknown; check tx hash before retrying');
    }
  } catch (e) {
    if (String(e?.message || '').startsWith('horizon submit')) throw e;
    // Transport failure is also ambiguous. Reconcile by hash; only if
    // Horizon definitively has no such tx do we fall back to curl, and
    // then asynchronously with the XDR on stdin, never argv, never
    // blocking the event loop with execFileSync.
    res = await lookupTx(txHash).catch(() => null);
    if (!res) {
      const { execFile } = await import('node:child_process');
      const out = await new Promise((resolve, reject) => {
        const child = execFile('curl',
          ['-sS', '--max-time', '20', '-X', 'POST', `${HORIZON_TESTNET}/transactions`,
            '--data-urlencode', 'tx@-'],
          { encoding: 'utf8', timeout: 25000, maxBuffer: 65536 },
          (err, stdout) => err ? reject(err) : resolve(stdout));
        child.stdin.end(xdr);
      });
      try { res = JSON.parse(out); } catch { res = null; }
      if (!res?.hash) {
        res = await lookupTx(txHash).catch(() => null);
        if (!res) throw new Error('horizon submit failed; check tx hash before retrying');
      }
    }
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
  try {
    writeFileAtomic(PROOF_FILE, JSON.stringify(proof, null, 2), 0o644);
  } catch {
    // Settlement already landed: throwing here invites a retry that
    // double-pays. Return the proof and flag the write failure.
    proof.proofWriteFailed = true;
  }
  // Keep the GitHub Pages copy in sync when docs/ exists (judge clone).
  const docsProof = path.join(root, 'docs', 'proof.json');
  if (fs.existsSync(path.dirname(docsProof))) {
    try { writeFileAtomic(docsProof, JSON.stringify(proof, null, 2), 0o644); } catch { /* public proof is canonical */ }
  }
  return proof;
}
