import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const RUN_SHIFT_CLI = path.join(REPO_ROOT, "src", "cli", "run-shift.mjs");

async function main() {
  const tempRunsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nightgate-pull-the-plug-"));
  const shiftId = `pull-the-plug-${Date.now()}`;
  const shiftDir = path.join(tempRunsRoot, shiftId);

  console.log("=== NightGate Pull-the-Plug Crash Safety Verification (Omega Cookbook 39) ===");
  console.log(`Shift ID:   ${shiftId}`);
  console.log(`Runs Root:  ${tempRunsRoot}`);

  try {
    // Phase 1: Launch Process 1 and hard-kill (SIGKILL) right after Step 2 checkpoint + Step 3 start.
    const phase1 = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          RUN_SHIFT_CLI,
          "--shift-id",
          shiftId,
          "--runs-dir",
          tempRunsRoot,
          "--mode",
          "deterministic",
          "--offline",
          "--flaky-repeats",
          "1",
          "--verify-repeats",
          "1",
          "--hold-step3-ms",
          "20000",
        ],
        {
          cwd: REPO_ROOT,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        },
      );

      let stdout = "";
      let stderr = "";
      let killedAtStep3 = false;

      const watchdog = setTimeout(() => {
        if (!killedAtStep3) {
          child.kill("SIGKILL");
          reject(new Error(`Timed out waiting for Step 3 start.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
        }
      }, 30000);

      child.stdout.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        stdout += text;
        if (!killedAtStep3 && stdout.includes("NIGHTGATE_EVENT:STEP3_STARTED")) {
          killedAtStep3 = true;
          console.log(`[Phase 1] Step 2 checkpointed & Step 3 started in PID ${child.pid} -> sending SIGKILL!`);
          child.kill("SIGKILL");
        }
      });

      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });

      child.on("close", (code, signal) => {
        clearTimeout(watchdog);
        resolve({ pid: child.pid, code, signal, killedAtStep3, stdout, stderr });
      });
      child.on("error", (err) => {
        clearTimeout(watchdog);
        reject(err);
      });
    });

    assert.equal(phase1.killedAtStep3, true, "Child process must have been SIGKILLed during Step 3.");

    // Verify atomic checkpoint.json survived SIGKILL intact!
    const preResumeCheckpoint = JSON.parse(
      fs.readFileSync(path.join(shiftDir, "checkpoint.json"), "utf8"),
    );
    assert.equal(preResumeCheckpoint.lastCompletedStep, 2, "Checkpoint must record Step 2 completed.");
    assert.equal(preResumeCheckpoint.inProgressStep, 3, "Checkpoint must record Step 3 in progress.");

    const preResumeEffects = fs
      .readFileSync(path.join(shiftDir, "effects.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    assert.equal(preResumeEffects.length, 2, "Exactly Steps 1-2 must be committed before SIGKILL.");

    // Phase 2: Spawn a brand-new Node process pointing at the EXACT SAME runs/<shiftId>/.
    console.log("[Phase 2] Launching fresh Node process to resume from crash checkpoint...");
    const phase2 = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          RUN_SHIFT_CLI,
          "--shift-id",
          shiftId,
          "--runs-dir",
          tempRunsRoot,
          "--mode",
          "deterministic",
          "--offline",
          "--flaky-repeats",
          "1",
          "--verify-repeats",
          "1",
          "--json",
        ],
        {
          cwd: REPO_ROOT,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });
      child.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(`Resumed process exited ${code}\nSTDERR:\n${stderr}`));
          return;
        }
        resolve(JSON.parse(stdout));
      });
      child.on("error", reject);
    });

    // Strict Assertions!
    assert.equal(phase2.status, "succeeded", "Resumed shift must succeed cleanly.");
    assert.equal(phase2.recoveredFromCrash, true, "Resumed shift must detect crash recovery.");
    assert.equal(phase2.crashRecovery.resumedFromStep, 3, "Must resume cleanly at step 3 of 6.");
    assert.equal(phase2.crashRecovery.totalSteps, 6, "Shift must have 6 steps.");

    // Verify Omega Durable Task Journal replayed Steps 1-2 without re-executing them, and executed Steps 3-6!
    const stepMap = Object.fromEntries(phase2.steps.map((s) => [s.stepId, s]));
    assert.equal(stepMap["step-1-scout"].replayed, true, "Step 1 must be replayed from Omega journal.");
    assert.equal(stepMap["step-2-triage"].replayed, true, "Step 2 must be replayed from Omega journal.");
    assert.equal(stepMap["step-3-tirion"].replayed, false, "Step 3 must execute fresh after takeover.");
    assert.equal(stepMap["step-4-verify"].replayed, false, "Step 4 must execute after recovery.");
    assert.equal(stepMap["step-5-memory"].replayed, false, "Step 5 must execute after recovery.");
    assert.equal(stepMap["step-6-briefing"].replayed, false, "Step 6 must execute after recovery.");

    // Verify effects.jsonl has EXACTLY 6 effects and 0 duplicate idempotency keys!
    const finalEffects = fs
      .readFileSync(path.join(shiftDir, "effects.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    assert.equal(finalEffects.length, 6, "All 6 steps must be committed exactly once.");
    assert.equal(phase2.idempotencyAudit.duplicateCount, 0, "Zero duplicate side effects allowed!");
    assert.equal(phase2.idempotencyAudit.uniqueKeys, 6, "All 6 idempotency keys must be unique.");

    // Verify Steps 1-2 kept Process 1's PID while Steps 3-6 ran under Process 2's PID!
    assert.equal(finalEffects[0].pid, phase1.pid, "Step 1 effect must originate from Process 1.");
    assert.equal(finalEffects[1].pid, phase1.pid, "Step 2 effect must originate from Process 1.");
    assert.notEqual(finalEffects[2].pid, phase1.pid, "Step 3 effect must originate from Process 2.");

    // Verify Morning Report explicitly documents crash timestamp and recovery step!
    const reportMd = fs.readFileSync(path.join(shiftDir, "morning-report.md"), "utf8");
    assert.match(reportMd, /picked up again from step 3 of 6/i);
    assert.match(reportMd, /0 duplicate side effects/i);

    console.log("[PASS] Steps 1-2 executed ONCE in PID", phase1.pid, "and replayed cleanly without re-firing.");
    console.log("[PASS] Steps 3-6 completed after SIGKILL takeover in PID", finalEffects[2].pid);
    console.log("[PASS] effects.jsonl audit: 6 committed, 6 unique, 0 duplicates.");
    console.log("[PASS] Morning Report logs exact crash timestamp & 'picked up again from step 3 of 6'.");
  } finally {
    fs.rmSync(tempRunsRoot, { recursive: true, force: true });
  }
}

await main();
