# DoraHacks submission draft — Stellar Hacks: Full Orbit
# Status: SUBMITTED 27 Dec 2026 (DoraHacks build 56747). This file is the
# paste-ready wording for any description edit — edit only on stellar ACC.

## Project name
Orbit Lens — Agent Payments Observatory for Stellar

## One-liner
Orbit Lens is the evidence-and-policy layer for agent payments on Stellar:
it grades live x402/MPP-shaped payments check by check, gates an agent's
spend behind allowlists, caps and human approval, and settles exact-scheme
USDC payments on mainnet through its own facilitator — with a receipt for
every decision.

## Description (paste-ready)
Public trackers don't cover x402 and MPP agent payments on Stellar yet — the
hackathon Ideas page says so. Orbit Lens fills that gap from both sides.

Observatory: a persistent indexer pages Horizon mainnet operations behind a
saved cursor (free public Horizon, no API key), dedupes by operation id and
triages candidate agent payments — only a Soroban invoke moving
issuer-verified stablecoin between distinct parties qualifies. Candidates
are then graded by decoding the transaction envelope: exactly one
operation, known USDC SAC contract, exact transfer(from,to,amount),
distinct account parties, payer-signed Soroban auth entry binding the call,
short-lived expiry, signature, third-party sponsorship, and balance legs
matching. Tiers run VERIFIED_PROTOCOL_SHAPE / STRONG_SAC_TRANSFER /
CANDIDATE / POSSIBLE (classic/path — wrong shape for x402 exact or MPP
charge) / COUNTEREVIDENCE (swaps, trades, deposits, self-conversions,
contract-party deposit shapes). The catalog is derived from
candidate-or-better evidence only; possible-only payees never mint an
entry and counter-evidence is removed. A history chart (adaptive buckets,
tier bars, volume line, median, data-table fallback), catalog
search/sort/filter, free CSV/JSON export and a per-transaction evidence API
(GET /api/evidence) sit on the same index. On-chain data verifies protocol
shape; it cannot distinguish x402 exact from MPP sponsored charge, and
Orbit Lens labels that honestly instead of guessing. Measured 26 Dec
02:35 UTC: 233,154 operations seen cumulative, tier counts over
12,478 retained rows — 211 candidate envelopes envelope-graded
(0 verified, 1 strong SAC transfer $20.00 evidence 92/100, 210 demoted
to counter-evidence) plus 46 triage-level counter-evidence never
envelope-graded (256 tier total), 2,267 possible classic/path
payments, 1 catalog payee.
Agent-payment-shaped mainnet traffic is rare in this window; the product
shows the evidence rather than inflating it. Orbit's own testnet
facilitator settlement grades VERIFIED_PROTOCOL_SHAPE at 100/100.

Orbit Guard: before an agent pays a 402 challenge, a policy firewall checks
allowlist, per-call cap, daily cap and human-approval threshold. Every
decision gets a receipt. Allowed payments settle for real on Stellar mainnet
(x402 exact-scheme USDC through Orbit's own facilitator) and on testnet,
with the receipt hash anchored in the transaction memo on the testnet
settlement proof, so the policy decision and the on-chain payment verify
each other there. Honest scope: mainnet Orbit Guard v3 authorize_bound
records exact payee+amount+asset+expiry+intent-hash terms on-chain;
settlement is not yet forced through the bound record; enforcement
proof (co-signer op_bad_auth) is testnet
multisig. The public paid endpoint's replay/cap/rate guard is an atomic
Cloudflare Durable Object, live and verified (402 pubnet terms). External
traction is still zero — all traffic so far is our own, labelled as such. A paid endpoint demo
(GET /api/paid/orbit-snapshot) answers a real HTTP 402 with x402-style payment
requirements.

Control plane (non-custodial): multi-agent registry with velocity caps
(per-call/hourly/daily/weekly + call limits), pause and kill switch,
denylist, active hours, expiry and merchant evidence floor; watch-only
live wallet inspection (balances, payments, signers, activity-risk
factors, policy backtest) for any public key; policy backtesting against
real indexed payments; CCTP-aware cross-chain USDC route planning with
destination validation; Telegram/webhook alert payloads; WebAuthn passkey
human-approval gate; copy-paste SDK guard. Orbit Lens never holds user/agent keys or custodies user funds; its own facilitator fee-sponsor secret lives in Cloudflare secrets (rotated 28 Dec 2026, see SECURITY.md).
Mobile overflow-audited 320-1920px, zero overflowing elements.

Official Stellar rails: Horizon operation shapes drive the classifier, Soroban
RPC streams live USDC SEP-41 contract events, and the paid endpoint answers
x402 v2 exact-scheme Payment Required. Real testnet USDC settlement is proven:
trustlines, a 1 USDC path payment, and a 0.01 USDC x402 demo payment settled
through the facilitator (tx 631c28ae, ledger 6314071). Since then Orbit Lens
also runs its own facilitator: it verified and settled a real 0.05 testnet
USDC exact-scheme payment to its own paid endpoint (tx 8bbe635e, ledger
6444574) and rejected a forged PAYMENT-SIGNATURE, reproducible with
npm run x402-selftest. The classifier is issuer-verified and envelope-graded (a spoofed "USDC"
code from an unknown issuer is counter-evidence). Honest scope: indexer retention is two-tier (scored rows kept long-term,
unscored operations in a rolling window, backfill on demand). Both the Orbit
Guard payment-bound contract v3 (CCFXBVBFVSDC7F56SNNH574JNYM2HCLLU52XUZSJ2QZ3G46GZS3P4LZ7, 29 Dec 2026 distinct cold admin + hot facilitator; v2/v1 history,
proof public/soroban-proof-mainnet-v3.json) and x402/USDC settlement are proven
on Stellar mainnet: the agent DEX-bought 0.10 Circle USDC and paid the
merchant 0.05 USDC twice through Orbit's own facilitator (settle txs
af762e7d + 4f17c372), forged and replayed payloads rejected, proof
public/usdc-mainnet-proof.json. The paid endpoint is public on mainnet:
https://orbit-lens-paid.shocking-axolotl.workers.dev/api/paid/orbit-snapshot returns 402 with pubnet USDC terms (0.01 USDC), verifies and settles
payment via Orbit's own facilitator, then serves 200 — proven end to end
(latest settle tx 25c521fc42e1e1ee3c157a33b8273230ad4f85ed47ff9320c28ead2c05eae700 via rotated facilitator, forged rejected, replay rejected 409, proof
public/paid-endpoint-proof.json).

## Links
- Live demo: https://stellarlumens29.github.io/orbit-lens-stellar/
- Demo video: https://youtu.be/9x4sND7yZzg
- Repo (public, MIT): https://github.com/stellarlumens29/orbit-lens-stellar
- Integrate: docs/INTEGRATION.md (paid endpoint live; discovery live since 27 Dec 2026 worker redeploy) · API: docs/API.md · Pricing model: GET /api/pricing (self-hosted)
- Run: npm ci && npm start  ->  http://localhost:4177
- Tests: npm test
- Real settlement: npm run settle (fresh testnet keypair, friendbot, memo anchor)

## On-chain proof (Stellar mainnet contract + mainnet USDC settlement)
- Orbit Guard mainnet contract v3 payment-bound: CCFXBVBFVSDC7F56SNNH574JNYM2HCLLU52XUZSJ2QZ3G46GZS3P4LZ7
  https://stellar.expert/explorer/public/contract/CCFXBVBFVSDC7F56SNNH574JNYM2HCLLU52XUZSJ2QZ3G46GZS3P4LZ7
  authorize_bound ALLOW tx 7ca8eec1aaefa8d2ff8b2985a4dedc9585dd33b48f9471c5be7120a19ffb3228, APPROVED tx 7ae978e4 (see public/soroban-proof-mainnet-v3.json), v2/v1 are history,
  needs-approval Error(Contract,#11) records nothing, authorize_approved tx
  24c796bd3a25e103b00a47aed93156e3e67dee078b17211f88c69a6ef7a1b95f,
  deny over-cap Error(Contract,#6), deny stranger Error(Contract,#5),
  spent_today 4000000, decision_count 2
- Mainnet USDC settlement: agent bought 0.10 Circle USDC on the mainnet DEX
  (tx 0be48c2d1bf4cac4f4600c4aae4148cf805c259183c5e06cdc05b9246b6377df,
  0.8628128 XLM), paid merchant 0.05 USDC twice via Orbit's own facilitator
  (txs af762e7d9ce55eb9efbd6d8ecb25ef8aa11a9a323166b40d0b0a9f54eb709690 and
  4f17c372aa43b9c130dcbfd9992bb26fefc35d5313bb02bcfbfddd5ce55b6c28, fee
  0.0012104 XLM each), forged PAYMENT-SIGNATURE + replay rejected, merchant
  holds 0.11 mainnet USDC after the public-endpoint payment, proof
  public/usdc-mainnet-proof.json
- Public paid endpoint (mainnet): https://orbit-lens-paid.shocking-axolotl.workers.dev/api/paid/orbit-snapshot
  402 without payment, latest 0.01 USDC exact-scheme payment settled tx 25c521fc42e1e1ee3c157a33b8273230ad4f85ed47ff9320c28ead2c05eae700,
  forged rejected, replay rejected 409, proof public/paid-endpoint-proof.json
- Tx: de19125c7ce2ef596c5fe833790ed6a2a4515f4d0bf53a247bba1c1e276733bf
  https://horizon-testnet.stellar.org/transactions/de19125c7ce2ef596c5fe833790ed6a2a4515f4d0bf53a247bba1c1e276733bf
  successful, ledger 6311726, memo orbitlens:33329be4
- Earlier anchor tx: 4cc4946f11910ce9057a68836ad930eb17764941eba0f05f556b267ac0d898b1
  ledger 6311715, memo orbitlens:7159240a
- x402 USDC settled tx: 631c28aedb70f0eaf3acc88226b15e398bc7f04c9c166998aa4ff02c73ff808d
  https://horizon-testnet.stellar.org/transactions/631c28aedb70f0eaf3acc88226b15e398bc7f04c9c166998aa4ff02c73ff808d
  successful, ledger 6314071, invoke_host_function (0.01 USDC testnet)
- Agent: GAWKHZ5EFZB2FLVW5K3B4B2TCFMPTTBFKEIBVXQGU5B6SNYA453EPYK6
- Merchant: GDSKCQ4YJ6EYWQHPKXVOABTCX66434SNNJNIUVZOPGWNKTDQ53RAWHDL
- Self-hosted facilitator settled tx: 8bbe635ecc272bc6e630195618cd6c9b2dd0ffcec43359c44864b8ffe4bc38f9
  https://horizon-testnet.stellar.org/transactions/8bbe635ecc272bc6e630195618cd6c9b2dd0ffcec43359c44864b8ffe4bc38f9
  successful, ledger 6444574, 0.05 testnet USDC agent -> merchant, facilitator GBGEGVP3YMCJJZLYG4AT6VZPJWC52TWULR637HMS7SQP3DZQ6IDU7446

## Track / tags
Open theme (no required theme). Tags: AI Agents, Payments, x402, MPP, DeFi tooling.

## Team
stellar (@stellarlumens29) — solo.

## Rules check (verified live 18 Dec 2026)
- Submissions 14 Dec 2026 16:00 UTC to 29 Dec 2026 20:00 UTC (DoraHacks);
  Rise In lists 29 Dec 20:59 UTC — we lock the earlier 20:00 UTC deadline
  (30 Dec 03:00 WIB).
- Prize pool $10,000 paid in XLM, top 10 (3000/2000/1250/1000/750/400x5).
- Requirements: public open-source repo + clear README, something running on
  Stellar testnet or mainnet with contract IDs or tx hashes, clear run
  instructions / live link, demo video optional, only hackathon-period work
  scored, unfinished or mocked parts must be labelled.
- Judging: working product 30, innovation 25, market fit 25, code quality 20.
- Eligibility: official rules page (dorahacks.io/hackathon/stellar-hacks-full-orbit/rules,
  last updated 9 Dec 2026) read live in a browser on 18 Dec 2026. Solo entrants
  allowed, 18+ and of legal majority at home. Excluded only: Cuba, Iran, North
  Korea, Syria, Russian-controlled Ukrainian territory, other comprehensively
  US-sanctioned countries/regions, sanctioned-listed parties, places where
  holding crypto is illegal/unlicensed, and SDF/team/judge insiders. Indonesia
  is not excluded, so a solo Indonesian entrant is eligible if the other
  conditions hold. Winners: Didit ID + live selfie verification, Stellar
  address they control, W-9 or W-8BEN, all within 14 days of notification or
  the prize is forfeited.
- Registration: DoraHacks account needed. Do not create a new account or
  submit final without stellar ACC. If an existing stellarlumens29@gmail.com
  Google login works on DoraHacks, prepare the form up to the final button.

Worker parity 31 Dec 2026: live endpoint redeployed from current source (build `bound-enforcement-v1`, `/health` reports `boundEnforcement: opt-in-header`), judge smoke + link check 40/40 pass read-only.
