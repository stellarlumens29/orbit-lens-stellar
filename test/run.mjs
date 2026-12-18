import assert from 'node:assert';
import {evaluate,DEFAULT_POLICY} from '../src/policy.js';
import {classifyOp,aggregate} from '../src/classify.js';
assert.equal(evaluate(DEFAULT_POLICY,0,{host:'api.weather.example',category:'data',amountUsdc:0.05}).decision,'ALLOW');
assert.equal(evaluate(DEFAULT_POLICY,0,{host:'evil.example',category:'data',amountUsdc:0.05}).decision,'DENY');
assert.equal(evaluate(DEFAULT_POLICY,0,{host:'api.translate.example',category:'ai',amountUsdc:0.35}).decision,'NEEDS_APPROVAL');
assert.equal(evaluate(DEFAULT_POLICY,4.99,{host:'api.weather.example',category:'data',amountUsdc:0.05}).decision,'DENY');
const op={type:'invoke_host_function',asset_balance_changes:[{asset_code:'USDC',amount:'0.0500000'}]};
assert.equal(classifyOp(op).label,'LIKELY_AGENT_PAYMENT');
assert.equal(classifyOp({type:'create_account'}).label,'OTHER');
assert.equal(aggregate([op,op]).likely,2);
console.log('all tests passed');
// Official operation shapes: path payment + claimable balance classification.
assert.equal(classifyOp({type:'path_payment_strict_receive',asset_code:'USDC',amount:'0.2500000',source_asset_code:'XLM',source_amount:'1.1'}).label,'LIKELY_AGENT_PAYMENT');
assert.equal(classifyOp({type:'create_claimable_balance',asset:'USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',amount:'0.5000000'}).label,'LIKELY_AGENT_PAYMENT');
assert.equal(classifyOp({type:'claim_claimable_balance'}).score,1);
// x402 v2 terms: exact scheme, CAIP-2 network, SEP-41 USDC contract, base units.
import {paymentRequired,paymentRequiredHeader,TESTNET} from '../src/stellar.js';
const terms=paymentRequired({resource:'/api/paid/weather',description:'Weather nowcast',amountUsdc:0.05,payTo:'GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL'});
assert.equal(terms.x402Version,2);
assert.equal(terms.accepts[0].scheme,'exact');
assert.equal(terms.accepts[0].network,'stellar:testnet');
assert.equal(terms.accepts[0].amount,'500000');
assert.equal(terms.accepts[0].asset,TESTNET.usdcContract);
assert.deepEqual(JSON.parse(Buffer.from(paymentRequiredHeader(terms),'base64').toString()),terms);
console.log('official-docs integration tests passed');
