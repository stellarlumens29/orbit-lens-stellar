// Serial mutex queue: jobs run one at a time, in enqueue order.
//
// Every settlement path shares one queue (Orbit Guard receipt settlement in
// server.mjs and the x402 facilitator verify+settle in src/facilitator.js).
// Both sign with local accounts, so concurrent jobs would race the account
// sequence number (tx_bad_seq) and, for the facilitator, could both pass
// the replay check before either marks the payload used. Serialising makes
// check -> verify -> mark-replay -> settle atomic per payment.
//
// Bounded: at most `maxPending` jobs may be waiting+running; overflow is
// rejected immediately with a classified QueueFullError (code
// 'queue_full') instead of growing memory/latency without bound. A job
// that waits longer than `waitTimeoutMs` before STARTING is rejected with
// QueueTimeoutError (code 'queue_timeout') and never runs. A job that has
// started is never abandoned mid-flight — a settlement still running
// on-chain must finish before the next one signs, or the sequence race
// this queue exists to prevent comes back. Callers classify the rejection
// (facilitator: ok:false; receipt settle: labelled settlement failure).
//
// A rejected/failed job never poisons the queue: the next job still runs.

export class QueueFullError extends Error {
  constructor(maxPending) {
    super(`settle queue full (${maxPending} pending), retry later`);
    this.name = 'QueueFullError';
    this.code = 'queue_full';
  }
}

export class QueueTimeoutError extends Error {
  constructor(waitTimeoutMs) {
    super(`settle queue wait exceeded ${waitTimeoutMs}ms, retry later`);
    this.name = 'QueueTimeoutError';
    this.code = 'queue_timeout';
  }
}

export function createSerialQueue({ maxPending = 32, waitTimeoutMs = 60000 } = {}) {
  if (!Number.isInteger(maxPending) || maxPending < 1) throw new Error('maxPending must be a positive integer');
  if (!Number.isFinite(waitTimeoutMs) || waitTimeoutMs <= 0) throw new Error('waitTimeoutMs must be positive');
  let chain = Promise.resolve();
  let pending = 0;
  return {
    enqueue(fn) {
      if (pending >= maxPending) return Promise.reject(new QueueFullError(maxPending));
      pending += 1;
      let started = false;
      let timer = null;
      const run = new Promise((resolve, reject) => {
        if (Number.isFinite(waitTimeoutMs)) {
          timer = setTimeout(() => {
            if (!started) reject(new QueueTimeoutError(waitTimeoutMs));
          }, waitTimeoutMs);
          // Not unref'd: a pending waiter must keep the process alive
          // until it starts or times out, or the promise never settles.
        }
        chain.then(async () => {
          // Timed out while waiting: never run the job (it must not sign
          // after the caller was told it was rejected).
          if (timer && !started && run._timedOut) return;
          started = true;
          if (timer) clearTimeout(timer);
          try { resolve(await fn()); } catch (e) { reject(e); }
        });
      });
      // Mark timeout on the promise so the chained starter can skip it.
      run.catch((e) => { if (e?.code === 'queue_timeout') run._timedOut = true; });
      // Keep the chain alive across failures; callers see their own result.
      // The chain advances when this job settles OR times out waiting, so a
      // timed-out waiter never blocks jobs behind it.
      chain = run.then(
        () => { pending -= 1; },
        () => { pending -= 1; },
      );
      return run;
    },
    get pending() { return pending; },
    get maxPending() { return maxPending; },
  };
}
