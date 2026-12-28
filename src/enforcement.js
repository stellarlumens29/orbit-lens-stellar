// On-chain enforcement model: Orbit Guard as co-signer.
// Agent master key weight 1, guard signer weight 1, medium threshold 2.
// A payment (medium threshold operation) signed by the agent alone is
// rejected by the network itself (tx_bad_auth) — policy denial is not a
// UI suggestion, the ledger enforces it. Guard co-signs only ALLOW /
// human-APPROVED decisions, with the receipt hash anchored in the memo.
export const ENFORCEMENT = { masterWeight: 1, guardWeight: 1, lowThreshold: 1, medThreshold: 2, highThreshold: 2 };

export function canSettle(opts = {}) {
  const { agentSigned, guardSigned } = opts && typeof opts === 'object' ? opts : {};
  const weight = (agentSigned === true ? ENFORCEMENT.masterWeight : 0)
    + (guardSigned === true ? ENFORCEMENT.guardWeight : 0);
  return weight >= ENFORCEMENT.medThreshold;
}

export function guardDecision(policyDecision) {
  // Guard co-signs only allowed or human-approved payments. DENY and
  // unapproved NEEDS_APPROVAL never receive the second signature.
  return policyDecision === 'ALLOW' || policyDecision === 'APPROVED';
}
