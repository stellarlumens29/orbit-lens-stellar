// Learned facilitator allowlist — proposal only, never auto-applied.
//
// Observed settlements can *propose* a payee for the facilitator
// allowlist; they can never grant it. A human/operator must still
// approve each proposal (autoApply is always false), because an
// attacker can manufacture settlement history with their own wallets
// (wash payments) — distinct-payer and recency thresholds raise that
// cost, they do not eliminate it. Self-traffic (payer == payee, or a
// payer the operator declares as their own) never counts as evidence.

const STELLAR_ADDR = /^[GC][A-Z2-7]{55}$/;

export const LEARNED_DEFAULTS = Object.freeze({
  minSettlements: 5,      // successful settlements to the payee
  minDistinctPayers: 3,   // distinct external payers among them
  minSuccessRate: 0.9,    // successes / (successes + failures)
  maxAgeDays: 30,         // newest settlement must be this fresh
  proposalTtlDays: 7,     // proposal expires; re-derive, don't hoard
});

function isAddr(x) { return typeof x === 'string' && STELLAR_ADDR.test(x); }

/**
 * Derive allowlist proposals from observed settlement rows.
 * Row shape: { payer, payee, success: boolean, amountStroops?, at }
 * where `at` is epoch ms or an ISO string. Malformed rows are ignored,
 * never counted. Returns { proposals, rejected } — rejected payees
 * carry the exact reason they did not qualify, so an operator can see
 * why a frequent payee is absent instead of guessing.
 */
export function deriveAllowlistProposals(rows, opts = {}) {
  const cfg = { ...LEARNED_DEFAULTS, ...opts };
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const own = new Set(Array.isArray(opts.ownPayers) ? opts.ownPayers.filter(isAddr) : []);
  const byPayee = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !isAddr(row.payer) || !isAddr(row.payee)) continue;
    if (row.payer === row.payee || own.has(row.payer)) continue; // self-traffic
    if (typeof row.success !== 'boolean') continue;
    const at = typeof row.at === 'number' ? row.at : Date.parse(row.at);
    if (!Number.isFinite(at) || at > now) continue; // future-dated = junk
    let agg = byPayee.get(row.payee);
    if (!agg) {
      agg = { payee: row.payee, successes: 0, failures: 0, payers: new Set(), newestAt: 0, totalStroops: 0n };
      byPayee.set(row.payee, agg);
    }
    if (row.success) {
      agg.successes += 1;
      agg.payers.add(row.payer);
      if (at > agg.newestAt) agg.newestAt = at;
      try {
        const amt = BigInt(row.amountStroops ?? 0);
        if (amt > 0n) agg.totalStroops += amt;
      } catch { /* amount is evidence colour, never a gate */ }
    } else {
      agg.failures += 1;
    }
  }
  const proposals = [];
  const rejected = [];
  for (const agg of byPayee.values()) {
    const total = agg.successes + agg.failures;
    const successRate = total ? agg.successes / total : 0;
    const ageDays = agg.newestAt ? (now - agg.newestAt) / 86_400_000 : Infinity;
    const reasons = [];
    if (agg.successes < cfg.minSettlements) reasons.push(`only ${agg.successes}/${cfg.minSettlements} successful settlements`);
    if (agg.payers.size < cfg.minDistinctPayers) reasons.push(`only ${agg.payers.size}/${cfg.minDistinctPayers} distinct external payers`);
    if (successRate < cfg.minSuccessRate) reasons.push(`success rate ${successRate.toFixed(2)} below ${cfg.minSuccessRate}`);
    if (ageDays > cfg.maxAgeDays) reasons.push(`newest settlement ${Math.floor(ageDays)}d old, over ${cfg.maxAgeDays}d`);
    const evidence = {
      payee: agg.payee,
      successes: agg.successes,
      failures: agg.failures,
      distinctPayers: agg.payers.size,
      successRate: Number(successRate.toFixed(4)),
      newestSettlementAt: agg.newestAt ? new Date(agg.newestAt).toISOString() : null,
      totalStroops: agg.totalStroops.toString(),
    };
    if (reasons.length) {
      rejected.push({ ...evidence, reasons });
    } else {
      proposals.push({
        ...evidence,
        autoApply: false, // operator approval is always required
        requiresOperatorApproval: true,
        expiresAt: new Date(now + cfg.proposalTtlDays * 86_400_000).toISOString(),
        warning: 'settlement history can be wash-manufactured; verify the seller out of band before approving',
      });
    }
  }
  proposals.sort((a, b) => b.successes - a.successes);
  rejected.sort((a, b) => b.successes - a.successes);
  return { proposals, rejected, config: cfg, generatedAt: new Date(now).toISOString() };
}
