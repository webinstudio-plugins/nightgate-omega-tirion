import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  TirionWorkerSupervisor,
  buildRemediationPrompt,
  buildTirionHeadlessArgs,
  captureRollbackSnapshots,
  parseTirionJsonlStream,
  restoreRollbackSnapshots,
} from "../src/agents/tirion-supervisor.mjs";

test("buildTirionHeadlessArgs builds canonical headless JSONL flags", () => {
  const args = buildTirionHeadlessArgs({
    workspaceDir: "/repo",
    prompt: "Fix smells",
    resultFile: "/runs/result.json",
    sessionId: "ng-shift-1",
    providerProfile: "ollama",
    baseModel: "qwen3.6:35b-a3b",
    timeoutSeconds: 90,
  });
  assert.equal(args.includes("--prompt"), true);
  assert.equal(args.includes("jsonl"), true);
  assert.equal(args.includes("auto-approve-ask"), true);
  assert.equal(args.includes("--result-file"), true);
  assert.equal(args.includes("--session-id"), true);
  assert.equal(args.includes("--build-provider-profile"), true);
  assert.equal(args.includes("--build-base-model"), true);
});

test("parseTirionJsonlStream extracts JSON events and ignores plain diagnostic lines", () => {
  const events = parseTirionJsonlStream(
    [
      "diagnostic: starting session",
      JSON.stringify({ type: "stream_header", schema_version: 1 }),
      "{malformed json",
      JSON.stringify({ type: "turn_completed", status: "ok" }),
    ].join("\n"),
  );
  assert.equal(events.length, 2);
  assert.equal(events[0].type, "stream_header");
  assert.equal(events[1].type, "turn_completed");
});

test("buildRemediationPrompt and rollback snapshot helpers restore edited files", () => {
  const prompt = buildRemediationPrompt([
    { category: "code_smell", file: "target-service/src/a.mjs", line: 12, message: "Replace var" },
  ]);
  assert.match(prompt, /target-service\/src\/a\.mjs:12/);
  assert.match(buildRemediationPrompt([]), /maintainability audit/i);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ng-snap-"));
  try {
    const filePath = path.join(tmp, "sample.mjs");
    fs.writeFileSync(filePath, "export const x = 1;\n", "utf8");
    const snaps = captureRollbackSnapshots(tmp, [{ file: "sample.mjs" }]);
    assert.equal(snaps.size, 1);

    fs.writeFileSync(filePath, "export const x = 999;\n", "utf8");
    const restored = restoreRollbackSnapshots(snaps);
    assert.equal(restored.length, 1);
    assert.equal(fs.readFileSync(filePath, "utf8"), "export const x = 1;\n");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("TirionWorkerSupervisor supervises deterministic worker via Omega SubagentSupervisor", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ng-sup-"));
  try {
    const supervisor = new TirionWorkerSupervisor({
      repoRoot: process.cwd(),
      shiftDir: tmp,
      mode: "deterministic",
    });
    const res = await supervisor.dispatch(
      [{ id: "fix-1", category: "docs_drift", file: "target-service/docs/API.md", message: "Sync docs" }],
      { shiftId: "sup-test-1", runId: "run-sup-1" },
    );
    assert.equal(res.status, "succeeded");
    assert.equal(res.exitCode, 0);
    assert.equal(res.wireEventCount, 3);
    assert.equal(res.replayProtocol, "omega-subagent-session-replay/v0");
    assert.equal(fs.existsSync(path.join(tmp, "omega-subagent-sessions.json")), true);

    // Also verify tirion-mode profile construction without launching external binary
    const liveSup = new TirionWorkerSupervisor({
      repoRoot: process.cwd(),
      shiftDir: tmp,
      mode: "tirion",
      tirionBin: "tirion",
      providerProfile: "ollama",
      baseModel: "qwen3.6:35b-a3b",
    });
    const liveProfile = liveSup._buildProfile([], { shiftId: "live-1" });
    assert.equal(liveProfile.command, "tirion");
    assert.equal(liveProfile.args.includes("jsonl"), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
