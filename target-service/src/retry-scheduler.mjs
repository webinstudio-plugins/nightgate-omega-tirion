/**
 * Compute capped exponential backoff delay in milliseconds using deterministic
 * attempt scaling (no non-deterministic Math.random jitter).
 *
 * @param {number} attempt Zero-based retry attempt number
 * @param {object} [options]
 * @param {number} [options.baseDelayMs]
 * @param {number} [options.maxDelayMs]
 * @returns {number}
 */
export function computeRetryDelayMs(attempt, options = {}) {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const baseDelayMs = Math.max(10, options.baseDelayMs ?? 100);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 30_000);
  const raw = baseDelayMs * 2 ** safeAttempt;
  return Math.min(raw, maxDelayMs);
}

/**
 * Create a deterministic retry queue backed by an injectable clock function.
 *
 * @param {object} [options]
 * @param {() => number} [options.now]
 * @param {number} [options.baseDelayMs]
 * @param {number} [options.maxDelayMs]
 */
export function createRetryScheduler(options = {}) {
  const now = options.now ?? (() => Date.now());
  const queue = [];

  return {
    schedule(jobId, payload, attempt = 0) {
      const delayMs = computeRetryDelayMs(attempt, options);
      const runAt = now() + delayMs;
      const entry = { jobId, payload, attempt, delayMs, runAt };
      queue.push(entry);
      return entry;
    },

    drainDue() {
      const current = now();
      const due = [];
      const pending = [];
      for (const entry of queue) {
        if (entry.runAt <= current) {
          due.push(entry);
        } else {
          pending.push(entry);
        }
      }
      queue.length = 0;
      queue.push(...pending);
      return due.sort((a, b) => a.runAt - b.runAt);
    },

    size() {
      return queue.length;
    },
  };
}
