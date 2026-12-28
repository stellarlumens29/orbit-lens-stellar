// Live Soroban RPC reads (official testnet endpoint, JSON-RPC 2.0):
// getLatestLedger + getEvents filtered to the testnet USDC SEP-41 contract,
// decoding transfer topics/amounts with the official Stellar SDK XDR types.
// Docs: https://developers.stellar.org/docs/data/apis/rpc
import { TESTNET } from './stellar.js';

async function rpcCall(method, params = {}) {
  const r = await fetch(TESTNET.rpc, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(15000),
    redirect: 'error',
  });
  const text = await r.text();
  if (text.length > 2 * 1024 * 1024) throw new Error(`${method}: rpc response too large`);
  let j = null;
  try { j = JSON.parse(text); } catch { /* classified below */ }
  if (!r.ok) throw new Error(`${method}: rpc http ${r.status}`);
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error(`${method}: rpc returned malformed JSON`);
  if (j.error) {
    const msg = typeof j.error?.message === 'string'
      ? j.error.message.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 160) : 'rpc error';
    throw new Error(`${method}: ${msg}`);
  }
  return j.result;
}

function decodeEvent(SDK, evIn) {
  const ev = evIn && typeof evIn === 'object' ? evIn : {};
  const out = { ledger: Number.isSafeInteger(ev.ledger) ? ev.ledger : null,
    at: typeof ev.ledgerClosedAt === 'string' ? ev.ledgerClosedAt.slice(0, 64) : null,
    txHash: /^[0-9a-f]{64}$/.test(ev.txHash || '') ? ev.txHash : null,
    contractId: /^[GC][A-Z2-7]{55}$/.test(ev.contractId || '') ? ev.contractId : null };
  try {
    const topics = (Array.isArray(ev.topic) ? ev.topic.slice(0, 8) : [])
      .map((t) => SDK.scValToNative(SDK.xdr.ScVal.fromXDR(t, 'base64')));
    out.event = String(topics[0] ?? 'contract');
    if (topics[1]) out.from = String(topics[1]);
    if (topics[2]) out.to = String(topics[2]);
    const value = SDK.scValToNative(SDK.xdr.ScVal.fromXDR(ev.value, 'base64'));
    if (typeof value === 'bigint') {
      out.amountUsdc = value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(value) / 10 ** TESTNET.usdcDecimals : null;
    } else if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      out.amountUsdc = value / 10 ** TESTNET.usdcDecimals;
    }
  } catch { out.event = 'contract event (undecoded)'; }
  return out;
}

export async function rpcUsdcEvents(opts = {}) {
  let { lookbackLedgers = 400, limit = 8 } = opts && typeof opts === 'object' ? opts : {};
  const SDK = await import('@stellar/stellar-sdk');
  const latest = await rpcCall('getLatestLedger');
  if (!Number.isSafeInteger(latest?.sequence)) throw new Error('rpc returned no ledger sequence');
  lookbackLedgers = Number.isFinite(lookbackLedgers)
    ? Math.min(10000, Math.max(1, Math.floor(lookbackLedgers))) : 400;
  limit = Number.isFinite(limit) ? Math.min(100, Math.max(1, Math.floor(limit))) : 8;
  // getEvents pages forward from startLedger; walk the cursor so the rows
  // shown are the newest events in the window, not the oldest.
  let cursor; const all = [];
  for (let page = 0; page < 12; page++) {
    const res = await rpcCall('getEvents', {
      ...(cursor ? {} : { startLedger: Math.max(1, latest.sequence - lookbackLedgers) }),
      filters: [{ type: 'contract', contractIds: [TESTNET.usdcContract] }],
      pagination: { limit: 100, ...(cursor ? { cursor } : {}) },
    });
    const events = Array.isArray(res?.events) ? res.events.slice(0, 100) : [];
    all.push(...events);
    if (typeof res?.cursor !== 'string' || !res.cursor || res.cursor === cursor
      || res.cursor.length > 512 || events.length < 100) break;
    cursor = res.cursor;
  }
  const res = { events: all.slice(-limit) };
  return {
    live: true,
    network: TESTNET.network,
    rpc: TESTNET.rpc,
    latestLedger: latest.sequence,
    protocolVersion: latest.protocolVersion,
    contract: TESTNET.usdcContract,
    events: (res.events || []).map((ev) => decodeEvent(SDK, ev)),
  };
}
