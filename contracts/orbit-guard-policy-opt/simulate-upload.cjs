// Simulate uploadContractWasm on mainnet RPC. No sign, no submit, no spend.
const fs = require('fs');
const sdk = require('/home/hatch/workspace/stellar-hacks-full-orbit/node_modules/@stellar/stellar-sdk');

async function main() {
  const wasmPath = process.argv[2];
  const wasm = fs.readFileSync(wasmPath);
  const server = new sdk.rpc.Server('https://mainnet.sorobanrpc.com');
  // SDF public account, only used as simulation source (never signed)
  const sourceId = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';
  const account = await server.getAccount(sourceId);
  const tx = new sdk.TransactionBuilder(account, {
    fee: '100',
    networkPassphrase: sdk.Networks.PUBLIC,
  })
    .addOperation(sdk.Operation.uploadContractWasm({ wasm }))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  console.log(JSON.stringify({
    wasmBytes: wasm.length,
    minResourceFeeStroops: sim.minResourceFee ?? null,
    minResourceFeeXLM: sim.minResourceFee ? Number(sim.minResourceFee) / 1e7 : null,
    error: sim.error ?? null,
    latestLedger: sim.latestLedger ?? null,
    cost: sim.cost ?? null,
    simKeys: Object.keys(sim),
  }, null, 2));
}
main().catch(e => { console.error('ERR', e.message); process.exit(1); });
