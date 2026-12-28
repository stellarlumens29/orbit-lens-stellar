// Independent settlement verification against public Horizon.
// A facilitator saying "settled" is a claim; this re-reads the
// transaction and its operations from Horizon and checks success,
// ledger, and — when expectations are supplied — that an
// issuer-verified stablecoin leg of the expected amount actually
// reached the expected payee. Works for mainnet and testnet; only the
// two public Horizon origins are ever fetched (SSRF guard).
import { KNOWN_STABLE_ISSUERS, KNOWN_STABLE_ISSUERS_BY_NETWORK, parseAmount } from './classify.js';

export const HORIZONS = {
  mainnet: 'https://horizon.stellar.org',
  testnet: 'https://horizon-testnet.stellar.org',
};
const TX_RE = /^[0-9a-f]{64}$/;
const ACCOUNT_RE = /^[GC][A-Z2-7]{55}$/;

export function stableLegs(ops, network = null) {
  const table = network === null ? KNOWN_STABLE_ISSUERS
    : Object.hasOwn(KNOWN_STABLE_ISSUERS_BY_NETWORK, network)
      ? KNOWN_STABLE_ISSUERS_BY_NETWORK[network] : {};
  const issuersFor = (code) => table[String(code || '').toUpperCase()] || [];
  const legs = [];
  for (const op of Array.isArray(ops) ? ops : []) {
    if (!op || typeof op !== 'object') continue;
    const opLegs = [];
    for (const c of Array.isArray(op.asset_balance_changes) ? op.asset_balance_changes : []) {
      if (!c || typeof c !== 'object') continue;
      // Mint/burn/clawback move balances without a payer paying a
      // payee: counting them would let an issuer mint to the payee
      // "verify" as a settled payment. Only transfers are legs.
      if (c.type && c.type !== 'transfer') continue;
      if (!issuersFor(c.asset_code).includes(c.asset_issuer || '')) continue;
      const amount = parseAmount(c.amount);
      // Self-transfer is not a payment to a payee.
      if (amount > 0 && c.from && c.to && c.from !== c.to
        && ACCOUNT_RE.test(c.from) && ACCOUNT_RE.test(c.to)) {
        opLegs.push({ code: String(c.asset_code).toUpperCase(), issuer: c.asset_issuer, amount, from: c.from, to: c.to, opType: op.type });
      }
    }
    if (op.type === 'payment' && issuersFor(op.asset_code).includes(op.asset_issuer || '')) {
      const amount = parseAmount(op.amount);
      // A classic payment's balance-change leg is the same movement;
      // counting both would double the leg list.
      const dup = opLegs.some((l) => l.code === String(op.asset_code).toUpperCase() && l.amount === amount
        && l.to === (op.to || null) && l.from === (op.source_account || null));
      if (amount > 0 && !dup && op.source_account && op.to
        && op.source_account !== op.to
        && ACCOUNT_RE.test(op.source_account) && ACCOUNT_RE.test(op.to)) {
        opLegs.push({ code: String(op.asset_code).toUpperCase(), issuer: op.asset_issuer, amount, from: op.source_account, to: op.to, opType: op.type });
      }
    }
    legs.push(...opLegs);
  }
  return legs;
}

// expected: { payTo, amountUsdc } optional. Returns a verdict object;
// never throws for a well-formed hash — failures are data, not crashes.
export async function verifySettlementTx(hash, opts = {}) {
  const { network = 'testnet', fetchFn = fetch, expected = null } =
    opts && typeof opts === 'object' ? opts : {};
  if (!TX_RE.test(String(hash || ''))) return { ok: false, error: 'tx hash must be 64 lowercase hex chars' };
  const horizon = Object.hasOwn(HORIZONS, network) ? HORIZONS[network] : null;
  if (!horizon) return { ok: false, error: 'network must be mainnet or testnet' };
  let tx; let ops;
  try {
    const [txRes, opRes] = await Promise.all([
      fetchFn(`${horizon}/transactions/${hash}`, { signal: AbortSignal.timeout(15000) }),
      fetchFn(`${horizon}/transactions/${hash}/operations?limit=200`, { signal: AbortSignal.timeout(15000) }),
    ]);
    if (!txRes.ok) return { ok: false, network, txHash: hash, error: 'horizon tx ' + txRes.status };
    tx = await txRes.json();
    if (tx?.hash !== hash) {
      return { ok: false, network, txHash: hash, error: 'horizon returned a different transaction hash' };
    }
    if (!opRes.ok) {
      return { ok: false, network, txHash: hash, error: 'horizon operations ' + opRes.status };
    }
    ops = (await opRes.json())?._embedded?.records;
    if (!Array.isArray(ops)) {
      return { ok: false, network, txHash: hash, error: 'horizon operations malformed' };
    }
    ops = ops.slice(0, 200);
  } catch (e) {
    return { ok: false, network, txHash: hash, error: 'horizon fetch failed: ' + String(e.message || e).slice(0, 140) };
  }
  const legs = stableLegs(ops, network);
  const checks = [
    { id: 'successful', pass: tx.successful === true, detail: tx.successful === true ? 'transaction successful on Horizon' : 'transaction not successful' },
    { id: 'ledger', pass: Number.isSafeInteger(tx.ledger) && tx.ledger > 0, detail: 'ledger ' + tx.ledger },
    { id: 'stable-leg', pass: legs.length > 0, detail: legs.length + ' issuer-verified stablecoin transfer leg(s)' },
    // Operations are capped at 200 per page: a tx with more ops than
    // we read cannot be fully verified from this page alone.
    { id: 'operations-complete',
      pass: Number.isSafeInteger(tx.operation_count) && tx.operation_count >= 1
        && tx.operation_count <= ops.length
        && ops.every((o) => !o?.transaction_hash || o.transaction_hash === hash),
      detail: (tx.operation_count ?? ops.length) + ' operation(s), ' + ops.length + ' read' },
  ];
  if (expected?.payTo) {
    const ok = ACCOUNT_RE.test(expected.payTo) && legs.some((l) => l.to === expected.payTo);
    checks.push({ id: 'payee', pass: ok, detail: ok ? 'stablecoin reached expected payee' : 'no stablecoin leg to expected payee' });
  }
  if (expected?.amountUsdc != null) {
    const want = typeof expected.amountUsdc === 'number' ? expected.amountUsdc
      : typeof expected.amountUsdc === 'string'
        && /^\d+(\.\d{1,7})?$/.test(expected.amountUsdc.trim())
        ? Number(expected.amountUsdc.trim()) : NaN;
    const stroops = (v) => Math.round(v * 1e7);
    const ok = Number.isFinite(want) && want > 0 && want <= 1e9
      && Math.abs(want * 1e7 - stroops(want)) < 1e-6
      && legs.some((l) => l.code === 'USDC' && stroops(l.amount) === stroops(want)
        && Math.abs(l.amount * 1e7 - stroops(l.amount)) < 1e-6
        && (!expected.payTo || l.to === expected.payTo));
    checks.push({ id: 'amount', pass: ok, detail: ok ? 'exact amount leg present' : 'no exact-amount leg' });
  }
  return {
    ok: checks.every((c) => c.pass), network, txHash: hash,
    ledger: tx.ledger ?? null, createdAt: tx.created_at ?? null,
    sourceAccount: tx.source_account ?? null, operationCount: tx.operation_count ?? ops.length,
    legs, checks,
    explorer: `${horizon}/transactions/${hash}`,
  };
}
