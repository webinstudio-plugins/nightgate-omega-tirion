import assert from "node:assert/strict";
import test from "node:test";
import {
  computeRetryDelayMs,
  createRetryScheduler,
  createTokenBucket,
  extractEventFingerprint,
  normalizeWebhookEvent,
  signWebhookPayload,
  verifyWebhookSignature,
} from "../src/index.mjs";

test("computeRetryDelayMs scales exponentially and caps at maxDelayMs", () => {
  assert.equal(computeRetryDelayMs(0, { baseDelayMs: 100, maxDelayMs: 1000 }), 100);
  assert.equal(computeRetryDelayMs(2, { baseDelayMs: 100, maxDelayMs: 1000 }), 400);
  assert.equal(computeRetryDelayMs(6, { baseDelayMs: 100, maxDelayMs: 1000 }), 1000);
  assert.equal(computeRetryDelayMs(-3, { baseDelayMs: 50, maxDelayMs: 500 }), 50);
});

test("createRetryScheduler schedules and drains due jobs deterministically", () => {
  let clock = 1000;
  const scheduler = createRetryScheduler({ now: () => clock, baseDelayMs: 100, maxDelayMs: 1000 });
  scheduler.schedule("job-a", { ok: true }, 0);
  scheduler.schedule("job-b", { ok: true }, 2);
  assert.equal(scheduler.size(), 2);

  assert.deepEqual(scheduler.drainDue(), []);
  clock += 100;
  const firstBatch = scheduler.drainDue();
  assert.equal(firstBatch.length, 1);
  assert.equal(firstBatch[0].jobId, "job-a");

  clock += 300;
  const secondBatch = scheduler.drainDue();
  assert.equal(secondBatch.length, 1);
  assert.equal(secondBatch[0].jobId, "job-b");
  assert.equal(scheduler.size(), 0);
});

test("createTokenBucket enforces capacity and refills deterministically", () => {
  let clock = 5000;
  const bucket = createTokenBucket({ capacity: 2, refillPerSecond: 1, now: () => clock });
  assert.equal(bucket.available(), 2);
  assert.equal(bucket.consume(1).allowed, true);
  assert.equal(bucket.consume(1).allowed, true);
  const blocked = bucket.consume(1);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterMs, 1000);

  clock += 1000;
  assert.equal(bucket.consume(1).allowed, true);
});

test("auth-guard signs and verifies webhook payloads with constant-time comparison", () => {
  const body = JSON.stringify({ event: "deploy", ref: "main" });
  const secret = "unit-test-hmac-key";
  const sig = signWebhookPayload(body, secret);
  assert.equal(verifyWebhookSignature(body, sig, secret), true);
  assert.equal(verifyWebhookSignature(body, `${sig.slice(0, -1)}0`, secret), false);
  assert.equal(verifyWebhookSignature(body, "", secret), false);
  assert.equal(verifyWebhookSignature(body, "short", secret), false);
  assert.throws(() => signWebhookPayload(body, ""), /required/);
});

test("normalizeWebhookEvent normalizes envelope and extractEventFingerprint is stable", () => {
  const normalized = normalizeWebhookEvent({
    id: "evt_01",
    type: "  BUILD.COMPLETED ",
    source: " GitHub ",
    receivedAt: "2026-12-17T00:00:00.000Z",
    payload: { sha: "abc123" },
  });
  assert.deepEqual(normalized, {
    id: "evt_01",
    type: "build.completed",
    source: "github",
    receivedAt: "2026-12-17T00:00:00.000Z",
    payload: { sha: "abc123" },
  });

  const fp1 = extractEventFingerprint(normalized);
  const fp2 = extractEventFingerprint({ ...normalized });
  assert.equal(fp1, fp2);
  assert.equal(fp1.length, 64);

  assert.throws(() => normalizeWebhookEvent(null), TypeError);
  assert.throws(() => normalizeWebhookEvent({ type: "ping" }), /missing a non-empty id/);
});
