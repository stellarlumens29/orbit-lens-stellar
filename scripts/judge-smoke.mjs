#!/usr/bin/env node
// Judge smoke: read-only, no keys, nothing spent. Checks the live
// unpaid 402 terms and reports discovery-manifest status honestly
// (404 = code not deployed yet, never claimed live).
const base = process.env.ORBIT_ENDPOINT || 'https://orbit-lens-paid.shocking-axolotl.workers.dev';
const paid = await fetch(base + '/api/paid/orbit-snapshot');
console.log(`paid-unpaid status=${paid.status} expected=402`);
if (paid.status !== 402) process.exit(1);
const body = await paid.json();
const accept = body.accepts?.[0] || {};
console.log(`terms network=${accept.network} amount=${accept.amount} scheme=${accept.scheme}`);
if (accept.network !== 'stellar:pubnet' || accept.scheme !== 'exact') process.exit(1);
const disc = await fetch(base + '/.well-known/x402');
console.log(`discovery status=${disc.status} ${disc.status === 200 ? 'live' : 'not-deployed-yet'}`);
console.log('JUDGE-SMOKE ok read-only no-spend');
