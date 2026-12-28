// Deep indexer analytics: concentration, graph, distribution, anomalies.
// Pure functions over indexed rows + catalog; every number is derived from
// rows actually indexed, never canned. Amounts handled in micro-USDC ints.
const micro = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1e9
  ? Math.ceil(v * 1e6 - 1e-9) : 0;
const pct = (n, d) => d > 0 ? +(100 * n / d).toFixed(2) : 0;
function quantile(sorted, f) {
  if (!sorted.length) return null;
  return +(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * f))] / 1e6).toFixed(6);
}
export function analyzeIndex(rows = [], catalog = []) {
  const safeRows = Array.isArray(rows) ? rows.filter((r) => r && typeof r === 'object') : [];
  const safeCatalog = Array.isArray(catalog) ? catalog.filter((c) => c && typeof c === 'object') : [];
  const scored = safeRows.filter((r) => r.label && r.label !== 'OTHER');
  const amounts = scored.map((r) => micro(r.amountUsdc)).filter(Boolean).sort((a, b) => a - b);
  const totalMicro = amounts.reduce((a, b) => a + b, 0);
  // Payee concentration (HHI over volume share) + top shares.
  const byPayee = new Map();
  for (const r of scored) {
    if (!r.payee) continue;
    const e = byPayee.get(r.payee) || { payee: r.payee, count: 0, micro: 0, payers: new Set() };
    e.count++; e.micro += micro(r.amountUsdc);
    if (r.payer || r.source) e.payers.add(r.payer || r.source);
    byPayee.set(r.payee, e);
  }
  const payees = [...byPayee.values()].sort((a, b) => b.micro - a.micro || b.count - a.count);
  const payeeMicro = payees.reduce((a, e) => a + e.micro, 0);
  const hhi = payeeMicro ? +payees.reduce((a, e) => a + (e.micro / payeeMicro) ** 2, 0).toFixed(4) : 0;
  // Payer->payee graph degree + repeat behaviour.
  const edges = new Map(); const payers = new Set();
  for (const r of scored) {
    const from = r.payer || r.source; if (!from || !r.payee) continue;
    payers.add(from);
    const k = from + '>' + r.payee;
    edges.set(k, (edges.get(k) || 0) + 1);
  }
  const repeatEdges = [...edges.values()].filter((n) => n > 1).length;
  // Tier funnel + evidence coverage.
  const tiers = Object.create(null);
  for (const r of safeRows) {
    const t = typeof r.evidenceTier === 'string' ? r.evidenceTier.slice(0, 40) : 'OTHER';
    tiers[t] = (tiers[t] || 0) + 1;
  }
  const graded = scored.filter((r) => Number.isFinite(r.evidenceScore)
    && r.evidenceScore >= 0 && r.evidenceScore <= 100);
  // Hour-of-day (UTC) pattern + burst detection on scored rows.
  const hours = Array(24).fill(0); const perMinute = new Map();
  for (const r of scored) {
    const t = Date.parse(r.at); if (Number.isNaN(t)) continue;
    hours[new Date(t).getUTCHours()]++;
    const m = Math.floor(t / 60000); perMinute.set(m, (perMinute.get(m) || 0) + 1);
  }
  const maxPerMinute = perMinute.size
    ? [...perMinute.values()].reduce((a, b) => Math.max(a, b), 0) : 0;
  const roundAmounts = amounts.filter((a) => a % 10000 === 0).length; // whole cents
  const selfLoops = scored.filter((r) => r.payee && (r.payer || r.source) === r.payee).length;
  return {
    generatedFrom: { rows: safeRows.length, scored: scored.length, catalog: safeCatalog.length },
    volumeUsdc: +(totalMicro / 1e6).toFixed(6),
    amountDistributionUsdc: {
      n: amounts.length, min: quantile(amounts, 0), p25: quantile(amounts, 0.25),
      median: quantile(amounts, 0.5), p75: quantile(amounts, 0.75),
      p95: quantile(amounts, 0.95), p99: quantile(amounts, 0.99),
      max: amounts.length ? +(amounts[amounts.length - 1] / 1e6).toFixed(6) : null,
      roundCentSharePct: pct(roundAmounts, amounts.length),
    },
    concentration: {
      uniquePayees: payees.length, uniquePayers: payers.size, hhi,
      interpretation: hhi >= 0.25 ? 'highly concentrated' : hhi >= 0.15 ? 'moderately concentrated' : 'distributed',
      top1SharePct: pct(payees[0]?.micro || 0, payeeMicro),
      top5SharePct: pct(payees.slice(0, 5).reduce((a, e) => a + e.micro, 0), payeeMicro),
      top10SharePct: pct(payees.slice(0, 10).reduce((a, e) => a + e.micro, 0), payeeMicro),
      topPayees: payees.slice(0, 10).map((e) => ({ payee: e.payee, count: e.count,
        volumeUsdc: +(e.micro / 1e6).toFixed(6), uniquePayers: e.payers.size })),
    },
    graph: { edges: edges.size, repeatEdges, repeatEdgeSharePct: pct(repeatEdges, edges.size),
      avgPaymentsPerEdge: edges.size
        ? +([...edges.values()].reduce((a, b) => a + b, 0) / edges.size).toFixed(2) : 0 },
    evidenceFunnel: { tiers, graded: graded.length, gradedSharePct: pct(graded.length, scored.length),
      avgEvidenceScore: graded.length ? Math.round(graded.reduce((a, r) => a + r.evidenceScore, 0) / graded.length) : null },
    temporal: { hoursUtc: hours,
      peakHourUtc: hours.some((h) => h > 0) ? hours.indexOf(Math.max(...hours)) : null,
      maxScoredPerMinute: maxPerMinute },
    anomalies: { selfLoops, selfLoopSharePct: pct(selfLoops, scored.length),
      note: 'self-loops and round amounts are counter-evidence signals, not proof of agent intent' },
    honestScope: 'triage analytics over protocol shape; not proof any payer is an AI agent',
  };
}
// What-if policy simulation over observed catalog prices: how many observed
// payees/prices would a candidate policy allow, approve, or deny?
export function simulatePolicy(catalog = [], policy = {}) {
  // Missing/null/boolean params are an error, not Number(null)===0
  // silently simulating a deny-all policy the caller never asked for.
  const strictNum = (v) => typeof v === 'number' ? v
    : typeof v === 'string' && /^\d+(\.\d{1,7})?$/.test(v.trim()) ? Number(v.trim()) : NaN;
  const perCall = strictNum(policy?.perCallCapUsdc);
  const approval = strictNum(policy?.approvalAboveUsdc);
  if (!Number.isFinite(perCall) || perCall < 0 || perCall > 1e6
    || !Number.isFinite(approval) || approval < 0 || approval > perCall) {
    return { error: 'require 0 <= approvalAboveUsdc <= perCallCapUsdc (0 = deny-all)' };
  }
  const rows = (Array.isArray(catalog) ? catalog : []).filter((c) => c
    && typeof c === 'object'
    && typeof (c.medianUsdc ?? c.priceUsdc) === 'number'
    && Number.isFinite(c.medianUsdc ?? c.priceUsdc)
    && (c.medianUsdc ?? c.priceUsdc) > 0 && (c.medianUsdc ?? c.priceUsdc) <= 1e9);
  let allow = 0, needsApproval = 0, deny = 0, allowVolumeMicro = 0;
  for (const c of rows) {
    const price = c.medianUsdc ?? c.priceUsdc;
    if (perCall === 0 || price > perCall) deny++;
    else if (price > approval) needsApproval++;
    else { allow++; allowVolumeMicro += micro(price); }
  }
  return { policy: { perCallCapUsdc: perCall, approvalAboveUsdc: approval }, evaluated: rows.length,
    allow, needsApproval, deny,
    allowSharePct: pct(allow, rows.length), denySharePct: pct(deny, rows.length),
    medianPriceVolumeAllowedUsdc: +(allowVolumeMicro / 1e6).toFixed(6),
    note: 'simulated over observed catalog median prices; no payment is made' };
}
