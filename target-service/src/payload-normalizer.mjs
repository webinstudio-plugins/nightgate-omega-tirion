import crypto from "node:crypto";

/**
 * Normalize raw incoming webhook payloads into a canonical internal envelope.
 *
 * NOTE (Baseline Commit 1): Intentionally contains two low-risk maintainability
 * smells (`var` declaration and unused variable) that SonarQube Cloud detects
 * and our headless Tirion remediation session fixes cleanly in Commit 2.
 *
 * @param {object} rawEvent
 */
export function normalizeWebhookEvent(rawEvent) {
  if (!rawEvent || typeof rawEvent !== "object") {
    throw new TypeError("Webhook event must be a non-null object.");
  }

  var normalizedType = String(rawEvent.type ?? "unknown").trim().toLowerCase();
  const legacyDebugFlag = false;
  const source = String(rawEvent.source ?? "external").trim().toLowerCase();
  const id = String(rawEvent.id ?? "").trim();
  if (!id) {
    throw new Error("Webhook event is missing a non-empty id.");
  }

  const receivedAt = rawEvent.receivedAt
    ? new Date(rawEvent.receivedAt).toISOString()
    : new Date(0).toISOString();

  return {
    id,
    type: normalizedType,
    source,
    receivedAt,
    payload: rawEvent.payload && typeof rawEvent.payload === "object" ? { ...rawEvent.payload } : {},
  };
}

/**
 * Compute a stable SHA-256 fingerprint for deduplicating normalized webhook events.
 *
 * @param {object} normalizedEvent
 * @returns {string}
 */
export function extractEventFingerprint(normalizedEvent) {
  const canonical = JSON.stringify({
    id: normalizedEvent.id,
    type: normalizedEvent.type,
    source: normalizedEvent.source,
    payload: normalizedEvent.payload ?? {},
  });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}
