import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Atomically write JSON to disk using a same-directory temp file + renameSync.
 * Guarantees that even under SIGKILL the checkpoint file is either the previous
 * complete snapshot or the new complete snapshot — never half-written JSON.
 *
 * @param {string} filePath
 * @param {unknown} data
 */
export function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const suffix = `${process.pid}-${crypto.randomUUID()}.tmp`;
  const tmpPath = `${filePath}.${suffix}`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  fs.writeFileSync(tmpPath, payload, { encoding: "utf8", flush: true });
  fs.renameSync(tmpPath, filePath);
}

/**
 * Read JSON file if it exists; returns null when missing.
 *
 * @param {string} filePath
 * @returns {any | null}
 */
export function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  const raw = fs.readFileSync(filePath, "utf8");
  return JSON.parse(raw);
}

/**
 * Crash-safe shift ledger storing:
 *  - `checkpoint.json`: atomically updated after every superstep
 *  - `effects.jsonl`: append-only idempotency ledger preventing duplicate side effects
 */
export class ShiftLedger {
  /**
   * @param {string} shiftDir
   * @param {object} [options]
   * @param {string} [options.shiftId]
   */
  constructor(shiftDir, options = {}) {
    this.shiftDir = path.resolve(shiftDir);
    this.shiftId = options.shiftId ?? path.basename(this.shiftDir);
    this.checkpointPath = path.join(this.shiftDir, "checkpoint.json");
    this.effectsPath = path.join(this.shiftDir, "effects.jsonl");
    fs.mkdirSync(this.shiftDir, { recursive: true });
  }

  /**
   * Load the latest atomic checkpoint, or null if this is a fresh shift.
   */
  readCheckpoint() {
    return readJsonIfExists(this.checkpointPath);
  }

  /**
   * Atomically persist a checkpoint snapshot.
   *
   * @param {object} state
   */
  writeCheckpoint(state) {
    const snapshot = {
      schemaVersion: 1,
      shiftId: this.shiftId,
      updatedAt: new Date().toISOString(),
      pid: process.pid,
      ...state,
    };
    writeJsonAtomic(this.checkpointPath, snapshot);
    return snapshot;
  }

  /**
   * Parse all valid effect records from `effects.jsonl`.
   * Tolerates a torn final line caused by SIGKILL mid-write.
   *
   * @returns {Array<object>}
   */
  readEffects() {
    if (!fs.existsSync(this.effectsPath)) {
      return [];
    }
    const raw = fs.readFileSync(this.effectsPath, "utf8");
    const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const records = [];
    for (const line of lines) {
      try {
        records.push(JSON.parse(line));
      } catch {
        // Ignore a torn trailing JSONL line written during abrupt process death.
      }
    }
    return records;
  }

  /**
   * Check whether a given idempotency key has already been committed.
   *
   * @param {string} idempotencyKey
   */
  hasCommittedEffect(idempotencyKey) {
    return this.readEffects().some(
      (entry) => entry.idempotencyKey === idempotencyKey && entry.status === "committed",
    );
  }

  /**
   * Append an idempotent effect record to `effects.jsonl`.
   * If the exact `idempotencyKey` is already committed, returns the existing entry
   * with `duplicatePrevented: true` and does NOT write a duplicate line.
   *
   * @param {object} effect
   * @param {string} effect.idempotencyKey
   * @param {string} effect.stepId
   * @param {number} effect.stepNumber
   * @param {string} effect.action
   * @param {object} [effect.payload]
   */
  recordEffectOnce(effect) {
    const existing = this.readEffects().find(
      (entry) => entry.idempotencyKey === effect.idempotencyKey && entry.status === "committed",
    );
    if (existing) {
      return { recorded: false, duplicatePrevented: true, entry: existing };
    }
    const entry = {
      effectId: `eff_${crypto.randomUUID().slice(0, 12)}`,
      shiftId: this.shiftId,
      idempotencyKey: effect.idempotencyKey,
      stepId: effect.stepId,
      stepNumber: effect.stepNumber,
      action: effect.action,
      status: "committed",
      pid: process.pid,
      committedAt: new Date().toISOString(),
      payload: effect.payload ?? {},
    };
    fs.appendFileSync(this.effectsPath, `${JSON.stringify(entry)}\n`, {
      encoding: "utf8",
      flush: true,
    });
    return { recorded: true, duplicatePrevented: false, entry };
  }

  /**
   * Count how many duplicate committed idempotency keys exist (must always be 0).
   */
  auditEffectUniqueness() {
    const effects = this.readEffects().filter((e) => e.status === "committed");
    const counts = new Map();
    for (const effect of effects) {
      counts.set(effect.idempotencyKey, (counts.get(effect.idempotencyKey) ?? 0) + 1);
    }
    const duplicates = [];
    for (const [key, count] of counts.entries()) {
      if (count > 1) {
        duplicates.push({ idempotencyKey: key, count });
      }
    }
    return {
      totalEffects: effects.length,
      uniqueKeys: counts.size,
      duplicateCount: duplicates.length,
      duplicates,
    };
  }
}
