# DoraHacks submission draft — Stellar Hacks: Full Orbit
# Status: DRAFT ONLY. Not submitted. Needs stellar ACC before final submit.

## Project name
Orbit Lens — Agent Payments Observatory for Stellar

## One-liner
See agent payments on Stellar, then guard them: a live x402/MPP observatory
plus a policy firewall whose allowed payments settle for real on testnet with
the receipt hash anchored in the transaction memo.

## Description (paste-ready)
Public trackers don't cover x402 and MPP agent payments on Stellar yet — the
hackathon Ideas page says so. Orbit Lens fills that gap from both sides.

Observatory: a persistent indexer pages Horizon mainnet operations behind a
saved cursor (free public Horizon, no API key), dedupes by operation id and
scores likely agent payments with transparent, issuer-verified heuristics
(Soroban invoke shape, stablecoin balance change, micropayment size). The
live catalog is derived from that index — payees that actually received
likely agent payments, with counts, volume, median price hint and a sample
transaction anyone can verify; nothing is hand-written. A history chart
(adaptive buckets, likely/possible bars, volume line, median and signal
strength per bucket, data-table fallback), catalog search/sort/filter and
free CSV/JSON export sit on top of the same index. Horizon does not
label x402 settlements, so every row shows its score, signal-strength
confidence (score/10 %, not a probability) and reasons instead of
claiming certainty. Medians keep micro-USDC precision so sub-cent prices
never render as $0.00. Measured 26 Dec 02:02 UTC: 180,725 operations
indexed, 1,206 likely agent payments, 155 catalog payees, $1,051.08
likely volume.

Orbit Guard: before an agent pays a 402 challenge, a policy firewall checks
allowlist, per-call cap, daily cap and human-approval threshold. Every
decision gets a receipt. Allowed payments settle for real on Stellar testnet
and the receipt hash is anchored in the transaction memo, so the policy
decision and the on-chain payment verify each other. A paid endpoint demo
(GET /api/paid/weather) answers a real HTTP 402 with x402-style payment
requirements.

Official Stellar rails: Horizon operation shapes drive the classifier, Soroban
RPC streams live USDC SEP-41 contract events, and the paid endpoint answers
x402 v2 exact-scheme Payment Required. Real testnet USDC settlement is proven:
trustlines, a 1 USDC path payment, and a 0.01 USDC x402 demo payment settled
through the facilitator (tx 631c28ae, ledger 6314071). Since then Orbit Lens
also runs its own facilitator: it verified and settled a real 0.05 testnet
USDC exact-scheme payment to its own paid endpoint (tx 8bbe635e, ledger
6444574) and rejected a forged PAYMENT-SIGNATURE, reproducible with
npm run x402-selftest. The classifier is issuer-verified (a spoofed "USDC"
code from an unknown issuer scores near zero). Honest scope: indexer retention is two-tier (scored rows kept long-term,
unscored operations in a rolling window, backfill on demand) and settlement is testnet-only, labelled
as such in the README.

## Links
- Live demo: https://stellarlumens29.github.io/orbit-lens-stellar/
- Repo (public, MIT): https://github.com/stellarlumens29/orbit-lens-stellar
- Run: npm install && npm start  ->  http://localhost:4177
- Tests: npm test
- Real settlement: npm run settle (fresh testnet keypair, friendbot, memo anchor)

## On-chain proof (Stellar testnet)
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
