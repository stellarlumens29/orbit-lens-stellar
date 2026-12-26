// Independent settlement verification against public Horizon.
// A facilitator saying "settled" is a claim; this re-reads the
// transaction and its operations from Horizon and checks success,
// ledger, and — when expectations are supplied — that an
// issuer-verified stablecoin leg of the expected amount actually
// reached the expected payee. Works for mainnet and testnet; only the
// two public Horizon origins are ever fetched (SSRF guard).
import { KNOWN_STABLE_ISSUERS } from './classify.js';

export const HORIZONS = {
  mainnet: 'https://horizon.stellar.org',
  testnet: 'https://horizon-testnet.stellar.org',
};
const TX_RE = /^[0-9a-f]{64}$/;
const ACCOUNT_RE = /^[GC][A-Z2-7]{55}$/;

export function stableLegs(ops) {
  const legs = [];
  for (const op of Array.isArray(ops) ? ops : []) {
    for (const c of Array.isArray(op.asset_balance_changes) ? op.asset_balance_changes : []) {
      const issuers = KNOWN_STABLE_ISSUERS[String(c.asset_code || '').toUpperCase()] || [];
      if (!issuers.includes(c.asset_issuer || '')) continue;
      const amount = Math.abs(parseFloat(c.amount || '0'));
      if (Number.isFinite(amount) && amount > 0) {
        legs.push({ code: c.asset_code, issuer: c.asset_issuer, amount, from: c.from || null, to: c.to || null, opType: op.type });
      }
    }
    if (op.type === 'payment') {
      const issuers = KNOWN_STABLE_ISSUERS[String(op.asset_code || '').toUpperCase()] || [];
      if (issuers.includes(op.asset_issuer || '')) {
        const amount = Math.abs(parseFloat(op.amount || '0'));
        if (Number.isFinite(amount) && amount > 0) {
          legs.push({ code: op.asset_code, issuer: op.asset_issuer, amount, from: op.source_account || null, to: op.to || null, opType: op.type });
        }
      }
    }
  }
  return legs;
}

// expected: { payTo, amountUsdc } optional. Returns a verdict object;
// never throws for a well-formed hash — failures are data, not crashes.
export async function verifySettlementTx(hash, { network = 'testnet', fetchFn = fetch, expected = null } = {}) {
  if (!TX_RE.test(String(hash || ''))) return { ok: false, error: 'tx hash must be 64 lowercase hex chars' };
  const horizon = HORIZONS[network];
  if (!horizon) return { ok: false, error: 'network must be mainnet or testnet' };
  let tx; let ops;
  try {
    const [txRes, opRes] = await Promise.all([
      fetchFn(`${horizon}/transactions/${hash}`, { signal: AbortSignal.timeout(15000) }),
      fetchFn(`${horizon}/transactions/${hash}/operations?limit=200`, { signal: AbortSignal.timeout(15000) }),
    ]);
    if (!txRes.ok) return { ok: false, network, txHash: hash, error: 'horizon tx ' + txRes.status };
    tx = await txRes.json();
    ops = opRes.ok ? (await opRes.json())?._embedded?.records || [] : [];
  } catch (e) {
    return { ok: false, network, txHash: hash, error: 'horizon fetch failed: ' + String(e.message || e).slice(0, 140) };
  }
  const legs = stableLegs(ops);
  const checks = [
    { id: 'successful', pass: tx.successful === true, detail: tx.successful ? 'transaction successful on Horizon' : 'transaction not successful' },
    { id: 'ledger', pass: Number.isSafeInteger(tx.ledger), detail: 'ledger ' + tx.ledger },
    { id: 'stable-leg', pass: legs.length > 0, detail: legs.length + ' issuer-verified stablecoin leg(s)' },
  ];
  if (expected?.payTo) {
    const ok = ACCOUNT_RE.test(expected.payTo) && legs.some((l) => l.to === expected.payTo);
    checks.push({ id: 'payee', pass: ok, detail: ok ? 'stablecoin reached expected payee' : 'no stablecoin leg to expected payee' });
  }
  if (expected?.amountUsdc != null) {
    const want = Number(expected.amountUsdc);
    const ok = Number.isFinite(want) && legs.some((l) => Math.abs(l.amount - want) < 1e-9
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
