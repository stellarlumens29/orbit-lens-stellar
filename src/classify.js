// Heuristic classifier for likely x402/MPP agent payments on Stellar.
// Operation shapes follow the official Stellar operations list
// (developers.stellar.org/docs/learn/fundamentals/transactions/list-of-operations):
// payment, path_payment_strict_receive/send, create/claim_claimable_balance and
// invoke_host_function (Soroban / SEP-41 SAC transfer) are the payment-bearing
// operations an agent settlement can take. Honest by design: Horizon does not
// label x402 settlements, so we score signals and expose score + reasons
// instead of claiming certainty.
const STABLES = ['USDC', 'EURC', 'USDT0', 'USDE', 'MGUSD', 'YLDS', 'PYUSD'];
const isStable = (code) => STABLES.includes((code || '').toUpperCase());

export function classifyOp(op) {
  const reasons = []; let score = 0;
  const changes = op.asset_balance_changes || [];
  const stableChanges = changes.filter((c) => isStable(c.asset_code));
  // Classic payment-bearing fields, per operation type in the Horizon API.
  const classic = [];
  if (op.type === 'payment' && isStable(op.asset_code)) classic.push(op.amount);
  if ((op.type === 'path_payment_strict_receive' || op.type === 'path_payment_strict_send')) {
    if (isStable(op.asset_code)) classic.push(op.amount);
    if (isStable(op.source_asset_code)) classic.push(op.source_amount);
    if (classic.length) { score += 1; reasons.push('path payment into stablecoin'); }
  }
  if (op.type === 'create_claimable_balance' && isStable((op.asset || '').split(':')[0])) {
    classic.push(op.amount); score += 1; reasons.push('claimable balance created in stablecoin');
  }
  if (op.type === 'claim_claimable_balance') { score += 1; reasons.push('claimable balance claimed'); }
  if (op.type === 'invoke_host_function') { score += 2; reasons.push('Soroban invoke (SEP-41 transfer shape)'); }
  const amounts = [...stableChanges.map((c) => c.amount), ...classic]
    .map((a) => Math.abs(parseFloat(a || '0'))).filter(Boolean);
  if (amounts.length) { score += 3; reasons.push('stablecoin balance change'); }
  const amt = amounts.length ? Math.max(...amounts) : 0;
  if (amt > 0 && amt <= 1) { score += 2; reasons.push('micropayment <= $1'); }
  else if (amt > 1 && amt <= 25) { score += 1; reasons.push('small payment <= $25'); }
  if (op.type === 'payment' && amounts.length) { score += 1; reasons.push('classic stablecoin payment'); }
  const label = score >= 6 ? 'LIKELY_AGENT_PAYMENT' : score >= 4 ? 'POSSIBLE_AGENT_PAYMENT' : 'OTHER';
  return { score, label, reasons, amountUsdc: amt || null };
}

export function aggregate(ops) {
  const byType = {}, byLabel = {}; let usdcVolume = 0, likely = 0, possible = 0;
  for (const op of ops) {
    byType[op.type] = (byType[op.type] || 0) + 1;
    const c = classifyOp(op); byLabel[c.label] = (byLabel[c.label] || 0) + 1;
    if (c.label === 'LIKELY_AGENT_PAYMENT') { likely++; usdcVolume += c.amountUsdc || 0; }
    if (c.label === 'POSSIBLE_AGENT_PAYMENT') possible++;
  }
  return { total: ops.length, byType, byLabel, likely, possible, usdcVolume: +usdcVolume.toFixed(4) };
}
