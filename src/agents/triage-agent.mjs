import { traced } from "@future-agi/omega-sdk";

const PROTECTED_PATH_MARKERS = [
  "auth",
  "crypto",
  "secret",
  "token",
  "credential",
  "migration",
  "schema",
  "permission",
  "rbac",
  "billing-ledger",
];

const HIGH_RISK_SEVERITIES = new Set(["BLOCKER", "CRITICAL"]);
const HIGH_RISK_TYPES = new Set(["VULNERABILITY", "SECURITY_HOTSPOT"]);

/**
 * Determine whether a file path touches a protected security/schema boundary.
 *
 * @param {string} filePath
 */
export function isProtectedPath(filePath) {
  const normalized = String(filePath ?? "").toLowerCase().replaceAll("\\", "/");
  return PROTECTED_PATH_MARKERS.some((marker) => normalized.includes(marker));
}

/**
 * Classify a single normalized finding into SAFE_AUTOFIX or NEEDS_HUMAN.
 *
 * @param {object} finding
 */
export function classifyFinding(finding) {
  const file = String(finding.file ?? "");
  if (isProtectedPath(file)) {
    return {
      ...finding,
      decision: "NEEDS_HUMAN",
      riskReason: `Touches protected security/schema path (${file}); autonomous edits are prohibited by policy.`,
      recommendedAction: "Review diff manually and require human security sign-off.",
    };
  }

  if (
    finding.category === "security" ||
    HIGH_RISK_TYPES.has(String(finding.type ?? "").toUpperCase()) ||
    HIGH_RISK_SEVERITIES.has(String(finding.severity ?? "").toUpperCase())
  ) {
    return {
      ...finding,
      decision: "NEEDS_HUMAN",
      riskReason: `High-risk severity/type (${finding.severity ?? "UNKNOWN"} / ${finding.type ?? finding.category}) requires human review.`,
      recommendedAction: "Inspect root cause and validate threat model before patching.",
    };
  }

  if (finding.breakingChange === true) {
    return {
      ...finding,
      decision: "NEEDS_HUMAN",
      riskReason: "Potential breaking API/contract change; cannot auto-merge overnight.",
      recommendedAction: "Coordinate semver bump and consumer migration.",
    };
  }

  return {
    ...finding,
    decision: "SAFE_AUTOFIX",
    riskReason: "Low-risk maintainability, docs-drift, or deterministic test hygiene item outside protected paths.",
    recommendedAction: "Dispatch to Tirion Worker Supervisor under GateVerifier quality checks.",
  };
}

/**
 * Specialist Agent 2: TriageAgent
 * Enforces strict safety policy separating low-risk SAFE_AUTOFIX work
 * from NEEDS_HUMAN escalations that NightGate refuses to auto-merge.
 */
export class TriageAgent {
  /**
   * @param {object} [options]
   * @param {import("../core/memory-hub.mjs").NightGateMemoryHub} [options.memoryHub]
   */
  constructor(options = {}) {
    this.id = "triage-agent";
    this.memoryHub = options.memoryHub ?? null;

    this.triage = traced(this._triage.bind(this), {
      name: "nightgate.agent.triage",
      kind: "chain",
    });
  }

  /**
   * @param {Array<object>} findings
   */
  async _triage(findings = []) {
    const classified = findings.map((item) => classifyFinding(item));
    const safeAutofix = classified.filter((item) => item.decision === "SAFE_AUTOFIX");
    const needsHuman = classified.filter((item) => item.decision === "NEEDS_HUMAN");

    let priorMemories = [];
    if (this.memoryHub && findings.length > 0) {
      const query = findings.map((f) => `${f.category} ${f.file}`).join(" ").slice(0, 200);
      priorMemories = await this.memoryHub.recall(query, 3);
    }

    return {
      agentId: this.id,
      triagedAt: new Date().toISOString(),
      safeAutofix,
      needsHuman,
      priorMemories,
      policySummary: {
        totalInput: findings.length,
        safeAutofixCount: safeAutofix.length,
        needsHumanCount: needsHuman.length,
        protectedPathsEnforced: PROTECTED_PATH_MARKERS,
      },
    };
  }
}
