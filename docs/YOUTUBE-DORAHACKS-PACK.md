# Orbit Lens — YouTube + DoraHacks pack (v16 demo current; v15 superseded/deleted)

Prepared 28 Dec 2026 for the judge-path demo; current public cut is v16
(`orbit-lens-demo-v15-judge-path-20261228.mp4`, 60s, 1920×1080, 24fps,
score 90/100: visual 90, motion 89, VO 92, demo proof 92, technical 90).
Current demo v16 uploaded on stellar ACC: https://youtu.be/9x4sND7yZzg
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
Orbit Lens is the evidence-and-policy layer for agent payments on Stellar: it grades live x402/MPP-shaped payments check by check, gates an agent's spend behind allowlists, caps and human approval, and settles exact-scheme USDC payments on mainnet through its own facilitator — with a receipt for every local guard decision (mainnet v3 contract records bound ALLOW/APPROVED terms).

Judge path in this video, one breath: 1 ALLOW → 2 SETTLE → 3 RECEIPT → 4 EXPLORER → 5 ENDPOINT (402 → pay 0.01 USDC → 200, replay 409).

Live demo (read-only, no wallet, no keys): https://stellarlumens29.github.io/orbit-lens-stellar/
Repo (MIT): https://github.com/stellarlumens29/orbit-lens-stellar
Mainnet contract v3 payment-bound (cold admin ≠ hot facilitator): https://stellar.expert/explorer/public/contract/CCFXBVBFVSDC7F56SNNH574JNYM2HCLLU52XUZSJ2QZ3G46GZS3P4LZ7
Latest settle tx: https://stellar.expert/explorer/public/tx/25c521fc42e1e1ee3c157a33b8273230ad4f85ed47ff9320c28ead2c05eae700
Probe the 402 unpaid: https://orbit-lens-paid.shocking-axolotl.workers.dev/api/paid/orbit-snapshot
Verify read-only, nothing spent: node scripts/verify-mainnet.mjs

Honest scope: no external users or customers are claimed yet — settled payments so far were our own agent proving the rail, not adoption. Mainnet authorize_bound (v3, 29 Dec 2026) records exact payee+amount+asset+expiry+intent-hash terms on-chain, get_bound verified; settlement is not yet forced through the bound record. Enforcement (denied cannot settle, op_bad_auth) is proven on testnet via the multisig co-signer.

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
Orbit Lens is the evidence-and-policy layer for agent payments on Stellar. Observatory: a persistent Horizon mainnet indexer grades x402/MPP-shaped payments check by check with counter-evidence shown (233,154 ops seen, 211 envelopes graded, honest rare-traffic wedge). Guard: Orbit Guard v3 payment-bound live on mainnet 29 Dec 2026 with distinct cold admin and hot facilitator — authorize_bound ALLOW/APPROVED recorded, get_bound exact terms, expired/zero-hash/stranger/over-cap/replay rejected. Facilitator: exact-scheme USDC settled on mainnet through our own facilitator; public paid endpoint answers 402 pubnet terms, forged rejected, replay 409, latest settle 25c521fc. Receipt: every local guard decision hashed; mainnet v3 contract records bound ALLOW/APPROVED terms. Judge path (60s, read-only): live demo → discovery → 402 terms → v3 contract → settle tx → node scripts/verify-mainnet.mjs. Honest caps: external users none yet, authorize_bound live on mainnet, settlement not yet forced through bound record, enforcement proof is testnet multisig.

## Upload checklist (done 28 Dec 2026)
- [x] stellar ACC exact: upload v15 + set thumbnail v5 + title/description above
- [x] stellar ACC exact: replace DoraHacks video link (build 56747 updated)
- [x] Verified live: https://youtu.be/9x4sND7yZzg
- [ ] Never claim external payer or traction that is self-traffic; payment-bound v3 is live, settlement-forced is not
