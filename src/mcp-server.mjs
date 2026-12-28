// Orbit Lens MCP server: zero-dependency JSON-RPC 2.0 over stdio.
// Decision/read tools only — no tool here signs, spends, or holds
// keys; payment signing stays in the agent's own wallet. Run:
//   ORBIT_GUARD_URL=http://127.0.0.1:4177 node src/mcp-server.mjs
// Optional: ORBIT_BASE_URL (paid endpoint), ORBIT_OPERATOR_TOKEN.
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { OrbitLensClient, MCP_TOOLS } from './client.js';

export function createMcpHandler(client) {
  const ALLOWED_ARGS = {
    orbit_discovery: [], orbit_payment_terms: ['resource'],
    orbit_evaluate_spend: ['agentId', 'host', 'category', 'amountUsdc', 'evidenceScore', 'reserve'],
    orbit_attest_intent: ['intent', 'agentId', 'variants'],
    orbit_pricing: ['callsPerDay', 'priceUsdc'],
  };
  const callTool = async (name, args = {}) => {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      throw Object.assign(new Error('tool arguments must be an object'), { code: -32602 });
    }
    // additionalProperties:false in the advertised schemas is enforced,
    // not decorative: unknown keys never reach the client/server.
    if (Object.hasOwn(ALLOWED_ARGS, name)
      && Object.keys(args).some((k) => !ALLOWED_ARGS[name].includes(k))) {
      throw Object.assign(new Error('unknown tool argument'), { code: -32602 });
    }
    switch (name) {
      case 'orbit_discovery': return (await client.discovery()).body;
      case 'orbit_payment_terms': {
        const t = await client.paymentTerms(args.resource);
        return { status: t.status, paymentRequired: t.paymentRequired, terms: t.body };
      }
      case 'orbit_evaluate_spend': return (await client.evaluateSpend(args)).body;
      case 'orbit_attest_intent': return (await client.attestIntent(
        args.intent || {}, { agentId: args.agentId, variants: args.variants })).body;
      case 'orbit_pricing': return (await client.pricing(args)).body;
      default: throw Object.assign(new Error('unknown tool: ' + name), { code: -32602 });
    }
  };
  return async function handle(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const { id, method, params } = msg;
    const reply = (result) => ({ jsonrpc: '2.0', id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    try {
      // Notifications (no id) never get a response, known or not —
      // checked before initialize so a notification-shaped initialize
      // cannot elicit a reply with an undefined id.
      if (typeof method === 'string' && method.startsWith('notifications/')) return null;
      if (id === undefined || id === null) return null;
      if (method === 'initialize') {
        return reply({
          protocolVersion: typeof params?.protocolVersion === 'string' && params.protocolVersion.length <= 32 ? params.protocolVersion : '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'orbit-lens', version: '1.0.0' },
        });
      }
      if (method === 'ping') return reply({});
      if (method === 'tools/list') return reply({ tools: MCP_TOOLS });
      if (method === 'tools/call') {
        const out = await callTool(params?.name, params?.arguments || {});
        return reply({
          content: [{ type: 'text', text: JSON.stringify(out ?? null) }],
          // MCP structuredContent must be an object.
          structuredContent: out && typeof out === 'object' && !Array.isArray(out) ? out : { result: out ?? null },
          isError: false,
        });
      }
      return fail(-32601, 'method not found: ' + String(method).slice(0, 64));
    } catch (e) {
      return fail(e.code || -32603, String(e.message || e).slice(0, 300));
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const client = new OrbitLensClient({
    baseUrl: process.env.ORBIT_BASE_URL
      || 'https://orbit-lens-paid.shocking-axolotl.workers.dev',
    guardUrl: process.env.ORBIT_GUARD_URL || undefined,
    token: process.env.ORBIT_OPERATOR_TOKEN || undefined,
  });
  const handle = createMcpHandler(client);
  const rl = createInterface({ input: process.stdin });
  // Serialised + bounded: one line at a time (nonce claims and
  // reservations must not reorder), oversized lines are a classified
  // parse error, never unbounded memory.
  let chain = Promise.resolve();
  rl.on('line', (line) => {
    chain = chain.then(async () => {
      if (!line.trim()) return;
      if (line.length > 262144) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null,
          error: { code: -32700, message: 'parse error: line too large' } }) + '\n');
        return;
      }
      let msg;
      try { msg = JSON.parse(line); } catch {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null,
          error: { code: -32700, message: 'parse error' } }) + '\n');
        return;
      }
      const out = await handle(msg);
      if (out) process.stdout.write(JSON.stringify(out) + '\n');
    }).catch(() => { /* handler errors are classified inside handle */ });
  });
}
