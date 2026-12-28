// Market surface: transparent pricing / unit-economics calculator.
//
// Market fit cannot be faked with traction we do not have. What CAN ship
// is the arithmetic a seller or agent-fleet operator needs to decide:
// at a given call volume and price, what does the facilitator earn, what
// does the seller net, and when does a guard subscription break even
// against expected loss from an ungated agent. Every input is explicit,
// every output is labelled a model, and the live price (0.01 USDC/call,
// facilitator-sponsored fees) is the default — proposed tiers stay
// labelled proposed, never live.
export const LIVE_PRICE_USDC = 0.01;
export const PROPOSED_TIERS = [
  { name: 'evidence-free', priceUsdcPerCall: 0, status: 'proposed, not live',
    includes: 'evidence grading + discovery for builders' },
  { name: 'paid-snapshot', priceUsdcPerCall: LIVE_PRICE_USDC, status: 'live resource price on own public endpoint only; paid in full to merchant, no facilitator take-rate charged today',
    includes: 'exact-scheme settle, replay/cap/rate guard, receipt' },
  { name: 'facilitator-take-rate', priceUsdcPerCall: null, status: 'proposed, not charged today',
    includes: 'percentage of settled volume if a third-party seller onboards' },
  { name: 'guard-fleet', priceUsdcPerMonth: 49, status: 'proposed, not live',
    includes: 'per-agent caps, approvals, audit chain, alerts for a fleet' },
];

function num(v, name, { min = 0, max = 1e12 } = {}) {
  const n = typeof v === 'number' ? v
    : typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim()) ? Number(v.trim()) : NaN;
  if (!Number.isFinite(n) || n < min || n > max) {
    return { error: `${name} must be a finite number ${min}..${max}` };
  }
  return { value: n };
}

export function unitEconomics(rawIn = {}) {
  const raw = rawIn && typeof rawIn === 'object' && !Array.isArray(rawIn) ? rawIn : {};
  const fields = {
    callsPerDay: num(raw.callsPerDay ?? 1000, 'callsPerDay', { max: 1e9 }),
    priceUsdc: num(raw.priceUsdc ?? LIVE_PRICE_USDC, 'priceUsdc', { max: 1e6 }),
    facilitatorFeePct: num(raw.facilitatorFeePct ?? 2, 'facilitatorFeePct', { max: 100 }),
    stellarFeeUsdcPerCall: num(raw.stellarFeeUsdcPerCall ?? 0.0001, 'stellarFeeUsdcPerCall', { max: 100 }),
    guardMonthlyUsdc: num(raw.guardMonthlyUsdc ?? 49, 'guardMonthlyUsdc', { max: 1e6 }),
    // Expected monthly loss from an ungated agent (runaway loop, wrong
    // payee, prompt-injected spend) — operator-supplied, never invented.
    expectedMonthlyLossUsdc: num(raw.expectedMonthlyLossUsdc ?? 0, 'expectedMonthlyLossUsdc', { max: 1e9 }),
    lossReductionPct: num(raw.lossReductionPct ?? 80, 'lossReductionPct', { max: 100 }),
  };
  for (const f of Object.values(fields)) if (f.error) return { error: f.error };
  const v = Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, f.value]));
  const grossDaily = v.callsPerDay * v.priceUsdc;
  const facilitatorDaily = grossDaily * (v.facilitatorFeePct / 100);
  const networkDaily = v.callsPerDay * v.stellarFeeUsdcPerCall;
  const sellerNetDaily = grossDaily - facilitatorDaily - networkDaily;
  const avoidedLossMonthly = v.expectedMonthlyLossUsdc * (v.lossReductionPct / 100);
  const guardNetMonthly = avoidedLossMonthly - v.guardMonthlyUsdc;
  if (![grossDaily, facilitatorDaily, networkDaily, sellerNetDaily,
    avoidedLossMonthly, guardNetMonthly].every(Number.isFinite)) {
    return { error: 'inputs produce non-finite economics; reduce volume or price' };
  }
  const r6 = (n) => +n.toFixed(6);
  return {
    inputs: v,
    daily: {
      grossUsdc: r6(grossDaily), facilitatorUsdc: r6(facilitatorDaily),
      networkFeesUsdc: r6(networkDaily), sellerNetUsdc: r6(sellerNetDaily),
      sellerNetPct: grossDaily > 0 ? +(100 * sellerNetDaily / grossDaily).toFixed(2) : null,
    },
    monthly: {
      grossUsdc: r6(grossDaily * 30), sellerNetUsdc: r6(sellerNetDaily * 30),
      facilitatorUsdc: r6(facilitatorDaily * 30),
      guardCostUsdc: v.guardMonthlyUsdc,
      avoidedLossUsdc: r6(avoidedLossMonthly),
      guardNetUsdc: r6(guardNetMonthly),
      guardBreaksEven: guardNetMonthly >= 0 && v.expectedMonthlyLossUsdc > 0,
    },
    tiers: PROPOSED_TIERS,
    honestScope: 'illustrative model: defaults (facilitatorFeePct, lossReductionPct, guardMonthlyUsdc, stellarFeeUsdcPerCall) are assumptions, not measured; live price is 0.01 USDC/call resource price on own public endpoint paid in full to merchant with no facilitator take-rate charged today (observed settle fee 0.0012104 XLM, sponsored); tiers labelled proposed are not live, external users claimed: none yet',
  };
}
