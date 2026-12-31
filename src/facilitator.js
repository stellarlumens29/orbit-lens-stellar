// Self-hosted x402 facilitator for Orbit Lens's own paid endpoints.
// Uses the official @x402/stellar ExactStellarScheme facilitator: verify()
// simulates the Soroban transfer and validates auth entries, event shape,
// amount, asset and recipient; settle() submits it on testnet with the
// facilitator account sponsoring fees (testnet by default; mainnet only
// when the caller passes net=MAINNET explicitly). No third-party API key,
// and — unlike the old demo behaviour — a PAYMENT-SIGNATURE header alone
// never unlocks a result: garbage, wrong-amount, wrong-recipient and
// replayed payloads are all rejected before anything is delivered.
import { createHash } from 'node:crypto';
import { loadKeys, ensureKeys, EXPLORER_TX } from './settle.js';
import { TESTNET, NETWORKS } from './stellar.js';
import { createSerialQueue } from './queue.js';
import { validateBoundRecord, fetchBoundRecord, GUARD_CONTRACT_MAINNET } from './bound.js';

// Fallbacks for standalone use (scripts). server.mjs injects its shared
// settle queue and the persistent replay guard from src/state.js, so a
// payload burned before a restart stays burned after it.
const seenPayloads = new Set();
const defaultQueue = createSerialQueue();
const schemePromises = new Map();

async function getScheme(netIn = TESTNET) {
  // Canonicalise by network id only: a caller-supplied net object with
  // a known network but attacker rpc/horizon URLs must never steer
  // verify/settle to a fake facilitator backend.
  const net = NETWORKS[netIn?.network];
  if (!net) throw new Error('unknown network');
  if (!schemePromises.has(net.network)) {
    schemePromises.set(net.network, (async () => {
      const SDK = await import('@stellar/stellar-sdk');
      const keys = await ensureKeys(SDK);
      if (!keys?.facilitator) {
        // Do not cache "not configured" forever: keys created after
        // process start must become usable without a restart.
        schemePromises.delete(net.network);
        return null;
      }
      const { createEd25519Signer } = await import('@x402/stellar');
      const { ExactStellarScheme } = await import('@x402/stellar/exact/facilitator');
      const signer = createEd25519Signer(keys.facilitator.secret, net.network);
      return {
        scheme: new ExactStellarScheme([signer], {
          rpcConfig: { url: net.rpc, horizonUrl: net.horizon },
        }),
        facilitator: keys.facilitator.publicKey,
        merchant: keys.merchant.publicKey,
      };
    })().catch((e) => { schemePromises.delete(net.network); throw e; }));
  }
  return schemePromises.get(net.network);
}

function jsonDepth(v, cap = 32) {
  // Iterative depth check: a deeply nested payload must be rejected
  // before the recursive fingerprint walks it (stack exhaustion).
  const stack = [[v, 0]];
  while (stack.length) {
    const [cur, d] = stack.pop();
    if (d > cap) return d;
    if (cur && typeof cur === 'object') {
      for (const child of Object.values(cur)) stack.push([child, d + 1]);
    }
  }
  return cap;
}
const isPlainObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

// Same rule as the Worker: facilitator reasons are untrusted strings
// (RPC URLs, account ids, secret-shaped material). Only a short plain
// code-like reason is echoed; anything else is classified generic.
export function sanitizeReason(reason, fallback) {
  if (typeof reason !== 'string') return fallback;
  const clean = reason.trim();
  if (!clean || clean.length > 120) return fallback;
  if (!/^[A-Za-z0-9][A-Za-z0-9 _.:/-]*$/.test(clean)) return fallback;
  if (/S[A-Z2-7]{55}/.test(clean) || /[A-Za-z0-9+/=_-]{40,}/.test(clean)) return fallback;
  return clean;
}

export function decodePaymentSignature(header) {
  if (!header || typeof header !== 'string' || header.length > 65536) return null;
  // Strict base64: Buffer.from silently ignores junk characters, so
  // '!!!<valid>' would decode — a malformed header must be malformed.
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(header.trim()) || header.trim().length % 4 === 1) return null;
  try {
    const payload = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
    if (!isPlainObj(payload) || payload.x402Version !== 2
      || !isPlainObj(payload.accepted) || !isPlainObj(payload.payload)) return null;
    if (jsonDepth(payload) > 32) return null;
    return payload;
  } catch { return null; }
}

// Canonical form of a base64 transaction string. The SAME signed XDR
// re-encoded — whitespace/newlines inserted, padding dropped, urlsafe
// alphabet (-_) instead of standard (+/) — must not mint a fresh
// replay fingerprint, so a string with valid base64 shape is decoded
// and re-encoded canonically (standard alphabet, padded, zero
// trailing bits). A string that is NOT valid base64 shape (bad
// alphabet, internal/excess padding, core length % 4 === 1) is
// returned raw and unchanged: fail-safe and distinct, never folded
// into some other payment's fingerprint. worker/src/guard.js
// canonicalTransaction must produce the identical form (atob/btoa
// there, Buffer here); test/run.mjs cross-checks both.
export function canonicalTransaction(tx) {
  if (typeof tx !== 'string') return tx;
  const stripped = tx.replace(/\s+/g, '');
  const m = /^([A-Za-z0-9+/_\-]+)(=*)$/.exec(stripped);
  if (!m) return tx;
  const core = m[1].replace(/-/g, '+').replace(/_/g, '/');
  const pads = m[2].length;
  const rem = core.length % 4;
  // Padding, when present, must be exactly what the core length needs:
  // rem 2 -> '==', rem 3 -> '=', rem 0 -> none; rem 1 can never be a
  // base64 encoding of whole bytes.
  if (rem === 1 || pads > 2 || (pads > 0 && pads !== (4 - rem) % 4)) return tx;
  const padded = core + '='.repeat((4 - rem) % 4);
  const bytes = Buffer.from(padded, 'base64');
  if (bytes.length === 0) return tx;
  return bytes.toString('base64');
}

// Replay fingerprint over the signed auth material ONLY — for Stellar
// exact that is payload.payload.transaction (the signed Soroban auth /
// transaction XDR). Mutable, unbound wrapper fields (resource, accepted
// extras, extensions, key order, base64 re-encoding) must not mint a
// fresh fingerprint for the same signed payment, or replay protection
// is one edited field away from useless. The on-chain auth nonce
// remains the backstop.
export function paymentFingerprint(payload) {
  const inner = isPlainObj(payload?.payload) ? payload.payload : payload;
  const material = typeof inner?.transaction === 'string'
    ? { transaction: canonicalTransaction(inner.transaction) } : inner;
  const canon = (v, depth = 0, ancestors = new Set()) => {
    if (depth > 32) throw new Error('payment payload too deeply nested');
    if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
    if (ancestors.has(v)) throw new Error('payment payload is cyclic');
    ancestors.add(v);
    try {
      return Array.isArray(v)
        ? '[' + v.map((x) => canon(x, depth + 1, ancestors)).join(',') + ']'
        : '{' + Object.keys(v).sort()
          .map((k) => JSON.stringify(k) + ':' + canon(v[k], depth + 1, ancestors)).join(',') + '}';
    } finally { ancestors.delete(v); }
  };
  return createHash('sha256').update(canon(material)).digest('hex');
}

// requirements: the exact accepts[0] terms this server issued for the item.
// opts: { queue, hasReplay, markReplay, getScheme, net } — net defaults to
// testnet; mainnet settlement requires net=MAINNET passed explicitly.
// queue/hasReplay/
// markReplay are injected by server.mjs (shared settle queue + persistent
// replay guard); getScheme is a test seam. Returns {ok:true, payer, txHash,
// explorer, facilitator} or {ok:false, error}.
export async function verifyAndSettle(header, requirements, optsIn = {}) {
  const opts = optsIn && typeof optsIn === 'object' && !Array.isArray(optsIn) ? optsIn : {};
  const net = NETWORKS[(opts.net || TESTNET)?.network];
  if (!net) return { ok: false, error: 'unknown network' };
  const payload = decodePaymentSignature(header);
  if (!payload) return { ok: false, error: 'malformed PAYMENT-SIGNATURE' };
  // The payload must accept exactly the terms we issued — never trust the
  // client's copy for amount/recipient/asset. (Cheap rejects stay outside
  // the queue so garbage never blocks a real settlement.)
  const a = payload.accepted;
  if (!requirements || typeof requirements !== 'object') {
    return { ok: false, error: 'payment requirements missing' };
  }
  if (a.scheme !== requirements.scheme || a.network !== requirements.network
    || String(a.amount) !== String(requirements.amount)
    || a.asset !== requirements.asset || a.payTo !== requirements.payTo
    || ('maxTimeoutSeconds' in a && a.maxTimeoutSeconds !== requirements.maxTimeoutSeconds)
    || ('extra' in a && a.extra !== undefined && !isPlainObj(a.extra))
    || (isPlainObj(a.extra) && 'areFeesSponsored' in a.extra
      && a.extra.areFeesSponsored !== requirements.extra?.areFeesSponsored)) {
    return { ok: false, error: 'payment terms do not match issued requirements' };
  }
  let fingerprint;
  try { fingerprint = paymentFingerprint(payload); } catch {
    return { ok: false, error: 'malformed PAYMENT-SIGNATURE' };
  }
  if ((opts.hasReplay !== undefined && typeof opts.hasReplay !== 'function')
    || (opts.markReplay !== undefined && typeof opts.markReplay !== 'function')
    || (opts.getScheme !== undefined && typeof opts.getScheme !== 'function')
    || (opts.queue !== undefined && typeof opts.queue?.enqueue !== 'function')) {
    return { ok: false, error: 'facilitator unavailable (guard misconfigured)' };
  }
  const bound = opts.bound && typeof opts.bound === 'object' && !Array.isArray(opts.bound)
    ? opts.bound : null;
  if (opts.bound !== undefined && !bound) {
    return { ok: false, error: 'facilitator unavailable (bound guard misconfigured)', code: 'bound_misconfigured' };
  }
  if (bound && (bound.fetchBound !== undefined && typeof bound.fetchBound !== 'function')) {
    return { ok: false, error: 'facilitator unavailable (bound guard misconfigured)', code: 'bound_misconfigured' };
  }
  const hasReplay = opts.hasReplay || ((fp) => seenPayloads.has(fp));
  const markReplay = opts.markReplay || ((fp) => {
    seenPayloads.add(fp);
    if (seenPayloads.size > 10000) seenPayloads.delete(seenPayloads.values().next().value);
  });
  const queue = opts.queue || defaultQueue;

  // Serialised: replay-check -> verify -> mark -> settle is atomic per
  // payment, and the facilitator account sequence never races another
  // settlement (Orbit Guard receipts share this queue in server.mjs).
  try {
    return await queue.enqueue(async () => {
    let replayed;
    try { replayed = hasReplay(fingerprint); } catch {
      return { ok: false, error: 'facilitator unavailable (replay guard failed)' };
    }
    if (replayed) {
      return { ok: false, error: 'payment payload already used (replay)' };
    }
    let ctx;
    try { ctx = await (opts.getScheme || getScheme)(net); } catch {
      return { ok: false, error: 'facilitator unavailable (scheme setup failed)' };
    }
    if (!ctx || typeof ctx.scheme?.verify !== 'function'
      || typeof ctx.scheme?.settle !== 'function') {
      return { ok: false, error: 'facilitator not configured (no local key)' };
    }
    if (!ctx) return { ok: false, error: 'facilitator not configured (no local key)' };

    let verified;
    try {
      verified = await ctx.scheme.verify(payload, requirements);
    } catch (e) {
      return { ok: false, error: 'facilitator verify failed' };
    }
    if (!verified?.isValid) {
      return { ok: false, error: 'facilitator verify failed: ' + sanitizeReason(verified?.invalidReason, 'invalid payment') };
    }
    // Payment-bound enforcement: when required (operator env) or opted
    // into by bound headers, re-read the authorize_bound record from
    // chain and refuse to settle unless payee+amount+asset+expiry+
    // intent match this exact payment and the payer is the bound agent.
    // Runs after verify (payer known) and BEFORE the replay burn, so a
    // rejected bound attempt does not burn the payload: the agent can
    // authorize_bound first, then retry the same signed payment.
    if (bound && (bound.required || bound.nonce !== undefined)) {
      const payer = /^[GC][A-Z2-7]{55}$/.test(String(verified.payer || ''))
        ? verified.payer : null;
      if (!payer) return { ok: false, error: 'bound check failed: payer unknown', code: 'bound_payer_unknown' };
      if (bound.agent && bound.agent !== payer) {
        return { ok: false, error: 'bound agent does not match payment payer', code: 'bound_agent_mismatch' };
      }
      if (bound.nonce === undefined || bound.nonce === null) {
        return { ok: false, error: 'bound record required: send x-orbit-bound-nonce', code: 'bound_missing' };
      }
      let fetched;
      try {
        fetched = bound.fetchBound
          ? await bound.fetchBound({ agent: payer, nonce: bound.nonce })
          : await fetchBoundRecord({
            rpcUrl: net.rpc,
            contractId: bound.contractId || GUARD_CONTRACT_MAINNET,
            agent: payer, nonce: bound.nonce,
            networkPassphrase: net.network === 'stellar:pubnet'
              ? 'Public Global Stellar Network ; September 2015'
              : 'Test SDF Network ; September 2015',
          });
      } catch {
        return { ok: false, error: 'bound record unreadable, refusing to settle', code: 'bound_unreadable' };
      }
      const check = validateBoundRecord(fetched?.record ?? null, {
        payee: requirements.payTo, amount: requirements.amount,
        asset: requirements.asset, intentHash: bound.intentHash ?? null,
        latestLedger: fetched?.latestLedger,
      });
      if (!check.ok) return { ok: false, error: check.error, code: check.code };
    }
    // Burn the payload (persisted by the injected guard) BEFORE settling:
    // a crash or a settle failure must never make it reusable, because the
    // transfer may already have landed. If the burn cannot be persisted,
    // fail closed and do not settle at all.
    try {
      markReplay(fingerprint);
    } catch (e) {
      return { ok: false, error: 'replay guard persistence failed, refusing to settle' };
    }
    let settled;
    try {
      settled = await ctx.scheme.settle(payload, requirements);
    } catch (e) {
      // Payload already burned above: a settle that threw may still
      // have landed, so it must never become reusable.
      return { ok: false, error: 'facilitator settle failed' };
    }
    if (!settled?.success || !/^[0-9a-f]{64}$/.test(String(settled.transaction || ''))) {
      return { ok: false, error: 'facilitator settle failed: ' + sanitizeReason(settled?.errorReason, 'no transaction hash returned') };
    }
    const verifiedPayer = /^[GC][A-Z2-7]{55}$/.test(String(verified.payer || ''))
      ? verified.payer : null;
    const settledPayer = /^[GC][A-Z2-7]{55}$/.test(String(settled.payer || ''))
      ? settled.payer : null;
    if (verifiedPayer && settledPayer && verifiedPayer !== settledPayer) {
      return { ok: false, error: 'facilitator settle failed: payer mismatch' };
    }
    const payerRaw = settledPayer || verifiedPayer;
    return {
      ok: true,
      // Receipt payer is display data: only a well-shaped account id
      // is echoed, never an arbitrary facilitator-supplied string.
      payer: /^[GC][A-Z2-7]{55}$/.test(String(payerRaw || '')) ? payerRaw : null,
      txHash: settled.transaction,
      explorer: net.network === 'stellar:pubnet'
        ? `https://stellar.expert/explorer/public/tx/${settled.transaction}`
        : EXPLORER_TX(settled.transaction),
      facilitator: ctx.facilitator,
      network: net.network,
    };
    });
  } catch (e) {
    // Bounded queue overflow / wait timeout: classified, never a crash
    // and never a settle. The payload was not burned (job never ran, or
    // replay state is unchanged), so the client may retry.
    if (e?.code === 'queue_full' || e?.code === 'queue_timeout') {
      return { ok: false, error: 'settle queue ' + (e.code === 'queue_full' ? 'full' : 'timeout') + ', retry later', code: e.code };
    }
    // Internal guard/queue failures are classified, never raw-thrown
    // into a server 500 that echoes paths or stack detail.
    return { ok: false, error: 'facilitator unavailable (internal guard failure)' };
  }
}

export function facilitatorReady() {
  const keys = loadKeys();
  return Boolean(keys?.facilitator);
}
