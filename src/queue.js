// Serial mutex queue: jobs run one at a time, in enqueue order.
//
// Every settlement path shares one queue (Orbit Guard receipt settlement in
// server.mjs and the x402 facilitator verify+settle in src/facilitator.js).
// Both sign with local testnet accounts, so concurrent jobs would race the
// account sequence number (tx_bad_seq) and, for the facilitator, could both
// pass the replay check before either marks the payload used. Serialising
// makes check -> verify -> mark-replay -> settle atomic per payment.
//
// A rejected job never poisons the queue: the next job still runs. There is
// deliberately no per-job timeout abandoning a job mid-flight — a settlement
// that is still running on-chain must finish before the next one signs, or
// the sequence race this queue exists to prevent comes back.

export function createSerialQueue() {
  let chain = Promise.resolve();
  let pending = 0;
  return {
    enqueue(fn) {
      pending += 1;
      const run = chain.then(fn);
      // Keep the chain alive across failures; callers see their own result.
      chain = run.then(
        () => { pending -= 1; },
        () => { pending -= 1; },
      );
      return run;
    },
    get pending() { return pending; },
  };
}
