import fs from "node:fs";
import path from "node:path";
import { traced } from "@future-agi/omega-sdk";
import { writeJsonAtomic } from "../core/ledger.mjs";

/**
 * Append a human-readable line to `night-shift.log`.
 *
 * @param {string} logPath
 * @param {string} level
 * @param {string} message
 */
export function appendShiftLog(logPath, level, message) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const line = `[${new Date().toISOString()}] [${level}] ${message}\n`;
  fs.appendFileSync(logPath, line, { encoding: "utf8", flush: true });
  return line;
}

/**
 * Render the crash recovery markdown section honestly from recovery metadata.
 *
 * @param {object | null} crashRecovery
 * @param {object} idempotencyAudit
 */
function renderCrashRecoverySection(crashRecovery, idempotencyAudit) {
  const lines = ["## Crash Recovery & Idempotency Proof", ""];
  if (crashRecovery?.recovered) {
    lines.push(
      `- **Recovery Triggered:** YES — previous process (PID \`${crashRecovery.previousPid}\`) terminated abruptly at \`${crashRecovery.crashedAt}\`.`,
      `- **Resume Point:** picked up again from step ${crashRecovery.resumedFromStep} of ${crashRecovery.totalSteps} at \`${crashRecovery.recoveredAt}\`.`,
      `- **Replayed Without Re-Execution:** ${crashRecovery.replayedStepIds.map((id) => `\`${id}\``).join(", ") || "none"}.`,
    );
  } else {
    lines.push("- **Recovery Triggered:** No unexpected crashes during this shift.");
  }
  lines.push(
    `- **Side-Effect Ledger Audit:** ${idempotencyAudit.totalEffects} committed effect(s), ${idempotencyAudit.uniqueKeys} unique idempotency key(s), **${idempotencyAudit.duplicateCount} duplicate side effects**.`,
    "",
  );
  return lines.join("\n");
}

/**
 * Render the "Blocked / Needs You" markdown section so risky or failed items are
 * never silently hidden or auto-merged.
 *
 * @param {Array<object>} needsHuman
 * @param {Array<string>} blockingReasons
 * @param {Array<string>} revertedFiles
 */
function renderBlockedSection(needsHuman, blockingReasons, revertedFiles) {
  const lines = ["## Blocked / Needs You", ""];
  if (needsHuman.length === 0 && blockingReasons.length === 0) {
    lines.push("- None — no high-risk escalations or verification blocks remained at sunrise.", "");
    return lines.join("\n");
  }

  for (const item of needsHuman) {
    lines.push(
      `- **[NEEDS_HUMAN]** \`${item.file ?? "unknown"}\` (${item.severity ?? "HIGH"}): ${item.message}`,
      `  - *Policy Reason:* ${item.riskReason}`,
      `  - *Next Step:* ${item.recommendedAction}`,
    );
  }

  for (const reason of blockingReasons) {
    lines.push(`- **[GATE_BLOCKED]** ${reason}`);
  }

  if (revertedFiles.length > 0) {
    lines.push(`- **Auto-Reverted Files:** ${revertedFiles.map((f) => `\`${f}\``).join(", ")}`);
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * Render the complete executive Morning Report markdown document.
 *
 * @param {object} reportData
 */
export function renderMorningReportMarkdown(reportData) {
  const gateStatus = reportData.verification?.qualityGate?.status ?? "UNKNOWN";
  const verdict = reportData.verification?.verdict ?? "UNKNOWN";
  const safeCount = reportData.triage?.safeAutofix?.length ?? 0;
  const humanCount = reportData.triage?.needsHuman?.length ?? 0;
  const metrics = reportData.verification?.measures ?? {};

  const sections = [
    "# NightGate Morning Shift Report",
    "",
    `- **Shift ID:** \`${reportData.shiftId}\``,
    `- **Generated At:** \`${reportData.generatedAt}\``,
    `- **Execution Mode:** \`${reportData.mode}\``,
    `- **Final Verdict:** **${verdict}**`,
    `- **SonarQube Cloud Quality Gate:** **${gateStatus}** (${reportData.sonarDashboardUrl})`,
    `- **Tirion Vortex Status:** \`${reportData.vortex?.phase ?? "unknown"}\` — ${reportData.vortex?.message ?? "N/A"}`,
    "",
    "## Executive Summary",
    "",
    "| Metric | Value |",
    "| --- | --- |",
    `| Total Findings Scanned | ${reportData.scout?.summary?.totalFindings ?? 0} |`,
    `| Safe Autofix Dispatched | ${safeCount} |`,
    `| Escalated to Human Review | ${humanCount} |`,
    `| Flaky Tests Detected | ${reportData.scout?.flakyTests?.flaky ? "YES" : "NO"} |`,
    `| Docs-vs-Code Drift Items | ${reportData.scout?.docsDrift?.findings?.length ?? 0} |`,
    `| Verification Test Runs | ${reportData.verification?.testVerification?.passedRuns ?? 0}/${reportData.verification?.testVerification?.repeats ?? 0} passed |`,
    `| SonarQube Coverage | ${metrics.coverage ?? "N/A"}% |`,
    `| SonarQube Open Bugs / Vulns / Smells | ${metrics.bugs ?? "0"} / ${metrics.vulnerabilities ?? "0"} / ${metrics.code_smells ?? "0"} |`,
    "",
    renderCrashRecoverySection(reportData.crashRecovery, reportData.idempotencyAudit),
    "## Verified & Safe-Merged / Ready Fixes",
    "",
    ...(safeCount > 0 && reportData.verification?.passed
      ? reportData.triage.safeAutofix.map(
          (item) => `- **[VERIFIED]** \`${item.file}\` — ${item.message}`,
        )
      : ["- No unverified changes were merged; repository verified clean."]),
    "",
    renderBlockedSection(
      reportData.triage?.needsHuman ?? [],
      reportData.verification?.blockingReasons ?? [],
      reportData.verification?.revertedFiles ?? [],
    ),
    "## Tirion Worker & Omega Telemetry",
    "",
    `- **Omega Subagent Session ID:** \`${reportData.worker?.sessionId ?? "n/a"}\``,
    `- **Replay Protocol:** \`${reportData.worker?.replayProtocol ?? "n/a"}\``,
    `- **Tirion JSONL Wire Events:** ${reportData.worker?.wireEventCount ?? 0}`,
    `- **Worker Duration:** ${reportData.worker?.durationMs ?? 0} ms`,
    "",
  ];

  return sections.join("\n");
}

/**
 * Specialist Agent 5: MorningBrieferAgent
 * Emits `morning-report.md`, `morning-report.json`, and updates `night-shift.log`
 * both inside `runs/<shiftId>/` and at the top-level `runs/` directory.
 */
export class MorningBrieferAgent {
  /**
   * @param {object} options
   * @param {string} options.runsRoot
   * @param {string} options.shiftDir
   */
  constructor(options) {
    this.id = "morning-briefer-agent";
    this.runsRoot = path.resolve(options.runsRoot);
    this.shiftDir = path.resolve(options.shiftDir);

    this.brief = traced(this._brief.bind(this), {
      name: "nightgate.agent.morning-briefer",
      kind: "chain",
    });
  }

  /**
   * @param {object} payload
   */
  async _brief(payload) {
    const generatedAt = new Date().toISOString();
    const reportData = {
      schemaVersion: 1,
      agentId: this.id,
      generatedAt,
      ...payload,
    };

    const markdown = renderMorningReportMarkdown(reportData);
    const shiftMdPath = path.join(this.shiftDir, "morning-report.md");
    const shiftJsonPath = path.join(this.shiftDir, "morning-report.json");
    const latestMdPath = path.join(this.runsRoot, "morning-report.md");
    const latestJsonPath = path.join(this.runsRoot, "morning-report.json");
    const logPath = path.join(this.runsRoot, "night-shift.log");

    fs.mkdirSync(this.shiftDir, { recursive: true });
    fs.mkdirSync(this.runsRoot, { recursive: true });

    fs.writeFileSync(shiftMdPath, markdown, { encoding: "utf8", flush: true });
    writeJsonAtomic(shiftJsonPath, reportData);
    fs.writeFileSync(latestMdPath, markdown, { encoding: "utf8", flush: true });
    writeJsonAtomic(latestJsonPath, reportData);

    const recoveryNote = reportData.crashRecovery?.recovered
      ? ` | recovered from step ${reportData.crashRecovery.resumedFromStep}/${reportData.crashRecovery.totalSteps}`
      : "";
    appendShiftLog(
      logPath,
      "INFO",
      `Shift ${reportData.shiftId} completed: verdict=${reportData.verification?.verdict} gate=${reportData.verification?.qualityGate?.status} dupEffects=${reportData.idempotencyAudit?.duplicateCount ?? 0}${recoveryNote}`,
    );

    return {
      agentId: this.id,
      generatedAt,
      shiftMdPath,
      shiftJsonPath,
      latestMdPath,
      latestJsonPath,
      logPath,
      reportData,
    };
  }
}
