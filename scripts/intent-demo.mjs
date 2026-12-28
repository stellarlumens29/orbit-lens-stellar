// Offline judge demo: intent attestation + counterfactual replay +
// explainable risk + audit chain + pricing model. No network, no keys,
// nothing signed, nothing spent. Run: npm run demo:intent
import { attestIntent, verifyIntentBinding, createNonceRegistry } from '../src/intent.js';
import { auditAppend, auditVerify, checkKeySeparation } from '../src/audit.js';
import { unitEconomics } from '../src/pricing.js';
import { evaluateClassifier } from '../src/evaluate.js';
import { pathToFileURL } from 'node:url';

export function runDemo(now = Date.now()) {
  const agent = 'GAWKHZ5EFZB2FLVW5K3B4B2TCFMPTTBFKEIBVXQGU5B6SNYA453EPYK6';
  const payee = 'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL';
  const out = attestIntent({
    agent, payee, amountUsdc: 0.05, host: 'api.weather.example',
    resource: '/api/paid/weather', nonce: 'demo-nonce-0001', evidenceScore: 92,
  }, { now, payeeSeen: true });
  const nonces = createNonceRegistry();
  const claimed = nonces.claim(agent, out.intent.nonce, out.intent.expiresAt, now);
  const replay = nonces.claim(agent, out.intent.nonce, out.intent.expiresAt, now);
  const drift = verifyIntentBinding(
    { ...out.intent, amountUsdc: 5 }, out.intentId, { now: now + 1000 });
  const chain = [];
  auditAppend(chain, {
    at: new Date(now).toISOString(), kind: 'intent-attestation',
    intentId: out.intentId, decision: out.decision.decision,
  });
  const ev = evaluateClassifier();
  return {
    intentId: out.intentId,
    decision: out.decision,
    risk: { score: out.risk.score, band: out.risk.band, factors: out.risk.factors },
    counterfactual: out.counterfactual.rows.map((r) => ({
      policy: r.name, decision: r.decision, caps: r.caps,
    })),
    smallestFlip: out.counterfactual.smallestFlip,
    nonceClaimedOnce: claimed, nonceReplayAccepted: replay,
    amountDriftAccepted: drift.ok,
    audit: auditVerify(chain),
    keySeparationUndeclared: checkKeySeparation({}).scope,
    pricingExample: unitEconomics({ callsPerDay: 1000, expectedMonthlyLossUsdc: 100 }).monthly,
    classifierEval: {
      cases: ev.cases, f1: ev.f1, exactLabelAccuracy: ev.exactLabelAccuracy,
      wilson95Precision: ev.wilson95.precision, scope: ev.scope,
    },
    honestScope: 'offline simulation only: no USDC moved, hash binding is '
      + 'not a signature, external users claimed: none yet',
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(runDemo(), null, 2));
}
