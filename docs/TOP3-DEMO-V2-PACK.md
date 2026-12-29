# Orbit Lens — Top-3 push pack (prepared 27 Dec 2026, refreshed 28 Dec 2026 v2, NOT posted/submitted)

Goal: raise judge conversion without fake traction. Every claim below is
already live or labelled self-hosted. Nothing here needs a resubmit: the
DoraHacks build (56747) points at the same repo/site/endpoint, so repo
pushes and worker deploys update what judges see. A description edit or a
new video upload still needs stellar ACC for that exact action.

## Verified live 27 Dec 2026 ~19:42 WIB + v2 redeploy 28 Dec 2026 (read-only re-check: verify-mainnet + judge-smoke)
- Site https://stellarlumens29.github.io/orbit-lens-stellar/ → 200
- Discovery https://orbit-lens-paid.shocking-axolotl.workers.dev/.well-known/x402 → 200, stellar:pubnet, 0.01 USDC exact
- OpenAPI https://orbit-lens-paid.shocking-axolotl.workers.dev/openapi.json → 200, OpenAPI 3.1
- Paid resource unpaid → 402 pubnet USDC terms + CSP/nosniff/frame-deny/x-request-id headers
- `npm run demo:intent` offline → ALLOW, risk factors, counterfactual replay (no keys, no spend)

## Judge path, one click each (60 seconds)
1. Live demo: https://stellarlumens29.github.io/orbit-lens-stellar/
2. Discovery: https://orbit-lens-paid.shocking-axolotl.workers.dev/.well-known/x402
3. 402 terms: https://orbit-lens-paid.shocking-axolotl.workers.dev/api/paid/orbit-snapshot
4. Mainnet contract v3 payment-bound (cold admin ≠ hot facilitator): https://stellar.expert/explorer/public/contract/CCFXBVBFVSDC7F56SNNH574JNYM2HCLLU52XUZSJ2QZ3G46GZS3P4LZ7
5. Latest settle tx (rotated facilitator): https://stellar.expert/explorer/public/tx/25c521fc42e1e1ee3c157a33b8273230ad4f85ed47ff9320c28ead2c05eae700
6. Repo judge path + dossier: README "Judge path", JUDGE-DOSSIER.md
7. Read-only verify: `node scripts/verify-mainnet.mjs` · `node scripts/judge-smoke.mjs` · `npm run demo:intent`

## Demo v2 storyboard (75s, live capture only, no plates, no kitchen)
Desktop browser, real address bar, logical cursor, zoomed out, watermark
@stellarlumens29 bottom-right, captions boxed, VO energetic, SFX synced,
24fps frame stepping. Latest version only; no raw JSON dump on screen —
show readable UI/explorer/final result, summarise proof in captions.
- 0-5s Hook: live site hero, "agent payments on Stellar, graded check by check"
- 5-15s Observatory: mainnet scan/evidence tiers, 233,154 ops seen, honest rare-traffic wedge
- 15-28s Discovery live: open /.well-known/x402 then /openapi.json, pubnet 0.01 USDC terms readable
- 28-42s 402 live: unpaid paid-resource shows 402 terms; caption forged rejected, replay 409, settle tx on explorer
- 42-55s Guard: v3 payment-bound mainnet contract explorer, cold admin ≠ hot facilitator on screen, ALLOW/APPROVED tx, deny caps; caption honest scope authorize_bound live on mainnet v3, settlement not yet forced through bound record, enforcement testnet multisig
- 55-68s Intent: local operator UI/`npm run demo:intent` readable ALLOW + counterfactual smallest flip; caption off-chain, moves no USDC
- 68-75s Close: integrate in 5 minutes (docs/INTEGRATION.md), external users none yet, first external payer is the next milestone
Gate before upload: honest 90+/100 on the actual rendered file, storyboard
checked per scene, VO audible over music/SFX, no cropped headline.
Upload/replace video + any DoraHacks edit: stellar ACC only.

## DoraHacks wording v2 (paste-ready, edit only on stellar ACC)
Add/replace only these lines; keep the submitted description otherwise:
- "x402 discovery is live: GET /.well-known/x402 and /openapi.json on the public worker (200, stellar:pubnet, 0.01 USDC exact), redeployed and verified 27 Dec 2026."
- "Payment Intent Attestation: hash-bound agent/payee/amount/asset/network/host/resource/nonce/evidence/expiry with explainable risk and counterfactual policy replay naming the smallest flipping change; nonce replay and field drift fail closed. Off-chain simulation, moves no USDC (self-hosted operator surface, npm run demo:intent offline)."
- "Orbit Guard v3 payment-bound live on mainnet 29 Dec 2026: distinct cold admin, hot facilitator, authorize_bound ALLOW + APPROVED recorded, get_bound exact terms, latest 0.01 USDC settle through the facilitator; settlement not yet forced through the bound record."
- "Judge path (60s, read-only): live demo → discovery → 402 terms → v2 mainnet contract → latest settle tx → node scripts/verify-mainnet.mjs."
- Keep honest lines verbatim: external traction zero, authorize_bound live but settlement not forced through it, enforcement proof testnet multisig.

## Feedback invite draft (send only on stellar ACC, never dress self-pay as external)
"Building an agent on Stellar? Orbit Lens grades x402 payments and gates
agent spend. Probe the live 402 + discovery, run the intent demo, tell me
where integration breaks: https://stellarlumens29.github.io/orbit-lens-stellar/
First external payer/agent feedback gets credited in the repo."
Targets: Stellar Discord builders, x402/MPP builders, hackathon peers.
Success metric: 1 external agent payer settle verified on Horizon, or
1 builder integration feedback with a concrete break/fix.

## Honest score/rank frame
Working/code are the strength; innovation/market are capped by zero
external traction zero; authorize_bound is live on mainnet v3 (29 Dec 2026) with key separation, settlement not yet forced through the bound record. This pack raises
working-product legibility and market proof-of-callability; it does not
fake users. Realistic rank stays 5-11 median 7-8 until an external payer
or payment-bound enforcement lands; top-3 needs one of those two.
