# External payer — prepared, not sent

Goal: one real external payer (not us) pays the public mainnet endpoint
once, so traction stops being self-traffic. Nothing here has been sent,
posted, or spent. Sending any invite needs stellar ACC.

Endpoint: https://orbit-lens-paid.shocking-axolotl.workers.dev/api/paid/orbit-snapshot
Price: 0.01 USDC, x402 exact scheme, Stellar pubnet. Unpaid GET returns
HTTP 402 with payment-required terms. Facilitator sponsors the fee.

## Target + value + feedback loop
Target: a Stellar x402 seller or agent builder who already signs Soroban
auth entries. Value to them: a live mainnet 402 -> pay -> 200 endpoint to
test their client against, returning live Horizon ledger + merchant
balance + dated evidence counts, plus a reciprocal test of their endpoint.
Feedback questions: (1) where did the 402 flow friction bite, (2) would
you gate agent spend with allowlist/caps/approval, (3) what price per
evidence call would you actually pay? Success = payment verified on
Horizon AND one quoted friction point recorded; payment alone is 0->1
traction, feedback is the market signal.

## Invite draft (paste-ready, send only on ACC)
Hi — I built Orbit Lens for Stellar Hacks: the evidence-and-policy layer
for agent payments on Stellar. Its public paid endpoint is live on
mainnet. Would you try one real x402 payment (0.01 USDC) against it and
tell me if the 402 -> pay -> 200 flow works from your side? Endpoint:
https://orbit-lens-paid.shocking-axolotl.workers.dev/api/paid/orbit-snapshot
Happy to return the favour on your endpoint.

## Payer steps (what they run)
1. curl -i https://orbit-lens-paid.shocking-axolotl.workers.dev/api/paid/orbit-snapshot
   Expect 402 + payment-required header (stellar:pubnet, 0.01 USDC).
2. Pay with any x402 exact-scheme Stellar client signing the Soroban auth
   entry for 0.01 USDC to the payTo in the terms.
3. Expect 200 + payment-response header with the settle tx hash.

## Verification before claiming traction
- [ ] Settle tx successful on Horizon mainnet, payer != our agent/merchant/
      facilitator accounts, amount exactly 0.01 USDC.
- [ ] Payer confirms it was them (name/handle + date recorded).
- [ ] Only then update README traction table: external payers 0 -> 1,
      with tx hash. Never count our own payments.
- [ ] Replay of the same payload still rejected 409 (do not ask payer to
      re-pay; check guard behaviour from logs/tests instead).

## Guardrails
- No payment from us disguised as external. No incentive that fakes demand
  beyond a reciprocal endpoint test, disclosed as such.
- Daily settle cap 25 and per-IP rate limit stay on; a failed external
  attempt is reported honestly, not hidden.
