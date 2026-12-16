import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadNightGateConfig, parseEnvContent, redactConfig } from "../src/config/env.mjs";
import { ShiftLedger, readJsonIfExists, writeJsonAtomic } from "../src/core/ledger.mjs";

test("parseEnvContent parses comments, quotes, and blank lines cleanly", () => {
  const parsed = parseEnvContent(`
    # comment line
    FOO=bar
    QUOTED="hello world"
    SINGLE='single-val'
    INVALID_LINE
  `);
  assert.deepEqual(parsed, {
    FOO: "bar",
    QUOTED: "hello world",
    SINGLE: "single-val",
  });
});

test("loadNightGateConfig merges .env with process.env precedence and redacts tokens", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ng-cfg-"));
  try {
    fs.writeFileSync(
      path.join(dir, ".env"),
      "SONAR_TOKEN=demo_secret_val\nSONAR_ORGANIZATION=org-from-file\nNIGHTGATE_MODE=tirion\n",
      "utf8",
    );
    const cfg = loadNightGateConfig({
      repoRoot: dir,
      env: { SONAR_ORGANIZATION: "org-from-env", TIRION_TIMEOUT_SECONDS: "90" },
    });
    assert.equal(cfg.sonar.organization, "org-from-env");
    assert.equal(cfg.sonar.token, "demo_secret_val");
    assert.equal(cfg.mode, "tirion");
    assert.equal(cfg.tirion.timeoutSeconds, 90);

    const safe = redactConfig(cfg);
    assert.equal(safe.sonar.tokenConfigured, true);
    assert.equal("token" in safe.sonar, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ShiftLedger writes atomic checkpoints, deduplicates effects, and tolerates torn JSONL", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ng-ledger-"));
  try {
    assert.equal(readJsonIfExists(path.join(dir, "missing.json")), null);
    const samplePath = path.join(dir, "sample.json");
    writeJsonAtomic(samplePath, { ok: true, count: 3 });
    assert.deepEqual(readJsonIfExists(samplePath), { ok: true, count: 3 });

    const ledger = new ShiftLedger(path.join(dir, "shift-1"));
    assert.equal(ledger.readCheckpoint(), null);
    assert.deepEqual(ledger.readEffects(), []);

    const snap = ledger.writeCheckpoint({ status: "running", lastCompletedStep: 1 });
    assert.equal(snap.shiftId, "shift-1");
    assert.equal(ledger.readCheckpoint().lastCompletedStep, 1);

    const first = ledger.recordEffectOnce({
      idempotencyKey: "shift-1:step-1",
      stepId: "step-1-scout",
      stepNumber: 1,
      action: "scout.scan",
      payload: { count: 2 },
    });
    assert.equal(first.recorded, true);
    assert.equal(first.duplicatePrevented, false);
    assert.equal(ledger.hasCommittedEffect("shift-1:step-1"), true);

    const duplicate = ledger.recordEffectOnce({
      idempotencyKey: "shift-1:step-1",
      stepId: "step-1-scout",
      stepNumber: 1,
      action: "scout.scan",
    });
    assert.equal(duplicate.recorded, false);
    assert.equal(duplicate.duplicatePrevented, true);

    // Simulate a torn trailing line after abrupt SIGKILL
    fs.appendFileSync(ledger.effectsPath, '{"broken_json":', "utf8");
    const effects = ledger.readEffects();
    assert.equal(effects.length, 1);

    const audit = ledger.auditEffectUniqueness();
    assert.equal(audit.totalEffects, 1);
    assert.equal(audit.uniqueKeys, 1);
    assert.equal(audit.duplicateCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
