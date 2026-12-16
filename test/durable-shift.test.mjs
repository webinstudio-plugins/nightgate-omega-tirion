import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  FileOmegaDurableTaskJournalStore,
  omegaDurableTaskStepIdempotencyKey,
} from "@future-agi/omega-core";
import { loadNightGateConfig } from "../src/config/env.mjs";
import { ShiftLedger } from "../src/core/ledger.mjs";
import { NightGateMemoryHub } from "../src/core/memory-hub.mjs";
import { SHIFT_STEPS, runDurableNightShift } from "../src/core/durable-orchestrator.mjs";

test("NightGateMemoryHub persists memories atomically and reloads them in a fresh instance", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ng-memhub-"));
  try {
    const snapPath = path.join(tmp, "mem.json");
    const hub1 = new NightGateMemoryHub({ snapshotPath: snapPath });
    assert.equal(await hub1.load(), 0);
    await hub1.remember({
      agentId: "scout-agent",
      content: "Retry scheduler jitter eliminated using injectable clock",
      tags: ["flaky-test"],
    });

    const hub2 = new NightGateMemoryHub({ snapshotPath: snapPath });
    const count = await hub2.load();
    assert.equal(count, 1);
    const hits = await hub2.recall("retry scheduler clock", 3);
    assert.equal(hits.length, 1);
    assert.match(hits[0].content, /injectable clock/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runDurableNightShift runs all 6 steps and escalates injected auth findings to NEEDS_HUMAN", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ng-shift-"));
  try {
    const config = loadNightGateConfig({
      repoRoot: process.cwd(),
      env: { NIGHTGATE_RUNS_DIR: tmp, NIGHTGATE_MODE: "deterministic" },
    });
    const events = [];
    const result = await runDurableNightShift({
      config,
      shiftId: "unit-shift-1",
      offline: true,
      flakyRepeats: 1,
      verifyRepeats: 1,
      injectedFindings: [
        {
          id: "inj-auth-1",
          category: "security",
          severity: "CRITICAL",
          file: "target-service/src/auth-guard.mjs",
          message: "Rotate webhook signing key manually",
        },
      ],
      onLifecycleEvent: (name) => events.push(name),
    });

    assert.equal(result.status, "succeeded");
    assert.equal(result.recoveredFromCrash, false);
    assert.equal(result.idempotencyAudit.duplicateCount, 0);
    assert.equal(result.idempotencyAudit.uniqueKeys, 6);
    assert.equal(events.includes("STEP3_STARTED"), true);

    const reportMd = fs.readFileSync(result.briefing.shiftMdPath, "utf8");
    assert.match(reportMd, /NEEDS_HUMAN/);
    assert.match(reportMd, /auth-guard\.mjs/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runDurableNightShift recovers from simulated Step 3 crash without re-running Steps 1-2", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ng-recover-"));
  try {
    const shiftId = "unit-recover-1";
    const shiftDir = path.join(tmp, shiftId);
    fs.mkdirSync(shiftDir, { recursive: true });

    const ledger = new ShiftLedger(shiftDir, { shiftId });
    const journal = new FileOmegaDurableTaskJournalStore(
      path.join(shiftDir, "omega-durable-journal.jsonl"),
    );

    // Pre-populate Steps 1-2 as succeeded + Step 3 as started (interrupted mid-step!)
    const taskId = `nightgate-shift-${shiftId}`;
    await journal.save({
      taskId,
      epochId: shiftId,
      stepId: SHIFT_STEPS[0].id,
      idempotencyKey: omegaDurableTaskStepIdempotencyKey({ taskId, epochId: shiftId, stepId: SHIFT_STEPS[0].id }),
      stepKind: "activity",
      status: "succeeded",
      result: {
        sonar: { dashboardUrl: "https://sonarcloud.io", vortex: { phase: "offline", message: "offline" } },
        flakyTests: { flaky: false },
        docsDrift: { findings: [] },
        findings: [],
        summary: { totalFindings: 0 },
      },
      metadata: { sequence: 1 },
    });
    await journal.save({
      taskId,
      epochId: shiftId,
      stepId: SHIFT_STEPS[1].id,
      idempotencyKey: omegaDurableTaskStepIdempotencyKey({ taskId, epochId: shiftId, stepId: SHIFT_STEPS[1].id }),
      stepKind: "activity",
      status: "succeeded",
      result: { safeAutofix: [], needsHuman: [], policySummary: { totalInput: 0 } },
      metadata: { sequence: 2 },
    });
    await journal.save({
      taskId,
      epochId: shiftId,
      stepId: SHIFT_STEPS[2].id,
      idempotencyKey: omegaDurableTaskStepIdempotencyKey({ taskId, epochId: shiftId, stepId: SHIFT_STEPS[2].id }),
      stepKind: "activity",
      status: "started",
      metadata: { sequence: 3 },
    });

    ledger.recordEffectOnce({ idempotencyKey: `${shiftId}:step-1:scout`, stepId: SHIFT_STEPS[0].id, stepNumber: 1, action: "scout.scan" });
    ledger.recordEffectOnce({ idempotencyKey: `${shiftId}:step-2:triage`, stepId: SHIFT_STEPS[1].id, stepNumber: 2, action: "triage.classify" });
    ledger.writeCheckpoint({ status: "running", lastCompletedStep: 2, inProgressStep: 3, inProgressStepId: SHIFT_STEPS[2].id });

    const config = loadNightGateConfig({
      repoRoot: process.cwd(),
      env: { NIGHTGATE_RUNS_DIR: tmp, NIGHTGATE_MODE: "deterministic" },
    });
    const recovered = await runDurableNightShift({
      config,
      shiftId,
      offline: true,
      flakyRepeats: 1,
      verifyRepeats: 1,
    });

    assert.equal(recovered.status, "succeeded");
    assert.equal(recovered.recoveredFromCrash, true);
    assert.equal(recovered.crashRecovery.resumedFromStep, 3);
    assert.equal(recovered.idempotencyAudit.duplicateCount, 0);
    assert.equal(recovered.idempotencyAudit.uniqueKeys, 6);
    assert.equal(recovered.steps[0].replayed, true);
    assert.equal(recovered.steps[1].replayed, true);
    assert.equal(recovered.steps[2].replayed, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
