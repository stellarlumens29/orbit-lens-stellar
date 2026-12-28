// Orbit Lens MCP server: zero-dependency JSON-RPC 2.0 over stdio.
// Decision/read tools only — no tool here signs, spends, or holds
// keys; payment signing stays in the agent's own wallet. Run:
//   ORBIT_GUARD_URL=http://127.0.0.1:4177 node src/mcp-server.mjs
// Optional: ORBIT_BASE_URL (paid endpoint), ORBIT_OPERATOR_TOKEN.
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
        const toolError = Boolean(out && typeof out === 'object' && !Array.isArray(out)
          && typeof out.error === 'string' && out.error);
        return reply({
          content: [{ type: 'text', text: JSON.stringify(out ?? null) }],
          // MCP structuredContent must be an object.
          structuredContent: out && typeof out === 'object' && !Array.isArray(out) ? out : { result: out ?? null },
          isError: toolError,
        });
      }
      return fail(-32601, 'method not found: ' + String(method).slice(0, 64));
    } catch (e) {
      const code = Number.isInteger(e?.code) ? e.code : -32603;
      const message = String(e?.message || 'internal error')
        .replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 300);
      return fail(code, message);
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
  // Bounded stdin splitter: readline buffers a whole line before any
  // length check, so one huge line could OOM the process before it is
  // rejected. Cap bytes while streaming, cap queued lines, and treat
  // stdout EPIPE as a clean shutdown.
  const MAX_LINE = 262144;
  const MAX_QUEUE = 32;
  let buffer = Buffer.alloc(0);
  let discarding = false;
  let queued = 0;
  let chain = Promise.resolve();
  const write = (obj) => {
    try { process.stdout.write(JSON.stringify(obj) + '\n'); } catch { process.exit(0); }
  };
  process.stdout.on('error', (e) => { if (e?.code === 'EPIPE') process.exit(0); });
  const enqueueLine = (line) => {
    if (queued >= MAX_QUEUE) {
      write({ jsonrpc: '2.0', id: null,
        error: { code: -32603, message: 'server busy: too many queued requests' } });
      return;
    }
    queued++;
    chain = chain.then(async () => {
      try {
        if (!line.trim()) return;
        let msg;
        try { msg = JSON.parse(line); } catch {
          write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
          return;
        }
        const out = await handle(msg);
        if (out) write(out);
      } finally { queued--; }
    }).catch(() => { /* handler errors are classified inside handle */ });
  };
  process.stdin.on('data', (chunk) => {
    let data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    while (data.length) {
      if (discarding) {
        const nl = data.indexOf(0x0a);
        if (nl === -1) return;
        discarding = false;
        data = data.subarray(nl + 1);
        continue;
      }
      const nl = data.indexOf(0x0a);
      const take = nl === -1 ? data : data.subarray(0, nl);
      if (buffer.length + take.length > MAX_LINE) {
        buffer = Buffer.alloc(0);
        write({ jsonrpc: '2.0', id: null,
          error: { code: -32700, message: 'parse error: line too large' } });
        if (nl === -1) { discarding = true; return; }
        data = data.subarray(nl + 1);
        continue;
      }
      buffer = Buffer.concat([buffer, take]);
      if (nl === -1) return;
      const line = buffer.toString('utf8');
      buffer = Buffer.alloc(0);
      enqueueLine(line);
      data = data.subarray(nl + 1);
    }
  });
  process.stdin.on('end', () => {
    if (buffer.length && !discarding) enqueueLine(buffer.toString('utf8'));
    buffer = Buffer.alloc(0);
  });
}
