// Official Stellar constants + documentation links (developers.stellar.org).
// Testnet is the server default; mainnet settlement runs only through the
// explicit script (scripts/usdc-mainnet-settle.mjs) under a hard budget.
export const DOCS = {
  operations: 'https://developers.stellar.org/docs/learn/fundamentals/transactions/list-of-operations',
  horizon: 'https://developers.stellar.org/docs/data/apis/horizon',
  claimableBalances: 'https://developers.stellar.org/docs/data/apis/horizon/api-reference/resources/claimablebalances',
  rpc: 'https://developers.stellar.org/docs/data/apis/rpc',
  x402: 'https://developers.stellar.org/docs/build/agentic-payments/x402',
  x402Facilitator: 'https://developers.stellar.org/docs/build/agentic-payments/x402/built-on-stellar',
  sdk: 'https://developers.stellar.org/docs/tools/sdks/client-sdks',
  brandPolicy: 'https://stellar.org/brand-policy',
  brandResources: 'https://stellar.org/brand-resources',
};

export const TESTNET = {
  network: 'stellar:testnet',
  horizon: 'https://horizon-testnet.stellar.org',
  rpc: 'https://soroban-testnet.stellar.org',
  // Testnet USDC from the official x402 docs (SEP-41 contract + classic issuer).
  usdcIssuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
  usdcContract: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
  usdcDecimals: 7,
  // Built on Stellar (OpenZeppelin) x402 facilitator, testnet.
  facilitator: 'https://channels.openzeppelin.com/x402/testnet',
};

export const MAINNET = {
  network: 'stellar:pubnet',
  horizon: 'https://horizon.stellar.org',
  // Public Soroban RPC (mainnet has no SDF-hosted endpoint; @x402/stellar
  // requires an explicit rpcUrl for pubnet). Health-checked 26 Dec 2026.
  rpc: 'https://mainnet.sorobanrpc.com',
  // Circle USDC on Stellar mainnet, verified 26 Dec 2026 against Circle's
  // USDC contract-address docs and the official Stellar x402 docs:
  // issuer GA5Z...KZVN, SEP-41 SAC CCW67...MI75.
  usdcIssuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
  usdcContract: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
  usdcDecimals: 7,
  // Self-hosted facilitator only on mainnet; no third-party facilitator.
  facilitator: null,
};

export const NETWORKS = { [TESTNET.network]: TESTNET, [MAINNET.network]: MAINNET };

function isValidStrKeyLocal(key) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0; let value = 0; const bytes = [];
  for (const ch of key) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) return false;
    value = (value << 5) | idx; bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  if (bytes.length !== 35 || ![48, 16].includes(bytes[0])) return false;
  let crc = 0;
  for (const b of bytes.slice(0, 33)) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
    crc &= 0xffff;
  }
  return bytes[33] === (crc & 0xff) && bytes[34] === ((crc >> 8) & 0xff);
}

// x402 v2 PaymentRequired object for the `exact` scheme on Stellar,
// following the official Stellar x402 docs: terms travel base64-encoded in
// the PAYMENT-REQUIRED response header, asset is the SEP-41 USDC contract,
// amount is in base units (7 decimals), network is the CAIP-2 id.
// Defaults to testnet; pass net=MAINNET explicitly for pubnet terms.
export function paymentRequired(opts = {}) {
  const { resource, description, amountUsdc, payTo, net: netIn = TESTNET } =
    opts && typeof opts === 'object' ? opts : {};
  // Canonical network by id only (a spoofed net object must not swap
  // the asset contract/decimals under a known network name), exact
  // 7-decimal amount (rounding 1e-8 to 0 base units would issue
  // free terms; rounding 0.12345678 would charge a different price
  // than the catalog states), and a well-shaped payee.
  const net = NETWORKS[netIn?.network];
  if (!net) throw new Error('paymentRequired unknown network');
  const amt = amountUsdc;
  if (typeof amt !== 'number' || !Number.isFinite(amt) || amt <= 0 || amt > 1_000_000
    || Math.abs(amt * 1e7 - Math.round(amt * 1e7)) > 1e-6
    || Math.round(amt * 1e7) < 1) {
    throw new Error('paymentRequired amountUsdc must be a positive 7-decimal number');
  }
  if (typeof payTo !== 'string' || !/^[GC][A-Z2-7]{55}$/.test(payTo)) {
    throw new Error('paymentRequired payTo must be a Stellar account');
  }
  // Checksum validation without a circular import: evidence.js is the
  // strkey authority; dynamic check via a local CRC16 implementation.
  if (!isValidStrKeyLocal(payTo)) {
    throw new Error('paymentRequired payTo checksum is invalid');
  }
  if (typeof resource !== 'string' || !resource || resource.length > 2048
    || /[\u0000-\u0020\u007f]/.test(resource)) {
    throw new Error('paymentRequired resource must be a bounded URL/path string');
  }
  if (description !== undefined && (typeof description !== 'string'
    || description.length > 512 || /[\u0000-\u001f\u007f]/.test(description))) {
    throw new Error('paymentRequired description must be a bounded string');
  }
  return {
    x402Version: 2,
    resource: { url: resource, description, mimeType: 'application/json' },
    accepts: [{
      scheme: 'exact',
      network: net.network,
      amount: String(Math.round(amt * 10 ** net.usdcDecimals)),
      asset: net.usdcContract,
      payTo,
      maxTimeoutSeconds: 120,
      extra: { areFeesSponsored: true, ...(net.facilitator ? { facilitator: net.facilitator } : {}) },
    }],
  };
}

export function paymentRequiredHeader(terms) {
  return Buffer.from(JSON.stringify(terms), 'utf8').toString('base64');
}
