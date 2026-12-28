# Orbit Lens — YouTube + DoraHacks pack (v15 uploaded + DoraHacks updated 28 Dec 2026)

Prepared 28 Dec 2026 for the v15 judge-path demo
(`orbit-lens-demo-v15-judge-path-20261228.mp4`, 60s, 1920×1080, 24fps,
score 90/100: visual 90, motion 89, VO 92, demo proof 92, technical 90).
Uploaded on stellar ACC 28 Dec 2026: https://youtu.be/95CmLMSA_fw
(thumbnail v5 set, DoraHacks build 56747 video link updated to match).
Thumbnail: `public/assets/orbit-thumbnail-v5.png` (1280×720, Muse
Image 2, official Stellar symbol composited unmodified inside the
orbit ring; also the site OG/Twitter image). The earlier code-built
thumbnail was superseded and removed.

## YouTube title (pick 1, recommended first)
1. Orbit Lens — Agent Payments Graded + Guarded, Live on Stellar Mainnet (x402 USDC)
2. ALLOW → SETTLE → RECEIPT: Orbit Lens Judge Path in 60 Seconds | Stellar Hacks Full Orbit
3. See Agent Payments on Stellar. Then Guard Them. — Orbit Lens Demo

## YouTube description (paste-ready)
Orbit Lens is the evidence-and-policy layer for agent payments on Stellar: it grades live x402/MPP-shaped payments check by check, gates an agent's spend behind allowlists, caps and human approval, and settles exact-scheme USDC payments on mainnet through its own facilitator — with a receipt for every local guard decision (mainnet contract records ALLOW/APPROVED only).

Judge path in this video, one breath: 1 ALLOW → 2 SETTLE → 3 RECEIPT → 4 EXPLORER → 5 ENDPOINT (402 → pay 0.01 USDC → 200, replay 409).

Live demo (read-only, no wallet, no keys): https://stellarlumens29.github.io/orbit-lens-stellar/
Repo (MIT): https://github.com/stellarlumens29/orbit-lens-stellar
Mainnet contract v2 (cold admin ≠ hot facilitator): https://stellar.expert/explorer/public/contract/CBFOJAVPJ4NZCBSLOHRQE475JMCEK25TY7BKF7XP7ANVMXGIEDCKRUSQ
Latest settle tx: https://stellar.expert/explorer/public/tx/25c521fc42e1e1ee3c157a33b8273230ad4f85ed47ff9320c28ead2c05eae700
Probe the 402 unpaid: https://orbit-lens-paid.shocking-axolotl.workers.dev/api/paid/orbit-snapshot
Verify read-only, nothing spent: node scripts/verify-mainnet.mjs

Honest scope: no external users or customers are claimed yet — settled payments so far were our own agent proving the rail, not adoption. Mainnet authorize records the policy decision (spend + nonce); it is a policy-decision ledger, not payment-bound enforcement. authorize_bound is tested in source; its wasm upload simulates 16.87 XLM and waits on a top-up, so it is not claimed live. Enforcement (denied cannot settle, op_bad_auth) is proven on testnet via the multisig co-signer.

Chapters:
00:00 Hook — live site
00:07 1 ALLOW — Orbit Guard policy gate
00:19 2 SETTLE — 0.01 USDC on mainnet
00:31 3 RECEIPT — decision ledger
00:43 4 EXPLORER — public tx proof
00:53 5 ENDPOINT — 402 → 200, replay 409

Built for Stellar Hacks: Full Orbit by @stellarlumens29.

## Tags
Stellar, Soroban, x402, MPP, agent payments, AI agents, USDC, stablecoin, facilitator, policy guard, Stellar Hacks, Full Orbit, hackathon demo

## Thumbnail alt text
Orbit Lens — live on Stellar mainnet. Agent payments graded and guarded. Judge rail: 1 Allow, 2 Settle, 3 Receipt, 4 Explorer, 5 402 to 200. x402 USDC, cold admin not equal hot facilitator, receipt for every decision.

## DoraHacks short description (paste-ready, edit only on ACC)
Orbit Lens is the evidence-and-policy layer for agent payments on Stellar. Observatory: a persistent Horizon mainnet indexer grades x402/MPP-shaped payments check by check with counter-evidence shown (233,154 ops seen, 211 envelopes graded, honest rare-traffic wedge). Guard: Orbit Guard v2 live on mainnet 28 Dec 2026 with distinct cold admin and fresh hot facilitator — ALLOW/APPROVED recorded, over-cap and stranger payee rejected. Facilitator: exact-scheme USDC settled on mainnet through our own facilitator; public paid endpoint answers 402 pubnet terms, forged rejected, replay 409, latest settle 25c521fc. Receipt: every local guard decision hashed; mainnet contract records ALLOW/APPROVED only. Judge path (60s, read-only): live demo → discovery → 402 terms → v2 contract → settle tx → node scripts/verify-mainnet.mjs. Honest caps: external users none yet, authorize is a policy ledger not payment-bound (authorize_bound tested, upload waits on a 16.87 XLM top-up), enforcement proof is testnet multisig.

## Upload checklist (done 28 Dec 2026)
- [x] stellar ACC exact: upload v15 + set thumbnail v5 + title/description above
- [x] stellar ACC exact: replace DoraHacks video link (build 56747 updated)
- [x] Verified live: https://youtu.be/95CmLMSA_fw
- [ ] Never claim external payer, payment-bound live, or traction that is self-traffic
