// Classifier evaluation harness: golden labeled operations, precision /
// recall / F1 for the CANDIDATE triage label, exact-label accuracy, and
// score calibration buckets. Honest scope: these are hand-labeled shape
// fixtures (protocol-shape triage), not ground-truth agent intent —
// on-chain data cannot prove intent, and Orbit Lens never claims it can.
// The harness exists so classifier changes are measured, not vibes:
// any regression in counter-evidence handling drops F1 below the gate
// asserted in test/run.mjs.
import { classifyOp, KNOWN_STABLE_ISSUERS } from './classify.js';

const ISSUER = KNOWN_STABLE_ISSUERS.USDC[0];
const TESTNET_ISSUER = KNOWN_STABLE_ISSUERS.USDC[1];
const A = 'G' + 'A'.repeat(55);
const B = 'G' + 'B'.repeat(55);
const C = 'G' + 'C'.repeat(55);
const SPOOF = 'G' + 'D'.repeat(55);

const legs = (from, to, amount, issuer = ISSUER, type = 'transfer') => ([
  { asset_code: 'USDC', asset_issuer: issuer, amount, from, to, type },
]);
const invoke = (from, to, amount, extra = {}) => ({
  type: 'invoke_host_function', source_account: from,
  asset_balance_changes: legs(from, to, amount), ...extra,
});

// expected: exact triage label. candidate: binary ground truth for P/R.
export const GOLDEN_CASES = [
  { name: 'invoke micropayment distinct parties', op: invoke(A, B, '0.0500000'), expected: 'CANDIDATE_AGENT_PAYMENT' },
  { name: 'invoke $5 distinct parties', op: invoke(A, B, '5.0000000'), expected: 'CANDIDATE_AGENT_PAYMENT' },
  { name: 'invoke $25 boundary', op: invoke(A, B, '25.0000000'), expected: 'CANDIDATE_AGENT_PAYMENT' },
  { name: 'invoke sponsored payer differs from source', op: { ...invoke(A, B, '0.1000000'), source_account: C }, expected: 'CANDIDATE_AGENT_PAYMENT' },
  { name: 'invoke testnet issuer', op: { type: 'invoke_host_function', source_account: A, asset_balance_changes: legs(A, B, '0.0100000', TESTNET_ISSUER) }, expected: 'CANDIDATE_AGENT_PAYMENT' },
  { name: 'invoke $500 still candidate shape', op: invoke(A, B, '500.0000000'), expected: 'CANDIDATE_AGENT_PAYMENT' },
  { name: 'invoke self transfer', op: invoke(A, A, '0.0500000'), expected: 'OTHER' },
  { name: 'invoke spoofed USDC issuer', op: { type: 'invoke_host_function', source_account: A, asset_balance_changes: legs(A, B, '0.0500000', SPOOF) }, expected: 'OTHER' },
  { name: 'invoke treasury >$1000', op: invoke(A, B, '5000.0000000'), expected: 'OTHER' },
  { name: 'invoke mint only', op: { type: 'invoke_host_function', source_account: A, asset_balance_changes: legs(A, B, '10.0000000', ISSUER, 'mint') }, expected: 'OTHER' },
  { name: 'invoke burn only', op: { type: 'invoke_host_function', source_account: A, asset_balance_changes: legs(A, B, '10.0000000', ISSUER, 'burn') }, expected: 'OTHER' },
  { name: 'invoke no stablecoin legs', op: { type: 'invoke_host_function', source_account: A, asset_balance_changes: [] }, expected: 'OTHER' },
  { name: 'classic payment distinct', op: { type: 'payment', source_account: A, to: B, asset_code: 'USDC', asset_issuer: ISSUER, amount: '0.0500000' }, expected: 'POSSIBLE_AGENT_PAYMENT' },
  { name: 'classic payment spoofed issuer', op: { type: 'payment', source_account: A, to: B, asset_code: 'USDC', asset_issuer: SPOOF, amount: '0.0500000' }, expected: 'OTHER' },
  { name: 'path payment to self is DEX conversion', op: { type: 'path_payment_strict_receive', source_account: A, to: A, asset_code: 'USDC', asset_issuer: ISSUER, amount: '10.0000000', source_asset_code: 'XLM', source_amount: '90.0000000' }, expected: 'OTHER' },
  { name: 'path payment to other', op: { type: 'path_payment_strict_send', source_account: A, to: B, asset_code: 'USDC', asset_issuer: ISSUER, amount: '2.0000000', source_asset_code: 'USDC', source_asset_issuer: ISSUER, source_amount: '2.0000000' }, expected: 'POSSIBLE_AGENT_PAYMENT' },
  { name: 'claimable balance created', op: { type: 'create_claimable_balance', source_account: A, asset: `USDC:${ISSUER}`, amount: '1.0000000' }, expected: 'POSSIBLE_AGENT_PAYMENT' },
  { name: 'claimable balance spoofed', op: { type: 'create_claimable_balance', source_account: A, asset: `USDC:${SPOOF}`, amount: '1.0000000' }, expected: 'OTHER' },
  { name: 'native XLM payment', op: { type: 'payment', source_account: A, to: B, asset_type: 'native', amount: '10.0000000' }, expected: 'OTHER' },
  { name: 'trustline change', op: { type: 'change_trust', source_account: A, asset_code: 'USDC', asset_issuer: ISSUER }, expected: 'OTHER' },
  { name: 'invoke zero amount legs', op: invoke(A, B, '0.0000000'), expected: 'OTHER' },
  { name: 'invoke garbage amount', op: { type: 'invoke_host_function', source_account: A, asset_balance_changes: [{ asset_code: 'USDC', asset_issuer: ISSUER, amount: 'NaN', from: A, to: B, type: 'transfer' }] }, expected: 'OTHER' },
];

export function evaluateClassifier(cases = GOLDEN_CASES) {
  let tp = 0, fp = 0, fn = 0, tn = 0, exact = 0;
  const failures = [];
  const buckets = new Map();
  for (const c of cases) {
    const r = classifyOp(c.op);
    const predCand = r.label === 'CANDIDATE_AGENT_PAYMENT';
    const trueCand = c.expected === 'CANDIDATE_AGENT_PAYMENT';
    if (predCand && trueCand) tp++; else if (predCand) fp++;
    else if (trueCand) fn++; else tn++;
    if (r.label === c.expected) exact++;
    else failures.push({ name: c.name, expected: c.expected, got: r.label, score: r.score });
    const b = Math.min(90, Math.floor(r.confidencePct / 10) * 10);
    const e = buckets.get(b) || { bucket: `${b}-${b + 10}`, n: 0, candidate: 0 };
    e.n++; if (trueCand) e.candidate++;
    buckets.set(b, e);
  }
  const precision = tp + fp ? tp / (tp + fp) : (cases.length ? 1 : 0);
  const recall = tp + fn ? tp / (tp + fn) : (cases.length ? 1 : 0);
  const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
  return {
    cases: cases.length, tp, fp, fn, tn,
    precision: +precision.toFixed(4), recall: +recall.toFixed(4), f1: +f1.toFixed(4),
    exactLabelAccuracy: cases.length ? +(exact / cases.length).toFixed(4) : 0,
    calibration: [...buckets.values()].sort((a, b) => a.bucket.localeCompare(b.bucket))
      .map((e) => ({ ...e, candidateRate: +(e.candidate / e.n).toFixed(3) })),
    failures,
    scope: 'hand-labeled protocol-shape fixtures; measures triage, not agent intent',
  };
}
