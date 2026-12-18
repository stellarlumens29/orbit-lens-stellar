#!/usr/bin/env node
// One-command real testnet settlement: policy gate -> pay -> anchor receipt.
// Usage: npm run settle
import { DEFAULT_POLICY, evaluate, receiptHash } from '../src/policy.js';
import { settleReceipt } from '../src/settle.js';

const item = { host: 'api.weather.example', category: 'data', amountUsdc: 0.05, label: 'Weather nowcast' };
const verdict = evaluate(DEFAULT_POLICY, 0, item);
const rec = { at: new Date().toISOString(), api: item.label, host: item.host, amountUsdc: item.amountUsdc, decision: verdict.decision, reasons: verdict.reasons };
rec.receipt = receiptHash(rec);
console.log('policy verdict:', verdict.decision, verdict.reasons.join(', '), 'receipt:', rec.receipt);
if (verdict.decision !== 'ALLOW') { console.error('blocked by policy, not settling'); process.exit(1); }
const proof = await settleReceipt({ receipt: rec.receipt, amountXlm: '0.05', label: item.label });
console.log('settled on stellar:testnet');
console.log('tx hash :', proof.txHash);
console.log('explorer:', proof.explorer);
console.log('agent   :', proof.agent);
console.log('merchant:', proof.merchant);
console.log('memo    :', proof.memo, '| amount:', proof.amountXlm, 'XLM (testnet)');
