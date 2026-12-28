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

export function createSerialQueue(opts = {}) {
  const { maxPending = 32, waitTimeoutMs = 60000 } =
    opts && typeof opts === 'object' ? opts : {};
  if (!Number.isInteger(maxPending) || maxPending < 1 || maxPending > 10000) throw new Error('maxPending must be a positive integer');
  if (!(waitTimeoutMs === Infinity || (Number.isFinite(waitTimeoutMs) && waitTimeoutMs > 0))) throw new Error('waitTimeoutMs must be positive or Infinity');
  // `tail` is the EXECUTION chain: it advances only when a job's slot
  // actually runs (or is skipped at its turn after a wait timeout).
  // It must never advance on a waiter's timeout rejection — that was
  // the mutex break: job2 timing out while job1 still ran let job3
  // start concurrently with job1 (maxActive=2, tx_bad_seq race).
  let tail = Promise.resolve();
  let pending = 0;
  return {
    enqueue(fn) {
      if (typeof fn !== 'function') return Promise.reject(new TypeError('queue job must be a function'));
      if (pending >= maxPending) return Promise.reject(new QueueFullError(maxPending));
      pending += 1;
      let started = false;
      let timedOut = false;
      let timer = null;
      let settleCaller;
      const run = new Promise((resolve, reject) => { settleCaller = { resolve, reject }; });
      // A wait-timeout can reject before the caller attaches a handler;
      // this noop branch keeps that from crashing the process as an
      // unhandled rejection. Callers still see the rejection on `run`.
      run.catch(() => {});
      if (Number.isFinite(waitTimeoutMs)) {
        timer = setTimeout(() => {
          if (!started) {
            timedOut = true;
            settleCaller.reject(new QueueTimeoutError(waitTimeoutMs));
          }
        }, waitTimeoutMs);
        // Not unref'd: a pending waiter must keep the process alive
        // until it starts or times out, or the promise never settles.
      }
      const slot = tail.then(async () => {
        // Timed out while waiting: never run the job (it must not sign
        // after the caller was told it was rejected). The slot is
        // consumed in order, so jobs behind it still wait for every
        // earlier job — serialisation is never broken by a timeout.
        // Pending counts internal slots (including timed-out waiters
        // not yet reached), so overflow accounting cannot be gamed by
        // timeouts freeing capacity while slots still queue internally;
        // it drops when the slot is consumed, before the caller settles.
        if (timedOut) { pending -= 1; return; }
        started = true;
        if (timer) clearTimeout(timer);
        try {
          const value = await fn();
          pending -= 1;
          settleCaller.resolve(value);
        } catch (e) {
          pending -= 1;
          settleCaller.reject(e);
        }
      });
      tail = slot.then(() => {}, () => {});
      return run;
    },
    get pending() { return pending; },
    get maxPending() { return maxPending; },
  };
}
