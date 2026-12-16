# Target Service API Reference

This document tracks all public symbols exported from `target-service/src/index.mjs`.
NightGate's `ScoutAgent` audits this file against `src/index.mjs` to catch docs-vs-code drift.

## `computeRetryDelayMs`

Computes capped exponential backoff delay in milliseconds for a zero-based retry attempt.

## `createRetryScheduler`

Creates a deterministic retry queue using an injectable clock (`now`) with `.schedule()`, `.drainDue()`, and `.size()`.

## `createTokenBucket`

Creates a deterministic token-bucket rate limiter with `.consume(cost)` and `.available()`.

## `signWebhookPayload`

Computes an HMAC-SHA256 hex digest for webhook payload verification.

## `verifyWebhookSignature`

Verifies an incoming HMAC-SHA256 signature using constant-time comparison (`crypto.timingSafeEqual`).

## `normalizeWebhookEvent`

Validates and normalizes raw incoming webhook events into canonical NightGate envelopes.

## `extractEventFingerprint`

Computes a stable SHA-256 hex deduplication fingerprint for a normalized webhook event envelope.
