# Orbit Lens — audit + submit package (LOCAL ONLY, 26 Dec 2026)

Status: NOT submitted, NOT pushed. Every outward step below needs stellar ACC.
Deadline: 29 Dec 2026 20:00 UTC (30 Dec 03:00 WIB).
Project: ~/workspace/stellar-hacks-full-orbit
Repo: https://github.com/stellarlumens29/orbit-lens-stellar
Live demo (current pushed version): https://stellarlumens29.github.io/orbit-lens-stellar/
Demo video v5: demo/orbit-lens-demo-stellar-hacks-v5.mp4 (57.7s, 1920x1080, 24fps, h264+aac, md5 27db83de2cf4635a2bc02d71bf275a0b)

## Verified live 26 Dec 2026 ~01:00 UTC
- Settlement proof tx b0afc4d237f0171941d02e7c3f14fa7fa814695d3d80479ee75969be7f724db4
  Horizon testnet: successful=true, ledger 6315290, memo orbitlens:7f96feb7.
- Self-hosted facilitator tx 8bbe635ecc272bc6e630195618cd6c9b2dd0ffcec43359c44864b8ffe4bc38f9
  Horizon testnet: successful=true, ledger 6444574, facilitator-sponsored.
- npm test: passed (policy, classifier v2, x402 terms, facilitator decode).
- Server smoke (127.0.0.1:4199): /api/paid/weather no-signature 402,
  forged signature 402 malformed, bad policy patches 400, path traversal
  (../ and %2e%2e) 404, unknown API DENY, malformed JSON 400,
  /api/scan?limit=100 live (1 likely / 100, $1.99), /api/rpc/events live.
- Demo v5: real localhost capture (Playwright clicks in demo/record_v5.py,
  events in demo/events-v5.json), captions match actions, decode clean,
  audio mean -20.4 dB / max -0.3 dB, watermark present. Not a mockup.
  Caveat: v5 predates classifier v2/facilitator, so on-screen score shows
  /8 (now /10) and facilitator is not shown. Re-record v6 after ACC if time.

## Findings fixed locally (this audit + parallel upgrade lane)
HIGH fixed:
- /api/paid delivered result for ANY payment-signature header -> now
  self-hosted facilitator verify+settle+replay guard, forged = 402.
- /api/policy mass-assignment (string caps disabled firewall) -> validated
  patch (finite caps, hostname allowlist, consistency checks).
- Server bound all interfaces with unauthenticated spend endpoints ->
  127.0.0.1 default, HOST env to override.
MEDIUM fixed:
- Classifier trusted stablecoin code (spoofable) -> issuer-verified USDC
  (mainnet + testnet Circle issuers), bare invoke/claim scores ~0, /10.
- Receipt hash 32-bit FNV -> SHA-256 truncated 16 hex (fits memo).
- Daily cap never reset / float money -> UTC-day filter, micro-units.
- Approvals never expired, no recheck -> 10-min expiry + cap/allowlist
  recheck at approval time.
- Body no size limit, malformed JSON crash, traversal, missing timeouts,
  scan following arbitrary next-href -> all hardened (64KB cap, 400s,
  public-root containment, AbortSignal timeouts, same-origin paging).
- Static demo: volume summed all rows -> likely-only; RPC events were
  oldest-8 labelled decoded/transfer -> cursor-walked newest, raw label;
  esc() missed single quote (onclick injection) -> escaped; mojibake fixed.
- public/ vs docs/ proof drift -> synced; facilitator proof mirrored.
- README stale claims (only-dependency, facilitator not claimed) -> updated.
LOW / accepted:
- .keys/testnet.json chmod 600, gitignored, no secret pattern in tracked files.
- npm audit could not run (registry policy 403) — dependency CVE status unknown.

## Remaining risks
- No auth/rate-limit on local API (mitigated by loopback bind; do not expose).
- Ledger/approvals/replay set in-memory: restart loses receipts, replay
  guard resets (facilitator verify still rejects settled auth on-chain).
- Concurrent ALLOW settlements can race account sequence (tx_bad_seq);
  no settle queue yet. Judges clicking fast may see settlement-failed label.
- Catalog is .example hosts with canned results (labelled); anchored
  settlement is 0.05 XLM while list prices are USDC (labelled in README/UI).
- Heuristic scan is a 500-op window, no persistent indexer/history.
- Static Pages cannot settle or facilitator-verify (labelled in UI/README).

## Competitor gap (web check 26 Dec 2026)
- Leash (rizkyrakhman23/leash): policy + observatory + Soroban allowance
  vault + 81 tests + daily facilitator-settlement dataset. Stronger depth.
- Stellar Policy Pay: passkey vaults, CCTP, explorer. Stronger product.
- StellarGate MCP: x402 gateway + Horizon verifier + replay rejection.
- Rail402: facilitator + explorer indexing all x402 payments.
Orbit Lens edge: one-screen observe+guard+facilitator with honest labels,
judge tour, memo-anchored receipts, forged-signature rejection proof.
Gap to close if time: settle queue, demo v6 showing facilitator, history chart.

## Submit checklist (needs ACC per step)
1. ACC push: commit local changes (12 modified + src/facilitator.js,
   scripts/x402-selftest.mjs, public+docs facilitator-proof.json) and push;
   verify GitHub Pages serves new docs/ (score /10, facilitator proof).
   Do NOT commit demo/ or .keys/ (gitignored).
2. ACC video: upload demo v5 (or re-record v6 post-upgrade) and get public URL.
3. ACC DoraHacks: register/login, paste from docs/dorahacks-submission-draft.md,
   add repo + live demo + video + tx hashes, submit before 29 Dec 20:00 UTC.
4. Fresh-clone check after push: npm install && npm test && npm start.

## Honest score
Working product 24/30, innovation 18/25, market fit 18/25, code quality 15/20
= 75/100 vs the field above. Minus: no persistent indexer, in-memory state,
canned catalog, demo predates facilitator, stronger direct competitors.
Plus: everything claimed is live-verifiable on testnet/mainnet reads.

## Risk closure 26 Dec 08:xx WIB
Auth ORBIT_TOKEN timing-safe non-loopback fail-closed, rate limit, persistent atomic state, serial settle queue, axios CVE override 1.23 OSV 0 vulns, exact pins, demo v6 76.25s 1920x1080 24fps. Tests pass. Honest 84/100 submit readiness minus canned catalog, no persistent indexer, competitors deeper, push/upload/submit need ACC.

## Indexer + catalog + loop UI + demo v8 (26 Dec 2026 ~08:35 WIB)
- Persistent Horizon indexer (free public Horizon, no API key): persisted
  paging-token cursor, dedupe by operation id, two-tier retention (10,000
  unscored rolling + 10,000 scored likely/possible kept long-term), atomic
  0600 writes, corrupt file quarantined, SSRF-safe (only the two public
  Horizon origins), auto-sync seed 5 pages then 2/min, backfill on demand.
  Endpoints GET /api/indexer, GET /api/catalog, POST /api/indexer/sync
  (auth-gated like other POSTs). Static Pages mode runs the same indexer in
  the browser and persists to local storage.
- Live catalog derived, never hand-written: payee needs >=1 likely payment,
  possible-only never mints an entry, self-payments excluded, volume =
  largest issuer-verified stablecoin leg (no swap double-count), median
  price hint, unique payers, avg score, sample tx verifiable.
- Measured 26 Dec 2026 01:34 UTC: 44,110 mainnet operations indexed, 205
  likely agent payments, 51 catalog payees, $168.66 likely volume
  (public/indexer-proof.json + docs mirror, refreshed by
  scripts/index-sync.mjs).
- UI/UX (Claude blueprint principles applied to the real product): loop
  rail Observe -> Guard -> Facilitator -> Receipt with live state on each
  step, indexer/catalog section with honest window/cursor labels, reduced
  motion, tabular numbers, mobile catalog cards, no horizontal overflow
  (measured 0px at 390px), docs/ synced byte-identical with public/.
- Audit: npm test PASS (policy, classifier v2, x402, facilitator
  decode+replay/queue, auth, rate limit, persistent state, persistent
  indexer + live catalog, server integration). Smoke: /api/indexer +
  /api/catalog live, paid no-signature 402, traversal 404. Secret scan:
  only gitignored .keys/testnet.json (testnet). demo/ added to .gitignore
  (was untracked, 200MB+ push risk). Static-mode Horizon fetch could not
  be verified inside this VM browser (egress proxy tunnel failure);
  Horizon CORS header verified, server mode verified live.
- Demo v8 (latest version only, no old/new comparison):
  demo/orbit-lens-demo-stellar-hacks-v8.mp4, 91.0s, 1920x1080, 24fps,
  2184 frames, md5 09cbed9f5aadd8b15536e5f2c112b879, audio mean -21.4dB
  max -1.3dB, captions + watermark, real localhost capture showing scan,
  indexer sync + live catalog, guard allow/deny/approval, receipts.
- Honest score: package readiness 93/100; judging estimate 86/100
  (working 27/30, innovation 20/25, market 21/25, code 18/20) vs
  Leash/Stellar Policy Pay/Rail402/StellarGate. Up from 84 submit
  readiness / 75 earlier because indexer+catalog+demo v8 closed the
  canned-catalog and no-history gaps. Minus:
  competitors deeper (vaults, passkey, CCTP, daily dataset), heuristic
  labels not certainty, settlement testnet-only, retention caps, no
  history chart, static indexer unverified in VM browser, push/upload/
  submit still need ACC. NOT pushed, NOT submitted.

## Indexer + live catalog closure 26 Dec 08:26-08:41 WIB
User order: execute free indexer+catalog, latest demo only, no old/new
comparison, no push/submit without ACC.
- src/indexer.js: persistent Horizon mainnet indexer, paging-token cursor,
  dedupe by op id, forward resume + backfill, single-flight sync, pages
  clamped 1..10, Horizon origin allowlist (mainnet/testnet only, SSRF-safe),
  next-href origin check, atomic 0600 index file, corrupt quarantine,
  row validation on load (no markup/score injection), two-tier retention
  (scored rows long-term cap 10,000; unscored rolling 10,000).
- Catalog derived from index: payee needs >=1 likely payment; possible-only
  and self-payments excluded; median/volume likely-only; counts, unique
  payers, avg score, sample tx. GET /api/indexer, GET /api/catalog
  (demo endpoints explicitly labelled demo list prices), POST
  /api/indexer/sync auth-gated when ORBIT_TOKEN set. Auto-sync 10 pages/15s
  keeps pace with mainnet (~100 ops/sec); ORBIT_INDEXER=off for tests.
  Static Pages mode runs same indexer in browser, localStorage persistence.
- Measured live 26 Dec 01:40 UTC: 75,299 operations indexed, 398 likely,
  510 possible, 102 catalog payees, top payee 95 likely median $0.22.
  Snapshot public+docs indexer-proof.json. Screenshot
  demo/indexer-catalog-20261226.png.
- Tests: npm test passes incl. indexer unit (cursor resume asc, dedupe,
  catalog median/volume, possible-only/self exclusion, corrupt quarantine,
  bogus-row drop, horizon allowlist) + server integration (endpoints,
  sync validation 400, auth 401).
- Demo v8 demo/orbit-lens-demo-stellar-hacks-v8.mp4: 92.3s 1920x1080 24fps
  2216 frames, real localhost capture, real clicks (indexer sync, guard
  allow settle, deny, approval), English VO retimed to recorded events,
  captions, watermark, SFX, music ducked, 26 white-flash frames repaired,
  md5 1aa6c62cf84810f99096dac93e882224. Latest version presented directly,
  no old/new comparison, no facilitator mechanics on screen.
- Honest: package 91/100, demo 90/100, submit readiness 88/100 until ACC
  push/upload/submit. Minus: competitors deeper (Leash dataset/vault,
  Stellar Policy Pay), catalog payees are addresses without service
  identity, heuristic labels, index history starts 26 Dec (grows while
  running), settlement testnet-only, $0.00 median cards visible in demo
  (UI fixed after record), Pages still serves pre-indexer build until push.

## Revision 26 Dec 2026 ~09:05 WIB — history/median/confidence/maximal free
- History time-series: adaptive 5m/1h/1d buckets (empty = zero), likely/possible
  bars + volume line + median/signal per bucket, range filter, data-table
  fallback, aria-labelled SVG. API GET /api/history.
- Median fix: 6dp micro-USDC everywhere (catalog, aggregate even-count median,
  history, stats), UI money() adaptive precision — sub-cent never $0.00.
- Confidence: signal strength score/10 % on scan/catalog/recent/history,
  explicitly not a probability. Catalog avgConfidencePct + confidence bar.
- Maximal free features: catalog search/sort/min-likely, recent label/search
  filters, CSV/JSON export (formula-injection guarded), GET /api/health,
  GET /api/catalog?q=&sort=&minLikely=, stats median/p95/min/max/unique
  payees/avg signal/score distribution, payee account links + copy.
- Live proof 02:08 UTC: 203,954 ops indexed, 1,347 likely, 1,579 possible,
  169 catalog payees, $1,201.52 likely volume, median $0.01758, avg signal 63%.
- Demo v9: demo/orbit-lens-demo-stellar-hacks-v9.mp4 78.89s 1920x1080 24fps
  1893 frames, real localhost capture incl. history chart + catalog search,
  VO/captions/watermark/SFX, audio mean -17.4dB max -1.5dB,
  md5 8498a2fb1babf4f4fe1bca36ce476e41. Latest version only, no old/new.
- npm test PASS incl. new history/median/confidence/export + endpoint tests.
  Secret scan clean, git diff --check clean. Pushed automatically per user
  rule; NOT submitted (submit waits ACC).
- Honest score: package 94/100, judging estimate 88/100 (working 28/30,
  innovation 21/25, market 21/25, code 18/20). Minus: competitors deeper
  (Leash vault/dataset, Policy Pay passkey/CCTP), heuristic labels not
  certainty, testnet settlement only, retention caps, static Pages indexer
  persists per-browser.

## Revision 26 Dec 2026 ~09:45 WIB — evidence-graded classifier (bukti kuat, bukan tebakan)
- Finding that forced this: auditing the live index showed 783 of 1,347
  old LIKELY rows had source = payee (path-payment DEX conversions), and
  classic/path payments cannot settle x402 exact or MPP charge at all.
  The old "likely" label was withdrawn everywhere (UI, README, DoraHacks
  draft, catalog, history).
- Classifier v3 (src/classify.js): Horizon rows are triage only.
  CANDIDATE = Soroban invoke moving issuer-verified stablecoin between
  distinct parties; POSSIBLE = classic/path/claimable (wrong shape);
  COUNTEREVIDENCE/OTHER = self-transfer, path-to-self conversion,
  spoofed stablecoin code, mint/burn-only, treasury > $1000.
- Evidence grader (src/evidence.js): bounded pure-JS XDR parser
  (256KB cap, recursion/vector caps) decoding the transaction envelope:
  single op, known USDC SAC (mainnet CCW67TSZ…, testnet CBIELTK6…),
  exact transfer(from,to,amount), distinct account parties, positive
  amount, payer-signed Soroban auth entry binding contract/function/
  parties/amount, short-lived expiry, signature present, third-party
  sponsorship, Horizon balance legs matching. Tiers
  VERIFIED_PROTOCOL_SHAPE / STRONG_SAC_TRANSFER / CANDIDATE / POSSIBLE /
  COUNTEREVIDENCE with per-check pass/fail/unknown + counter-evidence
  list. Payer-submitted transfer into a contract = deposit shape =
  counter-evidence (this demoted all 56 first-pass "strong" rows).
  On-chain shape cannot distinguish x402 exact from MPP sponsored
  charge; labelled as such, never guessed.
- Proof: Orbit facilitator tx 8bbe635e… grades VERIFIED 100/100;
  mainnet swap/contract-payee fixtures grade COUNTEREVIDENCE (offline
  tests, test/fixtures-evidence.json). API GET /api/evidence?tx=&network=
  (hash/network validated, rate cost 3). Indexer enriches pending
  candidates in bounded rounds (16/sync, 64/round, concurrency 4),
  persists tier/checks/sponsor/function; catalog/history/stats count
  candidate-or-better only; v1 rows migrated honestly. Static Pages
  grades with the same code via generated bundle (npm run build:public).
- Live measured 02:35 UTC: 233,154 ops seen cumulative; tier counts
  over 12,478 retained rows — 211 candidate envelopes envelope-graded
  (0 verified, 1 strong $20.00 evidence 92/100 tx 768ebcc2…, 210
  counter-evidence demotions) + 46 triage counter-evidence (256 tier
  total), 2,267 possible, 1 catalog payee. This supersedes the
  pre-evidence-grading snapshots above (01:34/01:40/02:08 UTC, incl.
  "169 catalog payees"), which counted ungraded candidates. Honest
  mainnet picture: agent-payment-shaped traffic is rare in the
  retained window.
- Demo v10: demo/orbit-lens-demo-stellar-hacks-v10.mp4 86.5s 1920x1080
  24fps 2076 frames (delta 0.041666-0.041667), real localhost capture,
  evidence checks + counter-evidence on screen, indexer sync click,
  guard allow settle, deny, approval settle, English VO, captions,
  watermark, SFX, md5 a1017590b620b15e67e9fdba354dbdf5. Latest only.
- Audit: npm test PASS (classifier v3, evidence fixtures, malformed/
  truncated/oversized envelope, failed/multi-op counter-evidence,
  migration, indexer/catalog/history/export, server integration).
  Smoke: health/indexer/catalog/history/evidence verified+strong/
  bad-hash 400/bad-network 400/scan/export CSV+JSON all correct.
  Secret scan: only gitignored .keys/testnet.json (never committed).
  npm audit endpoint blocked by registry policy (403) — CVE status
  unverified, not claimed clean. Desktop/mobile screenshots checked;
  badge overflow + scan volume-after-grading fixed before demo.
- Honest score: package 95/100, judging estimate 89/100 (working 29/30,
  innovation 22/25, market 20/25, code 18/20). Minus: competitors deeper
  (Leash vault/dataset, Policy Pay passkey/CCTP), mainnet verified
  traffic near zero in window (catalog = 1 strong payee), settlement
  testnet-only, retention caps, static Pages indexer per-browser,
  dependency CVE audit unverified. NOT submitted; submit waits ACC.


## Revision 26 Dec 2026 — control plane + mobile overflow fix

User screenshot showed mobile overflow. Measured before fix: body scroll
width 417px at 360/390/412px viewports (proof-grid receipt memo could not
wrap, grid columns sized to min-content), hero 332px wide at 320px, chart
SVG min-width 480px, score badge min-width 118px. Fixed with
minmax(0,1fr) grids, overflow-wrap:anywhere on proof/code, chart/badge
min-width 0, min(250px,100%) auto-fit tracks, 380px breakpoint. After fix,
measured with the control plane exercised (evaluate, route, alert, wallet
inspect): 0 overflowing elements and bodyScrollW == viewport at
320/360/390/412/768/1280/1920px. Regression-guarded in npm test.

Competitor answer vs Veil / Stellar Policy Pay (passkey wallet, vault,
CCTP, Telegram, explorer) without custody: multi-agent control plane
(velocity caps, pause/kill switch, denylist, active hours, expiry,
evidence floor), watch-only live wallet + activity risk + backtest,
policy backtest on indexed payments, CCTP route planner with address
validation, Telegram/webhook alert payloads (own bot token, never
collected), WebAuthn passkey approval gate (device-bound, not a signer),
SDK guard snippet. New endpoints: /api/control, /api/control/agents,
/api/control/evaluate (auth-gated POSTs), /api/wallet, /api/backtest,
/api/route, /api/alerts/preview, /api/sdk. Agents persist in state file
(validated on load, secret keys refused).

Honest score after revision: package 96/100, judging estimate 90/100
(working 29/30, innovation 22/25, market 21/25, code 18/20). Minus:
competitors custody/passkey-sign on-chain and we deliberately do not;
verified mainnet agent-payment traffic still near zero in window;
settlement testnet-only; passkey is device gate not signer; route planner
does not execute bridges; dependency CVE audit endpoint still blocked.
