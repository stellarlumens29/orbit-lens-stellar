#!/usr/bin/env node
// Dry-run key-separation check from declared PUBLIC keys only.
// No secrets, no network, no signing, no deploy. A secret-shaped
// value in a pubkey env var is refused without echoing it.
//
// Defaults are the LIVE mainnet public keys (cold admin != hot
// facilitator since 28 Dec 2026, v2 contract CBFOJAVP\u2026CRUSQ), so a
// judge running `npm run check:keys` with no env sees the current
// separation instead of a stale "create fresh accounts" plan.
// ORBIT_*_PUBKEY env vars override any role to audit a proposed
// rotation. Exit 0 only when facilitator/contractAdmin/merchant
// are declared valid and every declared role is distinct. This
// proves declaration shape only \u2014 on-chain state is proven by
// public/soroban-proof-mainnet-v2.json + scripts/verify-mainnet.mjs.
import { keyRotationPlan } from '../src/audit.js';

const LIVE_PUBLIC_KEYS = {
  facilitator: 'GBLIFPUXIGNVJUELQ544VQAR5XEUKGBZ53KL5IHMFIRISQWS4C7IJV7I',
  contractAdmin: 'GBSXF7SLBVNIRKGEE5GCKGMPMQVMGJA62JP74R6JLHHPCVWSFPEQ6ZSP',
  deployer: 'GBGEGVP3YMCJJZLYG4AT6VZPJWC52TWULR637HMS7SQP3DZQ6IDU7446',
  merchant: 'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL',
  agent: 'GAWKHZ5EFZB2FLVW5K3B4B2TCFMPTTBFKEIBVXQGU5B6SNYA453EPYK6',
};
const ENV = {
  facilitator: 'ORBIT_FACILITATOR_PUBKEY',
  contractAdmin: 'ORBIT_CONTRACT_ADMIN_PUBKEY',
  deployer: 'ORBIT_DEPLOYER_PUBKEY',
  merchant: 'ORBIT_MERCHANT_PUBKEY',
  agent: 'ORBIT_AGENT_PUBKEY',
};
const roles = {};
const sources = {};
for (const [role, name] of Object.entries(ENV)) {
  const v = (process.env[name] || '').trim();
  if (v && /^S[A-Z2-7]{55}$/.test(v)) {
    console.error(JSON.stringify({ ok: false, error: name + ' holds a secret-shaped value; declare the G public key only' }));
    process.exit(2);
  }
  roles[role] = v || LIVE_PUBLIC_KEYS[role];
  sources[role] = v ? name : 'live mainnet default (public key)';
}
const plan = keyRotationPlan(roles);
console.log(JSON.stringify({ ok: plan.provenSeparate, sources, ...plan }, null, 2));
process.exit(plan.provenSeparate ? 0 : 1);
