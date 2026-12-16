/**
 * Deterministic token-bucket rate limiter with injectable clock.
 *
 * @param {object} options
 * @param {number} options.capacity Maximum burst tokens
 * @param {number} options.refillPerSecond Refill rate in tokens per second
 * @param {() => number} [options.now] Clock returning epoch milliseconds
 */
export function createTokenBucket(options) {
  const capacity = Math.max(1, options.capacity);
  const refillPerSecond = Math.max(0.1, options.refillPerSecond);
  const now = options.now ?? (() => Date.now());

  let tokens = capacity;
  let lastRefillMs = now();

  function refill() {
    const current = now();
    const elapsedSeconds = Math.max(0, (current - lastRefillMs) / 1000);
    if (elapsedSeconds > 0) {
      tokens = Math.min(capacity, tokens + elapsedSeconds * refillPerSecond);
      lastRefillMs = current;
    }
  }

  return {
    consume(cost = 1) {
      refill();
      const required = Math.max(1, cost);
      if (tokens >= required) {
        tokens -= required;
        return { allowed: true, remaining: Math.floor(tokens) };
      }
      const deficit = required - tokens;
      const retryAfterMs = Math.ceil((deficit / refillPerSecond) * 1000);
      return { allowed: false, remaining: Math.floor(tokens), retryAfterMs };
    },

    available() {
      refill();
      return Math.floor(tokens);
    },
  };
}
