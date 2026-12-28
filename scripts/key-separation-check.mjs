#!/usr/bin/env node
// Dry-run key-separation check from declared PUBLIC keys only.
// No secrets, no network, no signing, no deploy. A secret-shaped
// value in a pubkey env var is refused without echoing it.
// Exit 0 only when facilitator/contractAdmin/merchant are declared
// valid and every declared role (incl. agent/deployer) is distinct.
import { keyRotationPlan } from '../src/audit.js';

const ENV = {
  facilitator: 'ORBIT_FACILITATOR_PUBKEY',
  contractAdmin: 'ORBIT_CONTRACT_ADMIN_PUBKEY',
  deployer: 'ORBIT_DEPLOYER_PUBKEY',
  merchant: 'ORBIT_MERCHANT_PUBKEY',
  agent: 'ORBIT_AGENT_PUBKEY',
};
const roles = {};
for (const [role, name] of Object.entries(ENV)) {
  const v = (process.env[name] || '').trim();
  if (!v) continue;
  if (/^S[A-Z2-7]{55}$/.test(v)) {
    console.error(JSON.stringify({ ok: false, error: name + ' holds a secret-shaped value; declare the G public key only' }));
    process.exit(2);
  }
  roles[role] = v;
}
const plan = keyRotationPlan(roles);
console.log(JSON.stringify({ ok: plan.provenSeparate, ...plan }, null, 2));
process.exit(plan.provenSeparate ? 0 : 1);
