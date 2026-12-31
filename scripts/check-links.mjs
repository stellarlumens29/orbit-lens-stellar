#!/usr/bin/env node
// Judge link checker: every URL a judge is sent to must resolve, and the
// dead v15 demo must never come back. Usage:
//   node scripts/check-links.mjs           # live HEAD/GET check
//   node scripts/check-links.mjs --offline # source-only assertions
// Expected live output: one "OK <status> <url>" line per unique URL and
// a final "check-links: N/N OK" line; exit 1 on any failure.
import { readFileSync } from 'node:fs';

const FILES = ['README.md', 'JUDGE-DOSSIER.md', 'public/index.html', 'docs/index.html'];
const DEAD = '95CmLMSA_fw';
const DEMO = 'https://youtu.be/9x4sND7yZzg';
let fail = 0;
const urls = new Set();
for (const f of FILES) {
  const text = readFileSync(new URL('../' + f, import.meta.url), 'utf8');
  if (text.includes(DEAD)) { console.log(`FAIL dead v15 demo link in ${f}`); fail++; }
  if (!text.includes(DEMO)) { console.log(`FAIL v16 demo link missing in ${f}`); fail++; }
  for (const m of text.matchAll(/https?:\/\/[^\s)"'<>`\[\]]+/g)) {
    const u=m[0].split(/[][`]/)[0].replace(/[.,;]+$/, ''); if(!/localhost|w3\.org|sorobanrpc\.com$/.test(u)) urls.add(u);
  }
}
if (process.argv.includes('--offline')) {
  console.log(fail ? 'check-links: FAIL' : `check-links: offline OK (${urls.size} urls, v16 present, v15 absent)`);
  process.exit(fail ? 1 : 0);
}
let ok = 0;
for (const url of [...urls].sort()) {
  try {
    let r = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(15000) });
    if (r.status === 405 || r.status === 403) {
      r = await fetch(url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(15000) });
    }
    // 402 is the paid endpoint answering correctly unpaid.
    if (r.status < 400 || r.status === 402) { console.log(`OK ${r.status} ${url}`); ok++; }
    else { console.log(`FAIL ${r.status} ${url}`); fail++; }
  } catch (e) {
    try {
      const r = await fetch(url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(20000) });
      if (r.status < 400 || r.status === 402) { console.log(`OK ${r.status} ${url} (retry)`); ok++; continue; }
    } catch { /* fall through */ }
    console.log(`FAIL ${String(e?.cause?.code || e?.message || e).slice(0, 60)} ${url}`); fail++;
  }
}
console.log(`check-links: ${ok}/${urls.size} OK`);
process.exit(fail ? 1 : 0);
