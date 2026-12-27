// Example: an agent builder integrating Orbit Lens in ~30 lines.
// The client never holds keys and never signs: it reads discovery,
// probes 402 terms for YOUR x402 signer, and asks Orbit Guard for a
// spend decision before your wallet pays. Nothing here spends funds.
//
// Run against a local operator server:  npm start   (another terminal)
// then:  node examples/agent-integration.mjs
import { OrbitLensClient, mcpManifest } from '../src/client.js';

const client = new OrbitLensClient({
  // Public paid endpoint (live, mainnet): discovery + 402 terms.
  baseUrl: 'https://orbit-lens-paid.shocking-axolotl.workers.dev',
  // Your Orbit Guard operator server (self-hosted, pushed in this repo):
  guardUrl: process.env.ORBIT_GUARD_URL || 'http://127.0.0.1:4177',
  token: process.env.ORBIT_TOKEN || null, // operator token, if set
});

// 1. What does the paid endpoint charge, and to whom? (Discovery +
//    OpenAPI live since the 27 Dec 2026 worker redeploy, verified 200;
//    re-check read-only with: node scripts/judge-smoke.mjs)
console.log('discovery:', (await client.discovery()).body);

// 2. Unpaid probe -> 402 terms for your own x402 exact signer.
const terms = await client.paymentTerms();
console.log('402 status:', terms.status, 'terms header present:', Boolean(terms.paymentRequired));

// 3. Before paying, ask the guard (dry-run; reserve=true records budget).
console.log('guard:', (await client.evaluateSpend({
  host: 'api.weather.example', category: 'data', amountUsdc: 0.05, evidenceScore: 92,
})).body);

// 4. Bind the exact intent you are about to pay; any field drift after
//    attestation fails verifyIntentBinding before settlement.
console.log('intent:', (await client.attestIntent({
  agent: 'GAWKHZ5EFZB2FLVW5K3B4B2TCFMPTTBFKEIBVXQGU5B6SNYA453EPYK6', payee: 'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL',
  amountUsdc: 0.05, host: 'api.weather.example',
  resource: '/api/paid/weather', nonce: 'example-' + Date.now(),
  evidenceScore: 92,
})).body?.decision);

// 5. Unit economics + MCP tools for agent frameworks.
console.log('pricing:', (await client.pricing({ callsPerDay: 1000 })).body?.monthly);
console.log('mcp tools:', mcpManifest().tools.map((t) => t.name));
