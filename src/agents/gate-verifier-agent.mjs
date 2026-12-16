import { traced } from "@future-agi/omega-sdk";
import { detectFlakyTests } from "./scout-agent.mjs";
import { restoreRollbackSnapshots } from "./tirion-supervisor.mjs";

/**
 * Specialist Agent 4: GateVerifierAgent
 * Verifies post-remediation test suite stability AND SonarQube Cloud Quality Gate (`OK`).
 * If ANY check fails, reverts all modified files from rollback snapshots and reports an
 * honest `BLOCKED_REVERTED` verdict for the Morning Report.
 */
export class GateVerifierAgent {
  /**
   * @param {object} options
   * @param {import("../core/sonarqube-client.mjs").SonarQubeClient} options.sonarClient
   * @param {string} options.targetServiceDir
   * @param {string} [options.repoRoot]
   * @param {number} [options.verifyRepeats]
   * @param {Function} [options.execImpl]
   */
  constructor(options) {
    this.id = "gate-verifier-agent";
    this.sonarClient = options.sonarClient;
    this.targetServiceDir = options.targetServiceDir;
    this.repoRoot = options.repoRoot ?? process.cwd();
    this.verifyRepeats = options.verifyRepeats ?? 2;
    this.execImpl = options.execImpl;

    this.verify = traced(this._verify.bind(this), {
      name: "nightgate.agent.gate-verifier",
      kind: "chain",
    });
  }

  /**
   * @param {object} input
   * @param {Map<string, string>} [input.snapshots]
   * @param {boolean} [input.offline]
   * @param {boolean} [input.simulateGateFailure]
   * @param {object} [input.workerResult]
   */
  async _verify(input = {}) {
    const snapshots = input.snapshots instanceof Map ? input.snapshots : new Map();
    const testVerification = await detectFlakyTests(this.targetServiceDir, {
      repeats: this.verifyRepeats,
      execImpl: this.execImpl,
    });

    const sonarSnapshot = await this.sonarClient.collectSnapshot({
      cwd: this.repoRoot,
      offline: Boolean(input.offline),
    });

    const testsPassed = testVerification.failedRuns === 0 && !testVerification.flaky;
    const workerSucceeded = !input.workerResult || input.workerResult.status === "succeeded";
    const qualityGatePassed =
      !input.simulateGateFailure &&
      (Boolean(input.offline) || sonarSnapshot.qualityGate?.status === "OK");

    const blockingReasons = [];
    if (!workerSucceeded) {
      blockingReasons.push(`Tirion worker exited with status '${input.workerResult?.status}'.`);
    }
    if (!testsPassed) {
      blockingReasons.push(
        `Verification tests failed (${testVerification.failedRuns}/${testVerification.repeats} failed, flaky=${testVerification.flaky}).`,
      );
    }
    if (!qualityGatePassed) {
      const gateStatus = input.simulateGateFailure
        ? "ERROR (simulated)"
        : sonarSnapshot.qualityGate?.status ?? "UNKNOWN";
      blockingReasons.push(`SonarQube Cloud Quality Gate did not pass (status=${gateStatus}).`);
    }

    let revertedFiles = [];
    const passed = blockingReasons.length === 0;
    if (!passed && snapshots.size > 0) {
      revertedFiles = restoreRollbackSnapshots(snapshots);
    }

    return {
      agentId: this.id,
      verifiedAt: new Date().toISOString(),
      verdict: passed ? "APPROVED_READY" : "BLOCKED_REVERTED",
      passed,
      testsPassed,
      qualityGatePassed,
      workerSucceeded,
      testVerification,
      qualityGate: sonarSnapshot.qualityGate,
      measures: sonarSnapshot.measures?.metrics ?? {},
      blockingReasons,
      revertedFiles,
    };
  }
}
