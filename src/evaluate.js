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
  // Adversarial batch (audit layer 2): parser junk, issuer/network
  // confusion, boundary amounts, unnamed parties.
  { name: 'invoke negative amount', op: invoke(A, B, '-5.0000000'), expected: 'OTHER' },
  { name: 'invoke amount junk suffix', op: invoke(A, B, '0.05evil'), expected: 'OTHER' },
  { name: 'invoke lowercase usdc code verified issuer', op: { type: 'invoke_host_function', source_account: A, asset_balance_changes: [{ asset_code: 'usdc', asset_issuer: ISSUER, amount: '0.0500000', from: A, to: B, type: 'transfer' }] }, expected: 'CANDIDATE_AGENT_PAYMENT' },
  { name: 'invoke EURC unverified issuer', op: { type: 'invoke_host_function', source_account: A, asset_balance_changes: [{ asset_code: 'EURC', asset_issuer: SPOOF, amount: '0.0500000', from: A, to: B, type: 'transfer' }] }, expected: 'OTHER' },
  { name: 'invoke exactly $1000 boundary', op: invoke(A, B, '1000.0000000'), expected: 'CANDIDATE_AGENT_PAYMENT' },
  { name: 'invoke just over $1000 treasury', op: invoke(A, B, '1000.0000001'), expected: 'OTHER' },
  { name: 'classic dust payment', op: { type: 'payment', source_account: A, to: B, asset_code: 'USDC', asset_issuer: ISSUER, amount: '0.0000001' }, expected: 'POSSIBLE_AGENT_PAYMENT' },
  { name: 'classic self payment', op: { type: 'payment', source_account: A, to: A, asset_code: 'USDC', asset_issuer: ISSUER, amount: '1.0000000' }, expected: 'OTHER' },
  { name: 'invoke mint plus transfer legs', op: { type: 'invoke_host_function', source_account: A, asset_balance_changes: [...legs(A, B, '0.0500000'), ...legs(A, B, '0.0500000', ISSUER, 'mint')] }, expected: 'CANDIDATE_AGENT_PAYMENT' },
  { name: 'invoke unnamed parties not candidate', op: { type: 'invoke_host_function', source_account: A, asset_balance_changes: [{ asset_code: 'USDC', asset_issuer: ISSUER, amount: '0.0500000', type: 'transfer' }] }, expected: 'POSSIBLE_AGENT_PAYMENT' },
  { name: 'testnet issuer on mainnet is spoof', network: 'mainnet', op: { type: 'invoke_host_function', source_account: A, asset_balance_changes: legs(A, B, '0.0500000', TESTNET_ISSUER) }, expected: 'OTHER' },
  { name: 'mainnet issuer on testnet is spoof', network: 'testnet', op: invoke(A, B, '0.0500000'), expected: 'OTHER' },
];

// Wilson score interval (95%): with only a handful of positive fixtures
// a perfect point estimate is weak evidence, so every headline rate
// ships with its interval instead of letting "F1 1.0" imply certainty.
export function wilson95(k, n) {
  if (!Number.isInteger(k) || !Number.isInteger(n) || n <= 0 || k < 0 || k > n) return null;
  const z = 1.959964, p = k / n, d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return { k, n, low: +Math.max(0, (c - m) / d).toFixed(4), high: +Math.min(1, (c + m) / d).toFixed(4) };
}

export const EVAL_F1_GATE = 0.95;

export function evaluateClassifier(casesIn = GOLDEN_CASES) {
  const cases = (Array.isArray(casesIn) ? casesIn : [])
    .filter((c) => c && typeof c === 'object' && typeof c.expected === 'string');
  let tp = 0, fp = 0, fn = 0, tn = 0, exact = 0;
  const failures = [];
  const buckets = new Map();
  // Full per-label confusion (expected -> predicted): the binary
  // candidate triage numbers alone hide POSSIBLE vs OTHER swaps.
  const confusion = Object.create(null);
  for (const c of cases) {
    const r = classifyOp(c.op, c.network || null);
    const predCand = r.label === 'CANDIDATE_AGENT_PAYMENT';
    const trueCand = c.expected === 'CANDIDATE_AGENT_PAYMENT';
    if (predCand && trueCand) tp++; else if (predCand) fp++;
    else if (trueCand) fn++; else tn++;
    if (r.label === c.expected) exact++;
    else failures.push({ name: c.name, expected: c.expected, got: r.label, score: r.score });
    if (!Object.hasOwn(confusion, c.expected)) confusion[c.expected] = Object.create(null);
    confusion[c.expected][r.label] = (confusion[c.expected][r.label] || 0) + 1;
    const b = Math.min(90, Math.floor(r.confidencePct / 10) * 10);
    const e = buckets.get(b) || { bucket: `${b}-${b + 10}`, n: 0, candidate: 0 };
    e.n++; if (trueCand) e.candidate++;
    buckets.set(b, e);
  }
  const precision = tp + fp ? tp / (tp + fp) : 0;
  const recall = tp + fn ? tp / (tp + fn) : 0;
  const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
  return {
    cases: cases.length,
    positives: tp + fn, negatives: tn + fp,
    tp, fp, fn, tn,
    precision: +precision.toFixed(4), recall: +recall.toFixed(4), f1: +f1.toFixed(4),
    exactLabelAccuracy: cases.length ? +(exact / cases.length).toFixed(4) : 0,
    exactLabel: { correct: exact, cases: cases.length },
    // Denominators + uncertainty: precision is tp/(tp+fp), recall is
    // tp/(tp+fn); on the golden set both denominators are single-digit.
    wilson95: {
      precision: wilson95(tp, tp + fp),
      recall: wilson95(tp, tp + fn),
      exactLabelAccuracy: wilson95(exact, cases.length),
    },
    confusion,
    calibration: [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([, e]) => e)
      .map((e) => ({ ...e, candidateRate: +(e.candidate / e.n).toFixed(3) })),
    calibrationNote: 'buckets with n<5 are anecdotes, not calibration evidence; empty buckets omitted',
    gate: { f1Min: EVAL_F1_GATE,
      pass: cases.length > 0 && tp + fn > 0 && tn + fp > 0
        && f1 >= EVAL_F1_GATE && failures.length === 0 },
    failures,
    scope: 'synthetic hand-labeled protocol-shape fixtures (same-author labels); measures triage shape, not agent intent and not field accuracy on mainnet traffic',
    reproduce: 'npm run eval  (offline, deterministic; exit 1 below the F1 gate)',
  };
}
