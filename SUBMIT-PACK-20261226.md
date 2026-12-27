# Orbit Lens — DoraHacks submit pack (Stellar Hacks: Full Orbit)
Status: READY, NOT submitted. Deadline 29 Dec 2026 20:00 UTC. Submit/upload/post need stellar ACC.

## Links
- Live: https://stellarlumens29.github.io/orbit-lens-stellar/
- Repo: https://github.com/stellarlumens29/orbit-lens-stellar
- Demo video: workspace/your_files/orbit-lens/orbit-lens-demo-20261226-v11.mp4 (upload needs ACC)

## Proof dossier (all live-verifiable)
- Enforcement: agent-only payment rejected on-chain tx_failed/op_bad_auth;
  guard co-signed ALLOW settled tx 3638261e2fb427dfd1d2ac868a83f26cbdbabf475b2f3774f3f5472cc9684ce6 ledger 6446736; armed tx 6d0482195031ccdc991c7efc8bdc65c7a950a41094fe5bbcde08fb7c36c19762
- Facilitator: 0.05 testnet USDC settled tx 8bbe635ecc272bc6e630195618cd6c9b2dd0ffcec43359c44864b8ffe4bc38f9, forged signature rejected
- Official x402 demo paid 0.01 USDC tx 631c28aedb70f0eaf3acc88226b15e398bc7f04c9c166998aa4ff02c73ff808d
- Indexer snapshot 26 Dec 02:35 UTC: 233,154 mainnet ops seen cumulative, 12,478 retained, 211 envelopes graded (0 verified/1 strong/210 counter-evidence demotions + 46 triage), 2,267 possible, 1 catalog payee (public/indexer-proof.json)
- Classifier eval: F1 1.000 on 22 synthetic golden fixtures (6 pos/16 neg, tp6 fp0 fn0 tn16, Wilson 95% CI [0.610,1] on P/R), gate in npm test — regression harness, not field accuracy
- Reproduce: npm install && npm test && npm start; npm run enforcement; npm run x402-selftest

## Judging map
- Working product 30: live demo + one-command run + real testnet settlement
- Innovation 25: observe+guard+facilitator+receipt one screen, evidence-graded tiers
- Market fit 25: hackathon Ideas page gap (no x402/MPP tracker), agent-payment safety
- Code quality 20: tests incl eval gate, audit fixes, honest limits in README

## Honest limits (state them, do not hide)
- Settlement testnet by design, no mainnet funds
- Enforcement is multisig threshold, not a custom Soroban contract
- Classifier grades protocol shape, cannot prove agent intent

## X draft (English, first person, house style, NOT posted)
I built Orbit Lens for Stellar Hacks

Public trackers still do not show x402 agent payments on Stellar

So I indexed the mainnet operations myself and graded every candidate by decoding its envelope

Then I put a policy firewall in front of the agent wallet

A payment my guard denies cannot settle because the network itself rejects it without the guard signature

A payment it allows settles for real with the receipt anchored on chain

Live demo https://stellarlumens29.github.io/orbit-lens-stellar/

Code https://github.com/stellarlumens29/orbit-lens-stellar
