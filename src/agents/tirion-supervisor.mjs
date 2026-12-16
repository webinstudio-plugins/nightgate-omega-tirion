import fs from "node:fs";
import path from "node:path";
import {
  CommandSubagentRunner,
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
  createSubagentSessionReplay,
} from "@future-agi/omega-core";
import { traced } from "@future-agi/omega-sdk";

/**
 * Build headless Tirion CLI arguments for autonomous prompt execution.
 *
 * @param {object} options
 * @param {string} options.workspaceDir
 * @param {string} options.prompt
 * @param {string} [options.resultFile]
 * @param {string} [options.sessionId]
 * @param {string} [options.providerProfile]
 * @param {string} [options.baseModel]
 * @param {number} [options.timeoutSeconds]
 * @returns {string[]}
 */
export function buildTirionHeadlessArgs(options) {
  const args = [
    "--cd",
    options.workspaceDir,
    "--prompt",
    options.prompt,
    "--format",
    "jsonl",
    "--prompt-permission-mode",
    "auto-approve-ask",
    "--shell-sandbox",
    "best-effort",
    "--timeout",
    String(options.timeoutSeconds ?? 120),
  ];

  if (options.resultFile) {
    args.push("--result-file", options.resultFile);
  }
  if (options.sessionId) {
    args.push("--session-id", options.sessionId);
  }
  if (options.providerProfile) {
    args.push("--build-provider-profile", options.providerProfile);
  }
  if (options.baseModel) {
    args.push("--build-base-model", options.baseModel);
  }
  return args;
}

/**
 * Parse Tirion `--format jsonl` stdout into structured wire events.
 * Ignores blank or non-JSON diagnostic lines safely.
 *
 * @param {string} stdout
 */
export function parseTirionJsonlStream(stdout) {
  const events = [];
  const lines = String(stdout ?? "").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) {
      continue;
    }
    try {
      events.push(JSON.parse(line));
    } catch {
      // Ignore partial diagnostic text lines.
    }
  }
  return events;
}

/**
 * Snapshot candidate files before any autonomous edit so GateVerifierAgent
 * can restore exact pre-edit contents if verification fails.
 *
 * @param {string} repoRoot
 * @param {Array<object>} items
 */
export function captureRollbackSnapshots(repoRoot, items) {
  const snapshots = new Map();
  for (const item of items) {
    if (!item.file) {
      continue;
    }
    const absPath = path.resolve(repoRoot, item.file);
    if (fs.existsSync(absPath) && fs.statSync(absPath).isFile() && !snapshots.has(absPath)) {
      snapshots.set(absPath, fs.readFileSync(absPath, "utf8"));
    }
  }
  return snapshots;
}

/**
 * Restore pre-edit file contents from rollback snapshots.
 *
 * @param {Map<string, string>} snapshots
 */
export function restoreRollbackSnapshots(snapshots) {
  const restoredFiles = [];
  for (const [absPath, originalContent] of snapshots.entries()) {
    fs.writeFileSync(absPath, originalContent, "utf8");
    restoredFiles.push(absPath);
  }
  return restoredFiles;
}

/**
 * Build a deterministic, zero-API-key Node worker script string executed inside
 * Omega's `SubagentSupervisor` + `LocalSandbox` when `mode === "deterministic"`.
 * Produces a valid JSONL wire stream matching Tirion's schema envelope.
 *
 * @param {Array<object>} safeItems
 */
function buildDeterministicWorkerCode(safeItems) {
  const summaryPayload = JSON.stringify({
    count: safeItems.length,
    ids: safeItems.map((i) => i.id),
    files: Array.from(new Set(safeItems.map((i) => i.file).filter(Boolean))),
  });
  return [
    `const summary = ${summaryPayload};`,
    `console.log(JSON.stringify({ type: "stream_header", schema_version: 1, worker: "nightgate-deterministic-tirion-adapter" }));`,
    `console.log(JSON.stringify({ type: "remediation_plan", items: summary.ids, files: summary.files }));`,
    `console.log(JSON.stringify({ type: "turn_completed", status: "ok", processed: summary.count }));`,
  ].join("\n");
}

/**
 * Build a concise prompt for real headless Tirion execution.
 *
 * @param {Array<object>} safeItems
 */
export function buildRemediationPrompt(safeItems) {
  const bullets = safeItems
    .map((item) => `- [${item.category}] ${item.file}${item.line ? `:${item.line}` : ""} — ${item.message}`)
    .join("\n");
  return [
    "You are NightGate's Tirion worker. Inspect and fix ONLY the low-risk items below.",
    "Do NOT edit auth, crypto, secret, or schema files. Keep tests passing.",
    bullets || "- Perform a quick maintainability audit of target-service/src and confirm zero issues.",
  ].join("\n");
}

/**
 * Specialist Agent 3: TirionWorkerSupervisor (Omega Cookbook 52 Pattern)
 * Supervises headless Tirion CLI (or deterministic keyless adapter) using
 * Omega's `CommandSubagentRunner`, `SubagentSupervisor`, `FileSubagentSessionStore`,
 * `LocalSandbox`, and `createSubagentSessionReplay`.
 */
export class TirionWorkerSupervisor {
  /**
   * @param {object} options
   * @param {string} options.repoRoot
   * @param {string} options.shiftDir
   * @param {"deterministic" | "tirion"} [options.mode]
   * @param {string} [options.tirionBin]
   * @param {string} [options.providerProfile]
   * @param {string} [options.baseModel]
   * @param {number} [options.timeoutSeconds]
   * @param {object} [options.traceSink]
   */
  constructor(options) {
    this.id = "tirion-worker-supervisor";
    this.repoRoot = path.resolve(options.repoRoot);
    this.shiftDir = path.resolve(options.shiftDir);
    this.mode = options.mode === "tirion" ? "tirion" : "deterministic";
    this.tirionBin = options.tirionBin ?? "tirion";
    this.providerProfile = options.providerProfile ?? "";
    this.baseModel = options.baseModel ?? "";
    this.timeoutSeconds = options.timeoutSeconds ?? 120;
    this.traceSink = options.traceSink;

    this.sessionStorePath = path.join(this.shiftDir, "omega-subagent-sessions.json");
    this.dispatch = traced(this._dispatch.bind(this), {
      name: "nightgate.agent.tirion-supervisor",
      kind: "tool",
    });
  }

  /**
   * Execute supervised remediation for `safeAutofix` findings and return structured
   * Omega SubagentSessionReplay + Tirion wire events + rollback snapshots.
   *
   * @param {Array<object>} safeItems
   * @param {object} [context]
   * @param {string} [context.runId]
   * @param {string} [context.shiftId]
   */
  async _dispatch(safeItems = [], context = {}) {
    fs.mkdirSync(this.shiftDir, { recursive: true });
    const snapshots = captureRollbackSnapshots(this.repoRoot, safeItems);

    const store = new FileSubagentSessionStore(this.sessionStorePath);
    const runner = new CommandSubagentRunner({
      defaultTimeoutMs: this.timeoutSeconds * 1000,
      previewChars: 2000,
    });
    const supervisor = new SubagentSupervisor({
      runner,
      store,
      supervisorId: `nightgate-sup-${context.shiftId ?? "default"}`,
      maxDepth: 2,
      maxConcurrent: 2,
    });
    const sandbox = new LocalSandbox(this.repoRoot);

    try {
      const profile = this._buildProfile(safeItems, context);
      const started = await supervisor.start({
        task: `Remediate ${safeItems.length} SAFE_AUTOFIX finding(s) in ${this.mode} mode`,
        profile,
        sandbox,
        trace: this.traceSink,
        parent: {
          runId: context.runId ?? `run-${Date.now()}`,
          agentId: this.id,
          sessionId: context.shiftId,
        },
        metadata: {
          nightgateMode: this.mode,
          safeItemCount: safeItems.length,
        },
      });

      const completed = await supervisor.wait(started.id);
      const replay = createSubagentSessionReplay(completed);
      const wireEvents = parseTirionJsonlStream(completed.result?.stdout ?? "");

      return {
        agentId: this.id,
        mode: this.mode,
        sessionId: completed.id,
        status: completed.status,
        exitCode: completed.result?.exitCode ?? -1,
        durationMs: completed.result?.durationMs ?? 0,
        processedItems: safeItems.map((item) => item.id),
        wireEventCount: wireEvents.length,
        wireEvents,
        replayProtocol: replay.protocol,
        replaySummary: replay.summary,
        rollbackSnapshotCount: snapshots.size,
        snapshots,
      };
    } finally {
      supervisor.dispose();
    }
  }

  /**
   * Create the Omega SubagentProfile targeting either live `tirion` CLI or
   * deterministic Node adapter.
   *
   * @param {Array<object>} safeItems
   * @param {object} context
   */
  _buildProfile(safeItems, context) {
    if (this.mode === "tirion") {
      const resultFile = path.join(this.shiftDir, "tirion-result.json");
      const prompt = buildRemediationPrompt(safeItems);
      const args = buildTirionHeadlessArgs({
        workspaceDir: this.repoRoot,
        prompt,
        resultFile,
        sessionId: context.shiftId ? `ng-${context.shiftId.replace(/[^A-Za-z0-9._-]/g, "-")}` : undefined,
        providerProfile: this.providerProfile,
        baseModel: this.baseModel,
        timeoutSeconds: this.timeoutSeconds,
      });

      return createShellSubagentProfile({
        id: "tirion-headless-worker",
        name: "Tirion Headless Remediation Worker",
        runtime: "code-agent",
        command: this.tirionBin,
        args,
        cwd: this.repoRoot,
        timeoutMs: this.timeoutSeconds * 1000,
        description: "Headless Tirion CLI agent supervised via Omega SubagentSupervisor",
      });
    }

    const workerCode = buildDeterministicWorkerCode(safeItems);
    return createShellSubagentProfile({
      id: "tirion-deterministic-worker",
      name: "NightGate Deterministic Tirion Worker",
      runtime: "code-agent",
      command: process.execPath,
      args: ["-e", workerCode],
      cwd: this.repoRoot,
      timeoutMs: 30000,
      description: "Zero-API-key deterministic worker supervised by Omega SubagentSupervisor",
    });
  }
}
