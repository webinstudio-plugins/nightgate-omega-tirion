import fs from "node:fs";
import path from "node:path";
import {
  FileOmegaDurableTaskJournalStore,
  FileTraceSink,
  SqliteWorkflowStore,
  planOmegaDurableTaskRecovery,
  runOmegaDurableTaskEpoch,
} from "@future-agi/omega-core";
import { withTraceSink } from "@future-agi/omega-sdk";
import { ShiftLedger } from "./ledger.mjs";
import { NightGateMemoryHub } from "./memory-hub.mjs";
import { SonarQubeClient } from "./sonarqube-client.mjs";
import { ScoutAgent } from "../agents/scout-agent.mjs";
import { TriageAgent } from "../agents/triage-agent.mjs";
import { TirionWorkerSupervisor } from "../agents/tirion-supervisor.mjs";
import { GateVerifierAgent } from "../agents/gate-verifier-agent.mjs";
import { MorningBrieferAgent, appendShiftLog } from "../agents/morning-briefer-agent.mjs";

export const SHIFT_STEPS = [
  { number: 1, id: "step-1-scout", label: "Scout Telemetry & Drift Scan" },
  { number: 2, id: "step-2-triage", label: "Safety Policy Triage" },
  { number: 3, id: "step-3-tirion", label: "Tirion Supervised Remediation" },
  { number: 4, id: "step-4-verify", label: "Quality Gate & Test Verification" },
  { number: 5, id: "step-5-memory", label: "Omega Memory & Workflow Consolidation" },
  { number: 6, id: "step-6-briefing", label: "Morning Briefing Generation" },
];

/**
 * Small helper to sleep cleanly when the Pull-the-Plug harness requests a pause
 * inside Step 3 before SIGKILL delivery.
 *
 * @param {number} ms
 */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Inspect existing checkpoint and Omega Durable Task Journal to determine whether
 * this invocation is resuming an abruptly terminated shift.
 *
 * @param {ShiftLedger} ledger
 * @param {FileOmegaDurableTaskJournalStore} journal
 * @param {string} shiftId
 */
async function detectCrashRecoveryState(ledger, journal, shiftId) {
  const prevCheckpoint = ledger.readCheckpoint();
  const plan = await planOmegaDurableTaskRecovery({
    taskId: `nightgate-shift-${shiftId}`,
    epochId: shiftId,
    journal,
    expectedStepIds: SHIFT_STEPS.map((s) => s.id),
    staleAfterMs: 0,
  });

  const unsafeStarted = Array.isArray(plan.unsafeStartedStepIds)
    ? plan.unsafeStartedStepIds
    : [];
  const completedIds = Array.isArray(plan.completedStepIds) ? plan.completedStepIds : [];

  const wasInterrupted =
    Boolean(prevCheckpoint) &&
    prevCheckpoint.status !== "completed" &&
    (completedIds.length > 0 || unsafeStarted.length > 0);

  if (!wasInterrupted) {
    return {
      recovered: false,
      takeOverStepIds: [],
      crashRecovery: prevCheckpoint?.crashRecovery ?? null,
    };
  }

  const nextStepNumber = Math.min(SHIFT_STEPS.length, completedIds.length + 1);
  const crashRecovery = {
    recovered: true,
    previousPid: prevCheckpoint.pid ?? null,
    crashedAt: prevCheckpoint.updatedAt ?? new Date().toISOString(),
    recoveredAt: new Date().toISOString(),
    resumedFromStep: nextStepNumber,
    totalSteps: SHIFT_STEPS.length,
    replayedStepIds: completedIds,
    takenOverStepIds: unsafeStarted,
    omegaRecoveryDecision: plan.decision,
  };

  return {
    recovered: true,
    takeOverStepIds: unsafeStarted,
    crashRecovery,
  };
}

/**
 * Run (or crash-safely resume) a complete 6-superstep NightGate durable shift
 * backed by Omega's `FileOmegaDurableTaskJournalStore`, `runOmegaDurableTaskEpoch`,
 * `SubagentSupervisor`, `SqliteWorkflowStore`, `FileTraceSink`, and `ShiftLedger`.
 *
 * @param {object} options
 * @param {ReturnType<import("../config/env.mjs").loadNightGateConfig>} options.config
 * @param {string} options.shiftId
 * @param {boolean} [options.offline]
 * @param {number} [options.flakyRepeats]
 * @param {number} [options.verifyRepeats]
 * @param {number} [options.holdStep3Ms]
 * @param {boolean} [options.simulateGateFailure]
 * @param {Array<object>} [options.injectedFindings]
 * @param {Function} [options.onLifecycleEvent]
 * @param {SonarQubeClient} [options.sonarClient]
 * @param {Function} [options.execImpl]
 */
export async function runDurableNightShift(options) {
  const { config, shiftId } = options;
  const shiftDir = path.join(config.runsRoot, shiftId);
  fs.mkdirSync(shiftDir, { recursive: true });

  const ledger = new ShiftLedger(shiftDir, { shiftId });
  const journal = new FileOmegaDurableTaskJournalStore(
    path.join(shiftDir, "omega-durable-journal.jsonl"),
  );
  const traceSink = new FileTraceSink(path.join(shiftDir, "omega-traces.json"));
  const workflowStore = new SqliteWorkflowStore({
    path: path.join(shiftDir, "workflow.sqlite"),
  });
  const memoryHub = new NightGateMemoryHub({
    snapshotPath: path.join(config.runsRoot, "omega-memory-snapshot.json"),
  });
  await memoryHub.load();

  const sonarClient =
    options.sonarClient ??
    new SonarQubeClient({
      hostUrl: config.sonar.hostUrl,
      organization: config.sonar.organization,
      projectKey: config.sonar.projectKey,
      token: config.sonar.token,
      tirionBin: config.tirion.bin,
    });

  const emit = (eventName, detail = {}) => {
    if (typeof options.onLifecycleEvent === "function") {
      options.onLifecycleEvent(eventName, detail);
    }
  };

  const logPath = path.join(config.runsRoot, "night-shift.log");
  const recoveryInfo = await detectCrashRecoveryState(ledger, journal, shiftId);
  if (recoveryInfo.recovered) {
    const info = recoveryInfo.crashRecovery;
    appendShiftLog(
      logPath,
      "WARN",
      `Crash recovery activated for ${shiftId}: previous PID ${info.previousPid} crashed at ${info.crashedAt}; picking up again from step ${info.resumedFromStep} of ${info.totalSteps}.`,
    );
    ledger.writeCheckpoint({
      status: "recovering",
      lastCompletedStep: info.resumedFromStep - 1,
      nextStep: info.resumedFromStep,
      crashRecovery: info,
    });
    emit("RECOVERY_ACTIVATED", info);
  }

  const scoutAgent = new ScoutAgent({
    sonarClient,
    targetServiceDir: config.targetServiceDir,
    repoRoot: config.repoRoot,
    flakyRepeats: options.flakyRepeats ?? 2,
    execImpl: options.execImpl,
  });
  const triageAgent = new TriageAgent({ memoryHub });
  const tirionSupervisor = new TirionWorkerSupervisor({
    repoRoot: config.repoRoot,
    shiftDir,
    mode: config.mode,
    tirionBin: config.tirion.bin,
    providerProfile: config.tirion.providerProfile,
    baseModel: config.tirion.baseModel,
    timeoutSeconds: config.tirion.timeoutSeconds,
    traceSink,
  });
  const gateVerifier = new GateVerifierAgent({
    sonarClient,
    targetServiceDir: config.targetServiceDir,
    repoRoot: config.repoRoot,
    verifyRepeats: options.verifyRepeats ?? 2,
    execImpl: options.execImpl,
  });
  const morningBriefer = new MorningBrieferAgent({
    runsRoot: config.runsRoot,
    shiftDir,
  });

  // Rollback snapshots remain in-process for Step 3 -> Step 4 within the same process.
  let liveSnapshots = new Map();

  const buildSteps = () => [
    {
      stepId: SHIFT_STEPS[0].id,
      stepKind: "activity",
      handler: async () => {
        ledger.writeCheckpoint({
          status: "running",
          lastCompletedStep: 0,
          inProgressStep: 1,
          inProgressStepId: SHIFT_STEPS[0].id,
          crashRecovery: recoveryInfo.crashRecovery,
        });
        const scoutResult = await scoutAgent.scan({ offline: Boolean(options.offline) });
        if (Array.isArray(options.injectedFindings) && options.injectedFindings.length > 0) {
          scoutResult.findings.push(...options.injectedFindings);
          scoutResult.summary.totalFindings = scoutResult.findings.length;
        }
        ledger.recordEffectOnce({
          idempotencyKey: `${shiftId}:step-1:scout`,
          stepId: SHIFT_STEPS[0].id,
          stepNumber: 1,
          action: "scout.scan",
          payload: { totalFindings: scoutResult.summary.totalFindings },
        });
        ledger.writeCheckpoint({
          status: "running",
          lastCompletedStep: 1,
          nextStep: 2,
          crashRecovery: recoveryInfo.crashRecovery,
        });
        emit("STEP_COMPLETED", { step: 1, stepId: SHIFT_STEPS[0].id });
        return { result: scoutResult };
      },
    },
    {
      stepId: SHIFT_STEPS[1].id,
      stepKind: "activity",
      handler: async (ctx) => {
        ledger.writeCheckpoint({
          status: "running",
          lastCompletedStep: 1,
          inProgressStep: 2,
          inProgressStepId: SHIFT_STEPS[1].id,
          crashRecovery: recoveryInfo.crashRecovery,
        });
        const scoutResult = ctx.priorResults[SHIFT_STEPS[0].id];
        const triageResult = await triageAgent.triage(scoutResult.findings);
        ledger.recordEffectOnce({
          idempotencyKey: `${shiftId}:step-2:triage`,
          stepId: SHIFT_STEPS[1].id,
          stepNumber: 2,
          action: "triage.classify",
          payload: triageResult.policySummary,
        });
        ledger.writeCheckpoint({
          status: "running",
          lastCompletedStep: 2,
          nextStep: 3,
          crashRecovery: recoveryInfo.crashRecovery,
        });
        emit("STEP_COMPLETED", { step: 2, stepId: SHIFT_STEPS[1].id });
        return { result: triageResult };
      },
    },
    {
      stepId: SHIFT_STEPS[2].id,
      stepKind: "activity",
      handler: async (ctx) => {
        ledger.writeCheckpoint({
          status: "running",
          lastCompletedStep: 2,
          inProgressStep: 3,
          inProgressStepId: SHIFT_STEPS[2].id,
          crashRecovery: recoveryInfo.crashRecovery,
        });
        emit("STEP3_STARTED", { shiftId, pid: process.pid });

        if ((options.holdStep3Ms ?? 0) > 0) {
          await delay(options.holdStep3Ms);
        }

        const triageResult = ctx.priorResults[SHIFT_STEPS[1].id];
        const workerResult = await tirionSupervisor.dispatch(triageResult.safeAutofix, {
          shiftId,
          runId: `shift-run-${shiftId}`,
        });
        liveSnapshots = workerResult.snapshots;
        const serializableWorker = {
          agentId: workerResult.agentId,
          mode: workerResult.mode,
          sessionId: workerResult.sessionId,
          status: workerResult.status,
          exitCode: workerResult.exitCode,
          durationMs: workerResult.durationMs,
          processedItems: workerResult.processedItems,
          wireEventCount: workerResult.wireEventCount,
          replayProtocol: workerResult.replayProtocol,
          replaySummary: workerResult.replaySummary,
          rollbackSnapshotCount: workerResult.rollbackSnapshotCount,
        };
        ledger.recordEffectOnce({
          idempotencyKey: `${shiftId}:step-3:tirion`,
          stepId: SHIFT_STEPS[2].id,
          stepNumber: 3,
          action: "tirion.dispatch",
          payload: {
            sessionId: serializableWorker.sessionId,
            status: serializableWorker.status,
            mode: serializableWorker.mode,
          },
        });
        ledger.writeCheckpoint({
          status: "running",
          lastCompletedStep: 3,
          nextStep: 4,
          crashRecovery: recoveryInfo.crashRecovery,
        });
        emit("STEP_COMPLETED", { step: 3, stepId: SHIFT_STEPS[2].id });
        return { result: serializableWorker };
      },
    },
    {
      stepId: SHIFT_STEPS[3].id,
      stepKind: "activity",
      handler: async (ctx) => {
        ledger.writeCheckpoint({
          status: "running",
          lastCompletedStep: 3,
          inProgressStep: 4,
          inProgressStepId: SHIFT_STEPS[3].id,
          crashRecovery: recoveryInfo.crashRecovery,
        });
        const workerResult = ctx.priorResults[SHIFT_STEPS[2].id];
        const verification = await gateVerifier.verify({
          snapshots: liveSnapshots,
          offline: Boolean(options.offline),
          simulateGateFailure: Boolean(options.simulateGateFailure),
          workerResult,
        });
        ledger.recordEffectOnce({
          idempotencyKey: `${shiftId}:step-4:verify`,
          stepId: SHIFT_STEPS[3].id,
          stepNumber: 4,
          action: "gate.verify",
          payload: { verdict: verification.verdict, passed: verification.passed },
        });
        ledger.writeCheckpoint({
          status: "running",
          lastCompletedStep: 4,
          nextStep: 5,
          crashRecovery: recoveryInfo.crashRecovery,
        });
        emit("STEP_COMPLETED", { step: 4, stepId: SHIFT_STEPS[3].id });
        return { result: verification };
      },
    },
    {
      stepId: SHIFT_STEPS[4].id,
      stepKind: "activity",
      handler: async (ctx) => {
        ledger.writeCheckpoint({
          status: "running",
          lastCompletedStep: 4,
          inProgressStep: 5,
          inProgressStepId: SHIFT_STEPS[4].id,
          crashRecovery: recoveryInfo.crashRecovery,
        });
        const scoutResult = ctx.priorResults[SHIFT_STEPS[0].id];
        const triageResult = ctx.priorResults[SHIFT_STEPS[1].id];
        const verification = ctx.priorResults[SHIFT_STEPS[3].id];

        const memoryRecord = await memoryHub.remember({
          agentId: "durable-orchestrator",
          content: `Shift ${shiftId} verdict=${verification.verdict}, findings=${scoutResult.summary.totalFindings}, humanEscalations=${triageResult.needsHuman.length}, gate=${verification.qualityGate?.status}.`,
          tags: ["shift-outcome", verification.verdict.toLowerCase()],
          importance: 0.85,
          metadata: { shiftId, verdict: verification.verdict },
        });

        await workflowStore.put(["nightgate", "shifts"], shiftId, {
          shiftId,
          verdict: verification.verdict,
          qualityGateStatus: verification.qualityGate?.status ?? "UNKNOWN",
          recoveredFromCrash: Boolean(recoveryInfo.recovered),
          completedAt: new Date().toISOString(),
        });

        ledger.recordEffectOnce({
          idempotencyKey: `${shiftId}:step-5:memory`,
          stepId: SHIFT_STEPS[4].id,
          stepNumber: 5,
          action: "memory.consolidate",
          payload: { memoryRecordId: memoryRecord.id },
        });
        ledger.writeCheckpoint({
          status: "running",
          lastCompletedStep: 5,
          nextStep: 6,
          crashRecovery: recoveryInfo.crashRecovery,
        });
        emit("STEP_COMPLETED", { step: 5, stepId: SHIFT_STEPS[4].id });
        return { result: { memoryRecordId: memoryRecord.id } };
      },
    },
    {
      stepId: SHIFT_STEPS[5].id,
      stepKind: "activity",
      handler: async (ctx) => {
        ledger.writeCheckpoint({
          status: "running",
          lastCompletedStep: 5,
          inProgressStep: 6,
          inProgressStepId: SHIFT_STEPS[5].id,
          crashRecovery: recoveryInfo.crashRecovery,
        });

        const scoutResult = ctx.priorResults[SHIFT_STEPS[0].id];
        const triageResult = ctx.priorResults[SHIFT_STEPS[1].id];
        const workerResult = ctx.priorResults[SHIFT_STEPS[2].id];
        const verification = ctx.priorResults[SHIFT_STEPS[3].id];

        ledger.recordEffectOnce({
          idempotencyKey: `${shiftId}:step-6:briefing`,
          stepId: SHIFT_STEPS[5].id,
          stepNumber: 6,
          action: "briefing.emit",
          payload: { verdict: verification.verdict },
        });

        const idempotencyAudit = ledger.auditEffectUniqueness();
        const briefing = await morningBriefer.brief({
          shiftId,
          mode: config.mode,
          sonarDashboardUrl: scoutResult.sonar.dashboardUrl,
          vortex: scoutResult.sonar.vortex,
          scout: scoutResult,
          triage: triageResult,
          worker: workerResult,
          verification,
          crashRecovery: recoveryInfo.crashRecovery,
          idempotencyAudit,
        });

        ledger.writeCheckpoint({
          status: "completed",
          lastCompletedStep: 6,
          nextStep: null,
          verdict: verification.verdict,
          crashRecovery: recoveryInfo.crashRecovery,
          idempotencyAudit,
        });
        emit("STEP_COMPLETED", { step: 6, stepId: SHIFT_STEPS[5].id });
        return {
          result: {
            shiftMdPath: briefing.shiftMdPath,
            shiftJsonPath: briefing.shiftJsonPath,
            latestMdPath: briefing.latestMdPath,
            latestJsonPath: briefing.latestJsonPath,
            logPath: briefing.logPath,
            idempotencyAudit,
          },
        };
      },
    },
  ];

  try {
    const epochReceipt = await withTraceSink(traceSink, () =>
      runOmegaDurableTaskEpoch({
        taskId: `nightgate-shift-${shiftId}`,
        epochId: shiftId,
        journal,
        takeOverStepIds: recoveryInfo.takeOverStepIds,
        steps: buildSteps(),
      }),
    );

    const idempotencyAudit = ledger.auditEffectUniqueness();
    return {
      shiftId,
      shiftDir,
      status: epochReceipt.status,
      recoveredFromCrash: recoveryInfo.recovered,
      crashRecovery: recoveryInfo.crashRecovery,
      idempotencyAudit,
      steps: epochReceipt.steps.map((s) => ({
        stepId: s.stepId,
        status: s.status,
        replayed: s.replayed,
      })),
      briefing: epochReceipt.steps.find((s) => s.stepId === SHIFT_STEPS[5].id)?.result ?? null,
    };
  } finally {
    workflowStore.close();
  }
}
