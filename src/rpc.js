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
  });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message || JSON.stringify(j.error)}`);
  return j.result;
}

function decodeEvent(SDK, ev) {
  const out = { ledger: ev.ledger, at: ev.ledgerClosedAt, txHash: ev.txHash, contractId: ev.contractId };
  try {
    const topics = (ev.topic || []).map((t) => SDK.scValToNative(SDK.xdr.ScVal.fromXDR(t, 'base64')));
    out.event = String(topics[0] ?? 'contract');
    if (topics[1]) out.from = String(topics[1]);
    if (topics[2]) out.to = String(topics[2]);
    const value = SDK.scValToNative(SDK.xdr.ScVal.fromXDR(ev.value, 'base64'));
    if (typeof value === 'bigint' || typeof value === 'number') {
      out.amountUsdc = Number(value) / 10 ** TESTNET.usdcDecimals;
    }
  } catch { out.event = 'contract event (undecoded)'; }
  return out;
}

export async function rpcUsdcEvents({ lookbackLedgers = 400, limit = 8 } = {}) {
  const SDK = await import('@stellar/stellar-sdk');
  const latest = await rpcCall('getLatestLedger');
  if (!Number.isSafeInteger(latest?.sequence)) throw new Error('rpc returned no ledger sequence');
  lookbackLedgers = Math.min(10000, Math.max(1, Math.floor(lookbackLedgers) || 400));
  limit = Math.min(100, Math.max(1, Math.floor(limit) || 8));
  // getEvents pages forward from startLedger; walk the cursor so the rows
  // shown are the newest events in the window, not the oldest.
  let cursor; const all = [];
  for (let page = 0; page < 12; page++) {
    const res = await rpcCall('getEvents', {
      ...(cursor ? {} : { startLedger: Math.max(1, latest.sequence - lookbackLedgers) }),
      filters: [{ type: 'contract', contractIds: [TESTNET.usdcContract] }],
      pagination: { limit: 100, ...(cursor ? { cursor } : {}) },
    });
    all.push(...(res.events || []));
    if (!res.cursor || res.cursor === cursor || (res.events || []).length < 100) break;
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
