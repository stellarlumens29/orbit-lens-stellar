// Agent-payment classifier v2 for Stellar Horizon operations.
// Honest by design: Horizon does not label x402/MPP settlements, so we score
// independent signals and expose score + confidence + reasons, never certainty.
// v2 hardening vs v1: a stablecoin *code* alone is spoofable (anyone can issue
// "USDC"), so full weight needs a known issuer; a bare Soroban invoke or a
// claimable-balance claim with no stablecoin movement no longer scores as a
// payment; amount tiers distinguish micropayments from treasury moves.
export const KNOWN_STABLE_ISSUERS = {
  // Circle USDC issuers: mainnet GA5ZSEJY..., testnet GBBD47IF...
  // (verified against live Horizon mainnet balance changes, 26 Dec 2026).
  USDC: [
    'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
    'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
  ],
};
const STABLE_CODES = ['USDC', 'EURC', 'USDT0', 'USDE', 'MGUSD', 'YLDS', 'PYUSD'];
const code = (c) => (c || '').toUpperCase();
const isStableCode = (c) => STABLE_CODES.includes(code(c));
const isKnownStable = (c, issuer) =>
  (KNOWN_STABLE_ISSUERS[code(c)] || []).includes(issuer || '');

function assetParts(asset) {
  // Horizon classic asset string: "CODE:ISSUER" or "native".
  const [c, issuer] = String(asset || '').split(':');
  return { code: c, issuer };
}

export function classifyOp(op) {
  const reasons = [];
  let score = 0;
  const changes = op.asset_balance_changes || [];
  const knownChanges = changes.filter((c) => isKnownStable(c.asset_code, c.asset_issuer));
  const codeOnlyChanges = changes.filter(
    (c) => isStableCode(c.asset_code) && !isKnownStable(c.asset_code, c.asset_issuer),
  );

  // Classic payment-bearing fields, per official operation shapes.
  const classicKnown = [];
  const classicCodeOnly = [];
  const pushClassic = (c, issuer, amount) => {
    if (isKnownStable(c, issuer)) classicKnown.push(amount);
    else if (isStableCode(c)) classicCodeOnly.push(amount);
  };
  if (op.type === 'payment') pushClassic(op.asset_code, op.asset_issuer, op.amount);
  if (op.type === 'path_payment_strict_receive' || op.type === 'path_payment_strict_send') {
    pushClassic(op.asset_code, op.asset_issuer, op.amount);
    pushClassic(op.source_asset_code, op.source_asset_issuer, op.source_amount);
    if (classicKnown.length) { score += 1; reasons.push('path payment into issuer-verified stablecoin'); }
  }
  if (op.type === 'create_claimable_balance') {
    const a = assetParts(op.asset);
    pushClassic(a.code, a.issuer, op.amount);
    if (classicKnown.length) { score += 1; reasons.push('claimable balance in issuer-verified stablecoin'); }
  }

  const knownAmounts = [...knownChanges.map((c) => c.amount), ...classicKnown]
    .map((a) => Math.abs(parseFloat(a || '0'))).filter(Boolean);
  const codeOnlyAmounts = [...codeOnlyChanges.map((c) => c.amount), ...classicCodeOnly]
    .map((a) => Math.abs(parseFloat(a || '0'))).filter(Boolean);

  if (knownAmounts.length) { score += 4; reasons.push('issuer-verified stablecoin moved'); }
  else if (codeOnlyAmounts.length) {
    score += 1; reasons.push('stablecoin code moved but issuer unverified (spoofable)');
  }

  // Soroban invoke only counts when value actually moved in a stablecoin;
  // any contract call (vote, mint, swap leg) is not an agent payment.
  if (op.type === 'invoke_host_function' && knownAmounts.length) {
    score += 2; reasons.push('Soroban invoke settling issuer-verified stablecoin (SEP-41 shape)');
  }
  if (op.type === 'claim_claimable_balance' && knownAmounts.length) {
    score += 1; reasons.push('claimable stablecoin balance claimed');
  }
  if (op.type === 'payment' && knownAmounts.length) {
    score += 1; reasons.push('classic stablecoin payment');
  }

  const amt = knownAmounts.length ? Math.max(...knownAmounts)
    : codeOnlyAmounts.length ? Math.max(...codeOnlyAmounts) : 0;
  if (knownAmounts.length && amt > 0 && amt <= 1) { score += 2; reasons.push('micropayment <= $1'); }
  else if (knownAmounts.length && amt > 1 && amt <= 25) { score += 1; reasons.push('small payment <= $25'); }
  else if (amt > 1000) { score -= 2; reasons.push('treasury-size move > $1000 (not agent-like)'); }

  score = Math.max(0, Math.min(10, score));
  const label = score >= 7 ? 'LIKELY_AGENT_PAYMENT'
    : score >= 5 ? 'POSSIBLE_AGENT_PAYMENT' : 'OTHER';
  const confidence = label === 'LIKELY_AGENT_PAYMENT' ? 'high'
    : label === 'POSSIBLE_AGENT_PAYMENT' ? 'medium' : 'low';
  // Signal strength, NOT a probability: Horizon has no x402 label, so this
  // is score/10 expressed as a percent for scanning, labelled as such in UI.
  const confidencePct = score * 10;
  return { score, maxScore: 10, label, confidence, confidencePct,
    signalStrength: confidencePct, reasons, amountUsdc: amt || null };
}

export function aggregate(ops) {
  const byType = {}, byLabel = {};
  let likely = 0, possible = 0;
  const likelyAmounts = [];
  const payers = new Set(), payees = new Set();
  for (const op of ops) {
    byType[op.type] = (byType[op.type] || 0) + 1;
    const c = classifyOp(op);
    byLabel[c.label] = (byLabel[c.label] || 0) + 1;
    if (c.label === 'LIKELY_AGENT_PAYMENT') {
      likely++;
      if (c.amountUsdc) likelyAmounts.push(c.amountUsdc);
      if (op.source_account) payers.add(op.source_account);
      if (op.to) payees.add(op.to);
    }
    if (c.label === 'POSSIBLE_AGENT_PAYMENT') possible++;
  }
  const sorted = [...likelyAmounts].sort((a, b) => a - b);
  const quantile = (q) => {
    if (!sorted.length) return null;
    const pos = (sorted.length - 1) * q;
    const lo = Math.floor(pos); const hi = Math.ceil(pos);
    return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  };
  const median = quantile(0.5);
  return {
    total: ops.length, byType, byLabel, likely, possible,
    // Volume counts LIKELY rows only, once per operation (max leg), so a
    // two-sided balance change is never double-counted.
    usdcVolume: +likelyAmounts.reduce((a, b) => a + b, 0).toFixed(4),
    // 6dp = micro-USDC precision: a $0.0004 median must never render $0.00.
    medianLikelyUsdc: median === null ? null : +median.toFixed(6),
    p25LikelyUsdc: sorted.length ? +quantile(0.25).toFixed(6) : null,
    p75LikelyUsdc: sorted.length ? +quantile(0.75).toFixed(6) : null,
    p95LikelyUsdc: sorted.length ? +quantile(0.95).toFixed(6) : null,
    minLikelyUsdc: sorted.length ? +sorted[0].toFixed(6) : null,
    maxLikelyUsdc: sorted.length ? +sorted[sorted.length - 1].toFixed(6) : null,
    uniquePayers: payers.size, uniquePayees: payees.size,
  };
}
