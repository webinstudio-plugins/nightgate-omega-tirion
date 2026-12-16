import crypto from "node:crypto";

/**
 * Compute HMAC-SHA256 hex digest for a webhook payload body.
 * Protected auth module: NightGate TriageAgent always classifies changes here as NEEDS_HUMAN.
 *
 * @param {string} body
 * @param {string} secret
 * @returns {string}
 */
export function signWebhookPayload(body, secret) {
  if (typeof body !== "string" || typeof secret !== "string" || secret.length === 0) {
    throw new Error("Both payload body and non-empty signing secret are required.");
  }
  return crypto.createHmac("sha256", secret).update(body, "utf8").digest("hex");
}

/**
 * Verify an incoming webhook HMAC signature using constant-time comparison.
 *
 * @param {string} body
 * @param {string} signatureHex
 * @param {string} secret
 * @returns {boolean}
 */
export function verifyWebhookSignature(body, signatureHex, secret) {
  if (typeof signatureHex !== "string" || signatureHex.length === 0) {
    return false;
  }
  const expected = signWebhookPayload(body, secret);
  const actualBuf = Buffer.from(signatureHex, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}
