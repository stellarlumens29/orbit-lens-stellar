// Real Stellar testnet settlement for Orbit Guard receipts.
// The agent keypair lives ONLY in .keys/testnet.json (gitignored, chmod 600).
// No secret ever leaves this machine; only the tx hash is published.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const KEY_FILE = path.join(root, '.keys', 'testnet.json');
export const PROOF_FILE = path.join(root, 'public', 'proof.json');
export const HORIZON_TESTNET = 'https://horizon-testnet.stellar.org';
export const EXPLORER_TX = (hash) => `https://horizon-testnet.stellar.org/transactions/${hash}`;

export function loadKeys() {
  try {
    if (!fs.existsSync(KEY_FILE)) return null;
    const keys = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'));
    if (!keys.agent?.publicKey || !keys.merchant?.publicKey) return null;
    return keys;
  } catch { return null; }
}

async function friendbot(pub) {
  const r = await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(pub)}`);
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
    fs.writeFileSync(KEY_FILE, JSON.stringify(keys, null, 2), { mode: 0o600 });
    fs.chmodSync(KEY_FILE, 0o600);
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
  fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
  fs.writeFileSync(KEY_FILE, JSON.stringify(keys, null, 2), { mode: 0o600 });
  fs.chmodSync(KEY_FILE, 0o600);
  await friendbot(keys.agent.publicKey);
  await friendbot(keys.merchant.publicKey);
  await friendbot(keys.facilitator.publicKey);
  return keys;
}

// Pay the merchant on testnet with the receipt hash anchored in the memo.
// amountXlm is a real testnet XLM payment; the USDC price in the catalog is
// the x402 list price the policy gate evaluated (labelled as such in the UI).
export async function settleReceipt({ receipt, amountXlm = '0.05', label = 'api' }) {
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
    });
    res = await submitRes.json();
    if (!submitRes.ok) throw new Error(`horizon submit ${submitRes.status}: ${JSON.stringify(res).slice(0, 400)}`);
  } catch (e) {
    if (String(e).includes('horizon submit')) throw e;
    // Fallback for proxy environments that drop Node POSTs: curl the same XDR.
    const { execFileSync } = await import('node:child_process');
    const out = execFileSync('curl', ['-sS', '-X', 'POST', `${HORIZON_TESTNET}/transactions`, '--data-urlencode', `tx=${xdr}`], { encoding: 'utf8', timeout: 60000 });
    res = JSON.parse(out);
    if (!res.hash) throw new Error(`horizon submit failed: ${out.slice(0, 400)}`);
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
  fs.writeFileSync(PROOF_FILE, JSON.stringify(proof, null, 2));
  return proof;
}
