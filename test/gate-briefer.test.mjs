import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GateVerifierAgent } from "../src/agents/gate-verifier-agent.mjs";
import {
  MorningBrieferAgent,
  appendShiftLog,
  renderMorningReportMarkdown,
} from "../src/agents/morning-briefer-agent.mjs";
import { SonarQubeClient } from "../src/core/sonarqube-client.mjs";

test("GateVerifierAgent approves healthy runs and reverts files when Quality Gate or tests fail", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ng-gate-"));
  try {
    const editedFile = path.join(tmp, "demo.mjs");
    fs.writeFileSync(editedFile, "export const v = 2;\n", "utf8");
    const snapshots = new Map([[editedFile, "export const v = 1;\n"]]);

    const okClient = new SonarQubeClient({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({
          projectStatus: { status: "OK", conditions: [] },
          issues: [],
          component: { measures: [{ metric: "coverage", value: "91.0" }] },
        }),
      }),
      execImpl: async () => ({ stdout: JSON.stringify({ data: { phase: "disabled", message: "off" } }) }),
    });

    const verifierPass = new GateVerifierAgent({
      sonarClient: okClient,
      targetServiceDir: path.resolve(process.cwd(), "target-service"),
      verifyRepeats: 1,
      execImpl: async () => ({ stdout: "ok" }),
    });
    const passRes = await verifierPass.verify({
      snapshots,
      offline: false,
      workerResult: { status: "succeeded" },
    });
    assert.equal(passRes.verdict, "APPROVED_READY");
    assert.equal(passRes.passed, true);
    assert.equal(passRes.revertedFiles.length, 0);
    assert.equal(fs.readFileSync(editedFile, "utf8"), "export const v = 2;\n");

    // Simulate failed quality gate + worker failure -> must revert file!
    const verifierFail = new GateVerifierAgent({
      sonarClient: okClient,
      targetServiceDir: path.resolve(process.cwd(), "target-service"),
      verifyRepeats: 1,
      execImpl: async () => {
        throw new Error("assertion failed");
      },
    });
    const failRes = await verifierFail.verify({
      snapshots,
      offline: false,
      simulateGateFailure: true,
      workerResult: { status: "failed" },
    });
    assert.equal(failRes.verdict, "BLOCKED_REVERTED");
    assert.equal(failRes.passed, false);
    assert.equal(failRes.blockingReasons.length, 3);
    assert.equal(failRes.revertedFiles.length, 1);
    assert.equal(fs.readFileSync(editedFile, "utf8"), "export const v = 1;\n");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("MorningBrieferAgent writes markdown, json, and log including crash recovery and blocked items", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ng-brief-"));
  try {
    const shiftDir = path.join(tmp, "shift-99");
    const briefer = new MorningBrieferAgent({ runsRoot: tmp, shiftDir });
    const out = await briefer.brief({
      shiftId: "shift-99",
      mode: "deterministic",
      sonarDashboardUrl: "https://sonarcloud.io/project/overview?id=test",
      vortex: { phase: "disabled", message: "Vortex disabled; using direct Web API" },
      scout: {
        summary: { totalFindings: 2 },
        flakyTests: { flaky: false },
        docsDrift: { findings: [] },
      },
      triage: {
        safeAutofix: [{ file: "target-service/docs/API.md", message: "Added symbol doc" }],
        needsHuman: [
          {
            file: "target-service/src/auth-guard.mjs",
            severity: "HIGH",
            message: "HMAC review",
            riskReason: "Protected auth path",
            recommendedAction: "Manual security review",
          },
        ],
      },
      worker: {
        sessionId: "sess-1",
        replayProtocol: "omega-subagent-session-replay/v0",
        wireEventCount: 3,
        durationMs: 42,
      },
      verification: {
        verdict: "APPROVED_READY",
        passed: true,
        qualityGate: { status: "OK" },
        testVerification: { passedRuns: 2, repeats: 2 },
        measures: { coverage: "94.0", bugs: "0", vulnerabilities: "0", code_smells: "0" },
        blockingReasons: [],
        revertedFiles: [],
      },
      crashRecovery: {
        recovered: true,
        previousPid: 43210,
        crashedAt: "2026-12-17T02:00:00.000Z",
        recoveredAt: "2026-12-17T02:00:02.000Z",
        resumedFromStep: 3,
        totalSteps: 6,
        replayedStepIds: ["step-1-scout", "step-2-triage"],
      },
      idempotencyAudit: { totalEffects: 6, uniqueKeys: 6, duplicateCount: 0 },
    });

    assert.equal(fs.existsSync(out.shiftMdPath), true);
    assert.equal(fs.existsSync(out.latestJsonPath), true);
    assert.equal(fs.existsSync(out.logPath), true);

    const md = fs.readFileSync(out.shiftMdPath, "utf8");
    assert.match(md, /picked up again from step 3 of 6/i);
    assert.match(md, /0 duplicate side effects/i);
    assert.match(md, /NEEDS_HUMAN/);
    assert.match(md, /auth-guard\.mjs/);

    const cleanMd = renderMorningReportMarkdown({
      shiftId: "clean-1",
      generatedAt: "2026-12-17T00:00:00.000Z",
      mode: "deterministic",
      sonarDashboardUrl: "https://sonarcloud.io",
      crashRecovery: null,
      idempotencyAudit: { totalEffects: 6, uniqueKeys: 6, duplicateCount: 0 },
      verification: { verdict: "APPROVED_READY", passed: true, qualityGate: { status: "OK" } },
      triage: { safeAutofix: [], needsHuman: [] },
    });
    assert.match(cleanMd, /No unexpected crashes/i);
    const line = appendShiftLog(path.join(tmp, "extra.log"), "INFO", "hello");
    assert.match(line, /\[INFO\] hello/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
