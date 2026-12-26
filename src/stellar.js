// Official Stellar constants + documentation links (developers.stellar.org).
// Testnet only for settlement. No mainnet keys, no real funds anywhere here.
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

// x402 v2 PaymentRequired object for the `exact` scheme on Stellar testnet,
// following the official Stellar x402 docs: terms travel base64-encoded in
// the PAYMENT-REQUIRED response header, asset is the SEP-41 USDC contract,
// amount is in base units (7 decimals), network is the CAIP-2 id.
export function paymentRequired({ resource, description, amountUsdc, payTo }) {
  const amt = Number(amountUsdc);
  if (!Number.isFinite(amt) || amt <= 0 || amt > 1_000_000) {
    throw new Error('paymentRequired amountUsdc must be a positive number');
  }
  return {
    x402Version: 2,
    resource: { url: resource, description, mimeType: 'application/json' },
    accepts: [{
      scheme: 'exact',
      network: TESTNET.network,
      amount: String(Math.round(amt * 10 ** TESTNET.usdcDecimals)),
      asset: TESTNET.usdcContract,
      payTo,
      maxTimeoutSeconds: 120,
      extra: { areFeesSponsored: true, facilitator: TESTNET.facilitator },
    }],
  };
}

export function paymentRequiredHeader(terms) {
  return Buffer.from(JSON.stringify(terms), 'utf8').toString('base64');
}
