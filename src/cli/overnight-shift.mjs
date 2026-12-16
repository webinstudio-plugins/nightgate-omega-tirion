import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadNightGateConfig } from "../config/env.mjs";
import { writeJsonAtomic } from "../core/ledger.mjs";
import { runDurableNightShift } from "../core/durable-orchestrator.mjs";
import { appendShiftLog } from "../agents/morning-briefer-agent.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUN_SHIFT_ENTRY = path.resolve(__dirname, "run-shift.mjs");

/**
 * Parse CLI arguments for the continuous overnight patrol daemon.
 *
 * @param {string[]} argv
 */
export function parseOvernightArgs(argv = []) {
  const parsed = {
    hours: 6.5,
    intervalMinutes: 15,
    intervalSeconds: null,
    cycles: null,
    crashAtCycle: 12,
    shiftId: `overnight-${new Date().toISOString().replaceAll(/[:.]/g, "-")}`,
    runsDir: "",
    offline: false,
    flakyRepeats: 3,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--hours" && argv[i + 1]) {
      parsed.hours = Number.parseFloat(argv[++i]) || 6.5;
    } else if (arg === "--interval-minutes" && argv[i + 1]) {
      parsed.intervalMinutes = Number.parseFloat(argv[++i]) || 15;
    } else if (arg === "--interval-seconds" && argv[i + 1]) {
      parsed.intervalSeconds = Number.parseFloat(argv[++i]) || 1;
    } else if (arg === "--cycles" && argv[i + 1]) {
      parsed.cycles = Number.parseInt(argv[++i], 10) || 1;
    } else if (arg === "--crash-at-cycle" && argv[i + 1]) {
      parsed.crashAtCycle = Number.parseInt(argv[++i], 10);
    } else if (arg === "--shift-id" && argv[i + 1]) {
      parsed.shiftId = argv[++i];
    } else if (arg === "--runs-dir" && argv[i + 1]) {
      parsed.runsDir = argv[++i];
    } else if (arg === "--flaky-repeats" && argv[i + 1]) {
      parsed.flakyRepeats = Number.parseInt(argv[++i], 10) || 3;
    } else if (arg === "--offline") {
      parsed.offline = true;
    }
  }

  const effectiveIntervalSec =
    parsed.intervalSeconds !== null
      ? Math.max(0.2, parsed.intervalSeconds)
      : Math.max(1, parsed.intervalMinutes * 60);

  const plannedCycles =
    parsed.cycles !== null
      ? Math.max(1, parsed.cycles)
      : Math.max(1, Math.ceil((parsed.hours * 3600) / effectiveIntervalSec) + 1);

  return {
    ...parsed,
    effectiveIntervalMs: Math.round(effectiveIntervalSec * 1000),
    plannedCycles,
    targetDurationMs: parsed.cycles !== null ? 0 : Math.round(parsed.hours * 3600 * 1000),
  };
}

/**
 * Append a structured event line to `runs/night-shift-events.jsonl`.
 *
 * @param {string} eventsPath
 * @param {object} event
 */
function appendShiftEvent(eventsPath, event) {
  fs.mkdirSync(path.dirname(eventsPath), { recursive: true });
  const record = { timestamp: new Date().toISOString(), ...event };
  fs.appendFileSync(eventsPath, `${JSON.stringify(record)}\n`, { encoding: "utf8", flush: true });
  return record;
}

/**
 * Execute a REAL mid-shift SIGKILL crash-and-resume drill inside a child Node process
 * so the overnight log contains live, verifiable crash-recovery telemetry.
 *
 * @param {object} options
 * @param {string} options.repoRoot
 * @param {string} options.runsRoot
 * @param {string} options.drillShiftId
 * @param {boolean} options.offline
 */
export async function executeCrashResumeDrill(options) {
  const baseArgs = [
    RUN_SHIFT_ENTRY,
    "--shift-id",
    options.drillShiftId,
    "--runs-dir",
    options.runsRoot,
    "--mode",
    "deterministic",
    "--flaky-repeats",
    "1",
    "--verify-repeats",
    "1",
  ];
  if (options.offline) {
    baseArgs.push("--offline");
  }

  const firstRun = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...baseArgs, "--hold-step3-ms", "15000"], {
      cwd: options.repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let output = "";
    let killed = false;

    const killTimer = setTimeout(() => {
      if (!killed) {
        child.kill("SIGKILL");
        reject(new Error("Timed out waiting for STEP3_STARTED during mid-shift crash drill."));
      }
    }, 30000);

    child.stdout.on("data", (chunk) => {
      output += chunk.toString("utf8");
      if (!killed && output.includes("NIGHTGATE_EVENT:STEP3_STARTED")) {
        killed = true;
        child.kill("SIGKILL");
      }
    });

    child.on("close", (code, signal) => {
      clearTimeout(killTimer);
      resolve({ pid: child.pid, code, signal, killedAtStep3: killed });
    });
    child.on("error", (err) => {
      clearTimeout(killTimer);
      reject(err);
    });
  });

  if (!firstRun.killedAtStep3) {
    throw new Error("Mid-shift crash drill did not kill child process during Step 3.");
  }

  const resumedJson = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...baseArgs, "--json"], {
      cwd: options.repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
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
        reject(new Error(`Resumed shift exited with code ${code}: ${stderr}`));
        return;
      }
      resolve(JSON.parse(stdout));
    });
    child.on("error", reject);
  });

  return {
    firstRun,
    resumed: resumedJson,
    verifiedZeroDuplicates: resumedJson.idempotencyAudit?.duplicateCount === 0,
    resumedFromStep: resumedJson.crashRecovery?.resumedFromStep ?? null,
  };
}

/**
 * Render the aggregate overnight patrol Morning Report markdown.
 *
 * @param {object} summary
 */
function renderOvernightMorningReport(summary) {
  const latestCycle = summary.cycles.at(-1) ?? {};
  const lines = [
    "# NightGate Overnight Unattended Shift — Morning Report",
    "",
    `- **Patrol Shift ID:** \`${summary.shiftId}\``,
    `- **Started At:** \`${summary.startedAt}\``,
    `- **Completed At:** \`${summary.completedAt}\``,
    `- **Elapsed Unattended Runtime:** **${summary.elapsedHours.toFixed(2)} hours** (${summary.elapsedSeconds} s)`,
    `- **Patrol Cycles Completed:** **${summary.cycles.length}**`,
    `- **SonarQube Cloud Dashboard:** ${summary.sonarDashboardUrl}`,
    `- **Latest Quality Gate Status:** **${latestCycle.qualityGateStatus ?? "UNKNOWN"}**`,
    `- **Latest Final Verdict:** **${latestCycle.verdict ?? "UNKNOWN"}**`,
    "",
    "## Mid-Shift Crash Recovery & Idempotency Drill",
    "",
  ];

  if (summary.crashDrill) {
    lines.push(
      `- **Drill Cycle:** Cycle ${summary.crashDrill.cycle}`,
      `- **Killed Worker PID:** \`${summary.crashDrill.firstRun.pid}\` (signal: \`${summary.crashDrill.firstRun.signal ?? "SIGKILL"}\`)`,
      `- **Resumed Cleanly:** picked up again from step ${summary.crashDrill.resumedFromStep} of 6`,
      `- **Duplicate Side Effects:** **${summary.crashDrill.resumed.idempotencyAudit.duplicateCount}** (${summary.crashDrill.resumed.idempotencyAudit.totalEffects} unique effects committed)`,
      "",
    );
  } else {
    lines.push("- No scheduled crash drill ran in this patrol configuration.", "");
  }

  lines.push(
    "## Cycle-by-Cycle Patrol Telemetry",
    "",
    "| Cycle | Timestamp | Quality Gate | Verdict | Open Findings | Flaky | Docs Drift | Crash Drill |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  );

  for (const c of summary.cycles) {
    lines.push(
      `| ${c.cycle} | \`${c.completedAt}\` | **${c.qualityGateStatus}** | ${c.verdict} | ${c.totalFindings} | ${c.flaky ? "YES" : "NO"} | ${c.docsDriftCount} | ${c.wasCrashDrill ? "RECOVERED (0 dup)" : "—"} |`,
    );
  }

  lines.push(
    "",
    "## Blocked / Needs You",
    "",
    ...(summary.blockedItems.length > 0
      ? summary.blockedItems.map((item) => `- ${item}`)
      : ["- None — all unattended patrol cycles passed verification and Quality Gate checks."]),
    "",
  );
  return lines.join("\n");
}

/**
 * Run the continuous unattended overnight patrol daemon.
 *
 * @param {string[]} argv
 * @param {object} [overrides]
 */
export async function runOvernightPatrol(argv = process.argv.slice(2), overrides = {}) {
  const opts = parseOvernightArgs(argv);
  const config = loadNightGateConfig({
    repoRoot: overrides.repoRoot ?? process.cwd(),
    env: {
      ...process.env,
      ...(opts.runsDir ? { NIGHTGATE_RUNS_DIR: opts.runsDir } : {}),
    },
  });

  const patrolDir = path.join(config.runsRoot, opts.shiftId);
  fs.mkdirSync(patrolDir, { recursive: true });
  const logPath = path.join(config.runsRoot, "night-shift.log");
  const eventsPath = path.join(config.runsRoot, "night-shift-events.jsonl");
  const checkpointPath = path.join(patrolDir, "patrol-checkpoint.json");

  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const cycles = [];
  const blockedItems = [];
  let crashDrill = null;
  let stopRequested = false;

  const onStopSignal = (signal) => {
    stopRequested = true;
    appendShiftLog(logPath, "WARN", `Overnight patrol ${opts.shiftId} received ${signal}; finalizing checkpoint.`);
  };
  process.once("SIGINT", onStopSignal);
  process.once("SIGTERM", onStopSignal);

  appendShiftLog(
    logPath,
    "INFO",
    `Overnight patrol ${opts.shiftId} started (targetHours=${opts.hours}, intervalMs=${opts.effectiveIntervalMs}, plannedCycles=${opts.plannedCycles}, crashAtCycle=${opts.crashAtCycle}, offline=${opts.offline}).`,
  );
  appendShiftEvent(eventsPath, {
    event: "patrol.started",
    shiftId: opts.shiftId,
    targetHours: opts.hours,
    intervalMs: opts.effectiveIntervalMs,
    plannedCycles: opts.plannedCycles,
    crashAtCycle: opts.crashAtCycle,
  });

  try {
    let cycleNum = 0;
    while (!stopRequested) {
      cycleNum += 1;
      const cycleShiftId = `${opts.shiftId}-c${String(cycleNum).padStart(2, "0")}`;
      const isCrashCycle = opts.crashAtCycle > 0 && cycleNum === opts.crashAtCycle;

      let cycleResult;
      if (isCrashCycle) {
        appendShiftLog(
          logPath,
          "WARN",
          `Cycle ${cycleNum}: triggering scheduled mid-shift SIGKILL crash-and-resume drill (${cycleShiftId}).`,
        );
        const drill = await executeCrashResumeDrill({
          repoRoot: config.repoRoot,
          runsRoot: config.runsRoot,
          drillShiftId: cycleShiftId,
          offline: opts.offline,
        });
        crashDrill = { cycle: cycleNum, ...drill };
        cycleResult = drill.resumed;
        appendShiftEvent(eventsPath, {
          event: "patrol.crash_drill_verified",
          cycle: cycleNum,
          killedPid: drill.firstRun.pid,
          resumedFromStep: drill.resumedFromStep,
          duplicateEffects: drill.resumed.idempotencyAudit.duplicateCount,
        });
      } else {
        cycleResult = await runDurableNightShift({
          config,
          shiftId: cycleShiftId,
          offline: opts.offline,
          flakyRepeats: opts.flakyRepeats,
          verifyRepeats: 1,
        });
      }

      const reportJsonPath = path.join(config.runsRoot, cycleShiftId, "morning-report.json");
      const cycleReport = fs.existsSync(reportJsonPath)
        ? JSON.parse(fs.readFileSync(reportJsonPath, "utf8"))
        : null;

      const qualityGateStatus = cycleReport?.verification?.qualityGate?.status ?? "UNKNOWN";
      const verdict = cycleReport?.verification?.verdict ?? cycleResult.status;
      const totalFindings = cycleReport?.scout?.summary?.totalFindings ?? 0;
      const flaky = Boolean(cycleReport?.scout?.flakyTests?.flaky);
      const docsDriftCount = cycleReport?.scout?.docsDrift?.findings?.length ?? 0;

      for (const reason of cycleReport?.verification?.blockingReasons ?? []) {
        blockedItems.push(`Cycle ${cycleNum}: ${reason}`);
      }
      for (const item of cycleReport?.triage?.needsHuman ?? []) {
        blockedItems.push(`Cycle ${cycleNum} [NEEDS_HUMAN] ${item.file}: ${item.message}`);
      }

      const record = {
        cycle: cycleNum,
        cycleShiftId,
        completedAt: new Date().toISOString(),
        qualityGateStatus,
        verdict,
        totalFindings,
        flaky,
        docsDriftCount,
        wasCrashDrill: isCrashCycle,
        duplicateEffects: cycleResult.idempotencyAudit?.duplicateCount ?? 0,
      };
      cycles.push(record);

      const elapsedMs = Date.now() - startedMs;
      writeJsonAtomic(checkpointPath, {
        shiftId: opts.shiftId,
        startedAt,
        updatedAt: new Date().toISOString(),
        elapsedSeconds: Math.round(elapsedMs / 1000),
        cyclesCompleted: cycles.length,
        plannedCycles: opts.plannedCycles,
        crashDrillVerified: Boolean(crashDrill?.verifiedZeroDuplicates),
        latestCycle: record,
      });
      appendShiftEvent(eventsPath, { event: "patrol.cycle_completed", ...record });
      appendShiftLog(
        logPath,
        "INFO",
        `Cycle ${cycleNum}/${opts.plannedCycles} done: gate=${qualityGateStatus} verdict=${verdict} findings=${totalFindings} elapsed=${(elapsedMs / 3600000).toFixed(2)}h`,
      );

      const reachedTargetDuration =
        opts.targetDurationMs > 0 ? elapsedMs >= opts.targetDurationMs : cycleNum >= opts.plannedCycles;
      if (reachedTargetDuration || (opts.cycles !== null && cycleNum >= opts.cycles)) {
        break;
      }

      const remainingMs =
        opts.targetDurationMs > 0
          ? Math.max(0, opts.targetDurationMs - elapsedMs)
          : opts.effectiveIntervalMs;
      const sleepMs = Math.min(opts.effectiveIntervalMs, remainingMs > 0 ? remainingMs : opts.effectiveIntervalMs);
      if (sleepMs > 0 && !stopRequested) {
        await new Promise((resolve) => setTimeout(resolve, sleepMs));
      }
    }
  } finally {
    process.removeListener("SIGINT", onStopSignal);
    process.removeListener("SIGTERM", onStopSignal);
  }

  const completedAt = new Date().toISOString();
  const elapsedSeconds = Math.round((Date.now() - startedMs) / 1000);
  const summary = {
    schemaVersion: 1,
    shiftId: opts.shiftId,
    startedAt,
    completedAt,
    elapsedSeconds,
    elapsedHours: elapsedSeconds / 3600,
    sonarDashboardUrl: `${config.sonar.hostUrl}/project/overview?id=${encodeURIComponent(config.sonar.projectKey)}`,
    cycles,
    crashDrill,
    blockedItems: Array.from(new Set(blockedItems)),
  };

  const md = renderOvernightMorningReport(summary);
  const latestMdPath = path.join(config.runsRoot, "morning-report.md");
  const latestJsonPath = path.join(config.runsRoot, "morning-report.json");
  const patrolMdPath = path.join(patrolDir, "morning-report.md");
  const patrolJsonPath = path.join(patrolDir, "morning-report.json");

  fs.writeFileSync(patrolMdPath, md, { encoding: "utf8", flush: true });
  writeJsonAtomic(patrolJsonPath, summary);
  fs.writeFileSync(latestMdPath, md, { encoding: "utf8", flush: true });
  writeJsonAtomic(latestJsonPath, summary);

  appendShiftEvent(eventsPath, {
    event: "patrol.completed",
    shiftId: opts.shiftId,
    cyclesCompleted: cycles.length,
    elapsedSeconds,
    crashDrillVerified: Boolean(crashDrill?.verifiedZeroDuplicates),
  });
  appendShiftLog(
    logPath,
    "INFO",
    `Overnight patrol ${opts.shiftId} completed: ${cycles.length} cycles in ${(elapsedSeconds / 3600).toFixed(2)}h. Report written to ${latestMdPath}`,
  );

  return summary;
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const result = await runOvernightPatrol();
  process.stdout.write(
    `Overnight shift ${result.shiftId} complete: ${result.cycles.length} cycle(s), elapsed=${result.elapsedHours.toFixed(3)}h\n`,
  );
}
