// Prints classifier golden-fixture evaluation as JSON. Exit 1 if F1
// regresses below the gate, so CI/manual runs catch classifier damage.
import { evaluateClassifier } from '../src/evaluate.js';
const r = evaluateClassifier();
console.log(JSON.stringify(r, null, 2));
if (!r.gate.pass || r.f1 < 0.95 || r.failures.length) process.exit(1);
