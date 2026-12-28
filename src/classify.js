// Agent-payment triage classifier v3 for Stellar Horizon operations.
//
// v2 scored any issuer-verified stablecoin movement as "likely agent
// payment". Auditing the live index showed why that was too weak: most
// LIKELY rows were path payments back to the sender (DEX conversions)
// and classic payments, neither of which can settle x402 exact or MPP
// charge — both protocols settle as a Soroban SAC transfer(from,to,
// amount) invocation. v3 therefore treats Horizon rows as triage only:
//
//   CANDIDATE_AGENT_PAYMENT  invokeHostFunction moving issuer-verified
//                            stablecoin between distinct parties; worth
//                            envelope evidence grading (src/evidence.js)
//   POSSIBLE_AGENT_PAYMENT   classic/path/claimable stablecoin payment
//                            to a distinct party (real payment, wrong
//                            shape for x402/MPP charge)
//   OTHER                    everything else, including counter-evidence
//                            shapes: self-transfers, path conversions
//                            back to sender, spoofed stablecoin codes,
//                            mint/burn-only legs, treasury moves
//
// A CANDIDATE is not a verdict. The evidence grader decodes the
// transaction envelope and either promotes it to
// VERIFIED_PROTOCOL_SHAPE / STRONG_SAC_TRANSFER or demotes it to
// COUNTEREVIDENCE (swap/trade/deposit functions and friends).
export const KNOWN_STABLE_ISSUERS = {
  USDC: [
    'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
    'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
  ],
};
// Issuer verification is network-specific: the testnet USDC issuer
// account on mainnet (or vice versa) is a different, unverified issuer
// and its "USDC" must not read as issuer-verified there.
export const KNOWN_STABLE_ISSUERS_BY_NETWORK = {
  mainnet: { USDC: ['GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'] },
  testnet: { USDC: ['GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5'] },
};
const STABLE_CODES = ['USDC', 'EURC', 'USDT0', 'USDE', 'MGUSD', 'YLDS', 'PYUSD'];
const code = (c) => (typeof c === 'string' ? c : '').toUpperCase();
const isStableCode = (c) => STABLE_CODES.includes(code(c));
const isKnownStable = (c, issuer, network = null) => {
  // Unknown network = no issuer is verified there (fail closed);
  // only an explicit null (network-agnostic triage) uses both.
  const table = network === null ? KNOWN_STABLE_ISSUERS
    : Object.hasOwn(KNOWN_STABLE_ISSUERS_BY_NETWORK, network)
      ? KNOWN_STABLE_ISSUERS_BY_NETWORK[network] : {};
  return (table[code(c)] || []).includes(typeof issuer === 'string' ? issuer : '');
};
// Strict Horizon decimal: parseFloat('0.05evil') === 0.05 and
// parseFloat('-5') abs() would mint a positive amount from junk.
export const parseAmount = (a) => {
  if (typeof a === 'number') {
    return Number.isFinite(a) && a > 0 && a <= 1e12
      && Math.abs(a * 1e7 - Math.round(a * 1e7)) < 1e-6 ? a : 0;
  }
  if (typeof a !== 'string' || !/^\d{1,15}(\.\d{1,7})?$/.test(a.trim())) return 0;
  const v = Number(a.trim());
  return Number.isFinite(v) && v > 0 && v <= 1e12 ? v : 0;
};
const safeOp = (op) => (op && typeof op === 'object' && !Array.isArray(op) ? op : {});
const safeChanges = (op) => (Array.isArray(op.asset_balance_changes)
  ? op.asset_balance_changes.slice(0, 512)
    .filter((c) => c && typeof c === 'object' && !Array.isArray(c)) : []);
const ACCOUNT_RE = /^[GC][A-Z2-7]{55}$/;

function assetParts(asset) {
  const [c, issuer] = String(asset || '').split(':');
  return { code: c, issuer };
}

export function extractParties(opIn, network = null) {
  const op = safeOp(opIn);
  const changes = safeChanges(op);
  // Mint/burn/clawback legs name no payer->payee payment.
  const known = changes.filter((c) => isKnownStable(c.asset_code, c.asset_issuer, network)
    && (!c.type || c.type === 'transfer'));
  let payer = null; let payee = null; let amount = null;
  // Prefer one direct leg naming both parties: picking the largest
  // debit and a same-amount credit from a multi-leg swap invents a
  // payer->payee pair that never paid each other.
  for (const c of known) {
    const amt = parseAmount(c.amount);
    if (amt > 0 && ACCOUNT_RE.test(c.from || '') && ACCOUNT_RE.test(c.to || '')
      && c.from !== c.to && (amount === null || amt > amount)) {
      payer = c.from; payee = c.to; amount = amt;
    }
  }
  if (!payer) {
    // Horizon splits a SAC transfer into a from-only debit leg and a
    // to-only credit leg. Pair them only when the pairing is unique:
    // exactly one debit leg and one credit leg at the same amount.
    // Ambiguous multi-leg swaps get no invented payer->payee pair.
    const debits = known.filter((c) => parseAmount(c.amount) > 0
      && ACCOUNT_RE.test(c.from || '') && !ACCOUNT_RE.test(c.to || ''));
    const credits = known.filter((c) => parseAmount(c.amount) > 0
      && ACCOUNT_RE.test(c.to || '') && !ACCOUNT_RE.test(c.from || ''));
    if (debits.length === 1 && credits.length === 1
      && Math.abs(parseAmount(debits[0].amount) - parseAmount(credits[0].amount)) < 1e-9
      && debits[0].from !== credits[0].to) {
      payer = debits[0].from; payee = credits[0].to;
      amount = parseAmount(debits[0].amount);
    } else {
      for (const c of debits) {
        const amt = parseAmount(c.amount);
        if (amount === null || amt > amount) { payer = c.from; amount = amt; }
      }
    }
  }
  if (op.type === 'payment' || (typeof op.type === 'string' && op.type.startsWith('path_payment'))) {
    const classicPayer = ACCOUNT_RE.test(op.source_account || '') ? op.source_account : null;
    const classicPayee = ACCOUNT_RE.test(op.to || '') ? op.to : null;
    // Classic fields win only when they do not contradict a direct
    // stablecoin leg; a contradictory leg means the classic amount
    // moved a different asset/party pair.
    if (!payer || payer === classicPayer) payer = payer || classicPayer;
    if (classicPayee && (!payee || payee === classicPayee)) payee = classicPayee;
    else if (classicPayee && payee !== classicPayee) { payer = classicPayer; payee = classicPayee; amount = parseAmount(op.amount) || amount; }
  }
  return { payer, payee, amount };
}

export function classifyOp(opIn, network = null) {
  const op = { ...safeOp(opIn) }; // never mutate the caller's op
  if (typeof op.type !== 'string') op.type = 'unknown';
  const reasons = [];
  const counterevidence = [];
  const changes = safeChanges(op);
  const knownAll = changes.filter((c) => isKnownStable(c.asset_code, c.asset_issuer, network));
  // Amounts/parties/self-leg logic uses transfer legs only: a mint
  // leg beside a small transfer must not inflate amountUsdc or
  // manufacture distinct parties.
  const knownChanges = knownAll.filter((c) => !c.type || c.type === 'transfer');
  const codeOnlyChanges = changes.filter(
    (c) => isStableCode(c.asset_code) && !isKnownStable(c.asset_code, c.asset_issuer, network),
  );
  const classicKnown = [];
  const classicCodeOnly = [];
  const pushClassic = (c, issuer, amount) => {
    if (isKnownStable(c, issuer, network)) classicKnown.push(amount);
    else if (isStableCode(c)) classicCodeOnly.push(amount);
  };
  if (op.type === 'payment') pushClassic(op.asset_code, op.asset_issuer, op.amount);
  if (op.type === 'path_payment_strict_receive' || op.type === 'path_payment_strict_send') {
    // Destination asset is what the payee receives. Source-asset-only
    // stablecoin (converted away) is not a stablecoin payment amount.
    pushClassic(op.asset_code, op.asset_issuer, op.amount);
  }
  if (op.type === 'create_claimable_balance') {
    const a = assetParts(op.asset);
    pushClassic(a.code, a.issuer, op.amount);
  }
  const knownAmounts = [...knownChanges.map((c) => c.amount), ...classicKnown]
    .map(parseAmount).filter((a) => a > 0);
  const codeOnlyAmounts = [...codeOnlyChanges.map((c) => c.amount), ...classicCodeOnly]
    .map(parseAmount).filter((a) => a > 0);
  const maxOf = (xs) => xs.reduce((a, b) => Math.max(a, b), 0);
  const amt = knownAmounts.length ? maxOf(knownAmounts)
    : codeOnlyAmounts.length ? maxOf(codeOnlyAmounts) : 0;
  const totalKnown = knownAmounts.reduce((a, b) => a + b, 0);
  const { payer, payee } = extractParties(op, network);
  const source = ACCOUNT_RE.test(op.source_account || '') ? op.source_account : null;
  const done = (label, score, evidenceTier) => ({
    score, maxScore: 10, label, evidenceTier,
    confidence: label === 'CANDIDATE_AGENT_PAYMENT' ? 'candidate'
      : label === 'POSSIBLE_AGENT_PAYMENT' ? 'possible' : 'low',
    confidencePct: score * 10, signalStrength: score * 10,
    reasons, counterevidence, amountUsdc: amt || null, payer, payee,
  });

  if (!knownAmounts.length) {
    if (codeOnlyAmounts.length) {
      counterevidence.push('stablecoin code moved but issuer unverified (spoofable)');
    }
    // Mint/burn/clawback-only issuer-verified movement is positive
    // counter-evidence, not a neutral OTHER.
    const mintBurnOnlyEarly = knownAll.length > 0
      && knownAll.every((c) => c.type === 'mint' || c.type === 'burn' || c.type === 'clawback');
    if (mintBurnOnlyEarly) {
      counterevidence.push('mint/burn legs only, no payer-to-payee transfer');
      return done('OTHER', 1, 'COUNTEREVIDENCE');
    }
    return done('OTHER', codeOnlyAmounts.length ? 1 : 0, 'OTHER');
  }
  reasons.push('issuer-verified stablecoin moved');
  // Self-transfer legs: extractParties deliberately never returns
  // payer === payee, so check the raw legs — an invoke whose only
  // stablecoin movement is from an account back to itself (swap
  // round-trip, rebalancing) is counter-evidence, not a candidate.
  // (Caught by the golden-fixture eval harness, src/evaluate.js.)
  const selfLeg = knownChanges.some((c) => c.from && c.from === c.to);
  const distinctLeg = knownChanges.some((c) => c.from && c.to && c.from !== c.to
    && ACCOUNT_RE.test(c.from) && ACCOUNT_RE.test(c.to));
  if ((selfLeg && !distinctLeg) || (op.type === 'payment' && op.to && op.to === source)) {
    counterevidence.push('self-transfer / path conversion back to sender');
    return done('OTHER', 1, 'COUNTEREVIDENCE');
  }
  if (payer && payee && payer === payee) {
    counterevidence.push('self-transfer / path conversion back to sender');
    return done('OTHER', 1, 'COUNTEREVIDENCE');
  }
  if (op.type?.startsWith('path_payment') && op.to && op.to === source) {
    counterevidence.push('path payment to self is a DEX conversion, not a payment');
    return done('OTHER', 1, 'COUNTEREVIDENCE');
  }
  const mintBurnOnly = knownAll.length > 0
    && knownAll.every((c) => c.type === 'mint' || c.type === 'burn' || c.type === 'clawback');
  if (mintBurnOnly) {
    counterevidence.push('mint/burn legs only, no payer-to-payee transfer');
    return done('OTHER', 1, 'COUNTEREVIDENCE');
  }
  if (amt > 1000 || totalKnown > 1000) {
    counterevidence.push('treasury-size move > $1000 (not agent-like)');
    return done('OTHER', 2, 'COUNTEREVIDENCE');
  }
  if (op.type === 'invoke_host_function') {
    let score = 5;
    reasons.push('Soroban invoke moving issuer-verified stablecoin — envelope evidence required');
    if (payer && payee) { score += 2; reasons.push('distinct payer and payee in balance legs'); }
    if (payer && source && payer !== source) {
      score += 1; reasons.push('payer differs from tx source (sponsored-settlement hint)');
    }
    if (amt <= 1) { score += 2; reasons.push('micropayment <= $1'); }
    else if (amt <= 25) { score += 1; reasons.push('small payment <= $25'); }
    score = Math.min(10, score);
    // A candidate needs distinct payer AND payee in the legs: an invoke
    // moving stablecoin with no identifiable parties (missing/truncated
    // balance changes) is POSSIBLE at best, never envelope-graded as a
    // payment between parties we cannot name.
    const candidate = score >= 6 && payer && payee && payer !== payee;
    if (!candidate && score >= 6) {
      counterevidence.push('invoke legs do not name distinct payer and payee');
    }
    return done(candidate ? 'CANDIDATE_AGENT_PAYMENT' : 'POSSIBLE_AGENT_PAYMENT',
      score, candidate ? 'CANDIDATE' : 'POSSIBLE');
  }
  let score = 4;
  if (op.type === 'payment') reasons.push('classic stablecoin payment (not a SAC transfer invocation)');
  else if (op.type?.startsWith('path_payment')) reasons.push('path payment via DEX (not a SAC transfer invocation)');
  else if (op.type === 'create_claimable_balance') reasons.push('claimable balance created (not a SAC transfer invocation)');
  else if (op.type === 'claim_claimable_balance') reasons.push('claimable balance claimed');
  else reasons.push(op.type + ' moving stablecoin');
  if (payer && payee) score += 1;
  if (amt <= 1) score += 1;
  return done('POSSIBLE_AGENT_PAYMENT', Math.min(6, score), 'POSSIBLE');
}

export function aggregate(opsIn, network = null) {
  const ops = Array.isArray(opsIn) ? opsIn.filter((o) => o && typeof o === 'object') : [];
  const byType = Object.create(null); const byLabel = Object.create(null); const byTier = Object.create(null);
  let candidate = 0; let possible = 0;
  const candidateAmounts = [];
  const payers = new Set(); const payees = new Set();
  for (const op of ops) {
    const t = typeof op.type === 'string' ? op.type.slice(0, 48) : 'unknown';
    byType[t] = (byType[t] || 0) + 1;
    const c = classifyOp(op, network);
    byLabel[c.label] = (byLabel[c.label] || 0) + 1;
    byTier[c.evidenceTier] = (byTier[c.evidenceTier] || 0) + 1;
    if (c.label === 'CANDIDATE_AGENT_PAYMENT') {
      candidate++;
      if (c.amountUsdc) candidateAmounts.push(c.amountUsdc);
      if (c.payer) payers.add(c.payer);
      if (c.payee) payees.add(c.payee);
    }
    if (c.label === 'POSSIBLE_AGENT_PAYMENT') possible++;
  }
  const sorted = [...candidateAmounts].sort((a, b) => a - b);
  const quantile = (q) => {
    if (!sorted.length) return null;
    const pos = (sorted.length - 1) * q;
    const lo = Math.floor(pos); const hi = Math.ceil(pos);
    return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  };
  const median = quantile(0.5);
  const volume = +candidateAmounts.reduce((a, b) => a + b, 0).toFixed(6);
  return {
    total: ops.length, byType, byLabel, byTier,
    candidate, possible, likely: candidate,
    usdcVolume: volume, candidateVolumeUsdc: volume,
    medianLikelyUsdc: median === null ? null : +median.toFixed(6),
    medianCandidateUsdc: median === null ? null : +median.toFixed(6),
    p25LikelyUsdc: sorted.length ? +quantile(0.25).toFixed(6) : null,
    p75LikelyUsdc: sorted.length ? +quantile(0.75).toFixed(6) : null,
    p95LikelyUsdc: sorted.length ? +quantile(0.95).toFixed(6) : null,
    minLikelyUsdc: sorted.length ? +sorted[0].toFixed(6) : null,
    maxLikelyUsdc: sorted.length ? +sorted[sorted.length - 1].toFixed(6) : null,
    uniquePayers: payers.size, uniquePayees: payees.size,
  };
}
