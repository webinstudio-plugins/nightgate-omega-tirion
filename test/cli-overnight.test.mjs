import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseShiftArgs, runShiftCli } from "../src/cli/run-shift.mjs";
import { parseOvernightArgs, runOvernightPatrol } from "../src/cli/overnight-shift.mjs";

test("parseShiftArgs and parseOvernightArgs parse all supported CLI flags", () => {
  const s = parseShiftArgs([
    "--shift-id",
    "s1",
    "--mode",
    "deterministic",
    "--runs-dir",
    "tmp-runs",
    "--hold-step3-ms",
    "50",
    "--flaky-repeats",
    "3",
    "--verify-repeats",
    "2",
    "--offline",
    "--simulate-gate-failure",
    "--json",
  ]);
  assert.equal(s.shiftId, "s1");
  assert.equal(s.mode, "deterministic");
  assert.equal(s.holdStep3Ms, 50);
  assert.equal(s.offline, true);
  assert.equal(s.simulateGateFailure, true);
  assert.equal(s.json, true);

  const o = parseOvernightArgs([
    "--hours",
    "6.5",
    "--interval-minutes",
    "15",
    "--crash-at-cycle",
    "12",
    "--shift-id",
    "night-01",
    "--flaky-repeats",
    "2",
  ]);
  assert.equal(o.hours, 6.5);
  assert.equal(o.effectiveIntervalMs, 900_000);
  assert.equal(o.plannedCycles, 27);
  assert.equal(o.crashAtCycle, 12);
});

test("runShiftCli and runOvernightPatrol execute end-to-end including mid-shift crash drill", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ng-cli-"));
  try {
    const single = await runShiftCli(
      ["--shift-id", "cli-single", "--runs-dir", tmp, "--offline", "--flaky-repeats", "1", "--verify-repeats", "1"],
      { repoRoot: process.cwd() },
    );
    assert.equal(single.status, "succeeded");
    assert.equal(single.idempotencyAudit.duplicateCount, 0);

    const patrol = await runOvernightPatrol(
      [
        "--shift-id",
        "cli-patrol",
        "--runs-dir",
        tmp,
        "--cycles",
        "2",
        "--interval-seconds",
        "0.2",
        "--crash-at-cycle",
        "2",
        "--flaky-repeats",
        "1",
        "--offline",
      ],
      { repoRoot: process.cwd() },
    );
    assert.equal(patrol.cycles.length, 2);
    assert.equal(patrol.crashDrill.verifiedZeroDuplicates, true);
    assert.equal(patrol.crashDrill.resumedFromStep, 3);
    assert.equal(fs.existsSync(path.join(tmp, "morning-report.md")), true);
    assert.equal(fs.existsSync(path.join(tmp, "night-shift-events.jsonl")), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
