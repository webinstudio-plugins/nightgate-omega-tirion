import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { traced } from "@future-agi/omega-sdk";

const execFileAsync = promisify(execFile);

/**
 * Extract exported symbol names from an ESM module file using simple, linear scans
 * (avoids complex backtracking regexes).
 *
 * @param {string} sourceText
 * @returns {string[]}
 */
export function extractExportedSymbols(sourceText) {
  const symbols = new Set();
  const lines = String(sourceText).split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const directMatch = /^export\s+(?:async\s+)?(?:function|class|const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(
      line,
    );
    if (directMatch) {
      symbols.add(directMatch[1]);
      continue;
    }
    const braceStart = line.indexOf("{");
    const braceEnd = line.indexOf("}");
    if (line.startsWith("export") && braceStart > -1 && braceEnd > braceStart) {
      const inner = line.slice(braceStart + 1, braceEnd);
      for (const token of inner.split(",")) {
        const words = token.trim().split(/\s+/).filter(Boolean);
        const exportedName = words.length >= 3 && words[1] === "as" ? words[2] : (words[0] ?? "");
        if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(exportedName)) {
          symbols.add(exportedName);
        }
      }
    }
  }
  return Array.from(symbols).sort((a, b) => a.localeCompare(b));
}

/**
 * Extract documented API symbol names from `API.md` headings (`### \`symbolName\`` or `## \`symbolName\``).
 *
 * @param {string} markdownText
 * @returns {string[]}
 */
export function extractDocumentedSymbols(markdownText) {
  const symbols = new Set();
  const lines = String(markdownText).split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    const match = /^#{2,4}\s+`([A-Za-z_$][A-Za-z0-9_$]*)`/.exec(line);
    if (match) {
      symbols.add(match[1]);
    }
  }
  return Array.from(symbols).sort((a, b) => a.localeCompare(b));
}

/**
 * Compare exported symbols in `target-service/src/index.mjs` against documented
 * symbols in `target-service/docs/API.md` to detect docs-vs-code drift.
 *
 * @param {string} targetServiceDir
 */
export function detectDocsDrift(targetServiceDir) {
  const indexPath = path.join(targetServiceDir, "src", "index.mjs");
  const apiDocPath = path.join(targetServiceDir, "docs", "API.md");

  if (!fs.existsSync(indexPath) || !fs.existsSync(apiDocPath)) {
    return {
      checked: false,
      undocumentedExports: [],
      staleDocumentedSymbols: [],
      findings: [],
    };
  }

  const exported = extractExportedSymbols(fs.readFileSync(indexPath, "utf8"));
  const documented = extractDocumentedSymbols(fs.readFileSync(apiDocPath, "utf8"));
  const documentedSet = new Set(documented);
  const exportedSet = new Set(exported);

  const undocumentedExports = exported.filter((sym) => !documentedSet.has(sym));
  const staleDocumentedSymbols = documented.filter((sym) => !exportedSet.has(sym));

  const findings = [];
  for (const symbol of undocumentedExports) {
    findings.push({
      id: `docs-missing-${symbol}`,
      category: "docs_drift",
      severity: "MINOR",
      file: "target-service/docs/API.md",
      symbol,
      message: `Exported symbol '${symbol}' is missing from target-service/docs/API.md.`,
    });
  }
  for (const symbol of staleDocumentedSymbols) {
    findings.push({
      id: `docs-stale-${symbol}`,
      category: "docs_drift",
      severity: "MINOR",
      file: "target-service/docs/API.md",
      symbol,
      message: `Documented symbol '${symbol}' is no longer exported by target-service/src/index.mjs.`,
    });
  }

  return {
    checked: true,
    exportedCount: exported.length,
    documentedCount: documented.length,
    undocumentedExports,
    staleDocumentedSymbols,
    findings,
  };
}

/**
 * Scan JS files in `target-service/src/` for common maintainability issues
 * (legacy `var`, `console.log`, and high-risk auth boundary notices).
 *
 * @param {string} targetServiceDir
 */
export function scanLocalCodeHealth(targetServiceDir) {
  const srcDir = path.join(targetServiceDir, "src");
  if (!fs.existsSync(srcDir)) {
    return [];
  }

  const findings = [];
  const files = fs
    .readdirSync(srcDir)
    .filter((name) => name.endsWith(".mjs") || name.endsWith(".js"))
    .sort((a, b) => a.localeCompare(b));

  for (const fileName of files) {
    const relPath = `target-service/src/${fileName}`;
    const content = fs.readFileSync(path.join(srcDir, fileName), "utf8");
    const lines = content.split(/\r?\n/);
    inspectFileLines(relPath, lines, findings);
  }
  return findings;
}

/**
 * Inspect individual source lines for static maintainability markers.
 *
 * @param {string} relPath
 * @param {string[]} lines
 * @param {Array<object>} findings
 */
function inspectFileLines(relPath, lines, findings) {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;
    if (/\bconsole\.log\s*\(/.test(line)) {
      findings.push({
        id: `local-console-${relPath}:${lineNo}`,
        category: "code_smell",
        severity: "MINOR",
        file: relPath,
        line: lineNo,
        message: "Production module contains console.log statement.",
      });
    }
    if (/^\s*var\s+[A-Za-z_$]/.test(line)) {
      findings.push({
        id: `local-var-${relPath}:${lineNo}`,
        category: "code_smell",
        severity: "MINOR",
        file: relPath,
        line: lineNo,
        message: "Use let or const instead of legacy var declaration.",
      });
    }
  }
}

/**
 * Run target-service tests multiple times to detect flaky behavior.
 *
 * @param {string} targetServiceDir
 * @param {object} [options]
 * @param {number} [options.repeats]
 * @param {Function} [options.execImpl]
 */
export async function detectFlakyTests(targetServiceDir, options = {}) {
  const repeats = Math.max(1, options.repeats ?? 3);
  const execImpl = options.execImpl ?? execFileAsync;
  const testDir = path.join(targetServiceDir, "test");

  if (!fs.existsSync(testDir)) {
    return { repeats, passedRuns: 0, failedRuns: 0, flaky: false, runs: [], findings: [] };
  }

  const testFiles = fs
    .readdirSync(testDir)
    .filter((name) => name.endsWith(".test.mjs"))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => path.join(testDir, name));

  if (testFiles.length === 0) {
    return { repeats, passedRuns: 0, failedRuns: 0, flaky: false, runs: [], findings: [] };
  }

  const runs = [];
  for (let attempt = 1; attempt <= repeats; attempt += 1) {
    const start = Date.now();
    try {
      await execImpl(process.execPath, ["--test", ...testFiles], {
        cwd: targetServiceDir,
        timeout: 30000,
        windowsHide: true,
      });
      runs.push({ attempt, passed: true, durationMs: Date.now() - start });
    } catch (error) {
      runs.push({
        attempt,
        passed: false,
        durationMs: Date.now() - start,
        error: String(error.stderr || error.message).slice(0, 400),
      });
    }
  }

  const passedRuns = runs.filter((r) => r.passed).length;
  const failedRuns = runs.length - passedRuns;
  const flaky = passedRuns > 0 && failedRuns > 0;
  const findings = [];

  if (flaky) {
    findings.push({
      id: "flaky-target-suite",
      category: "flaky_test",
      severity: "MAJOR",
      file: "target-service/test/target-service.test.mjs",
      message: `Target service test suite was flaky across ${repeats} runs (${passedRuns} passed, ${failedRuns} failed).`,
    });
  } else if (failedRuns > 0) {
    findings.push({
      id: "failing-target-suite",
      category: "test_failure",
      severity: "MAJOR",
      file: "target-service/test/target-service.test.mjs",
      message: `Target service test suite failed deterministically (${failedRuns}/${repeats} runs failed).`,
    });
  }

  return { repeats, passedRuns, failedRuns, flaky, runs, findings };
}

/**
 * Convert SonarQube Cloud issues into normalized NightGate findings.
 *
 * @param {Array<object>} sonarIssues
 */
function normalizeSonarFindings(sonarIssues) {
  return sonarIssues.map((issue) => {
    const filePart = String(issue.component ?? "").includes(":")
      ? String(issue.component).split(":").slice(1).join(":")
      : String(issue.component ?? "unknown");
    return {
      id: `sonar-${issue.key}`,
      category: issue.type === "VULNERABILITY" ? "security" : "sonar_issue",
      severity: issue.severity ?? "MINOR",
      rule: issue.rule,
      type: issue.type,
      file: filePart,
      line: issue.line ?? null,
      message: issue.message,
    };
  });
}

/**
 * Specialist Agent 1: ScoutAgent
 * Gathers live SonarQube Cloud signals, runs multi-repeat flaky-test detection,
 * checks docs-vs-code drift, and runs local static health checks.
 */
export class ScoutAgent {
  /**
   * @param {object} options
   * @param {import("../core/sonarqube-client.mjs").SonarQubeClient} options.sonarClient
   * @param {string} options.targetServiceDir
   * @param {string} [options.repoRoot]
   * @param {number} [options.flakyRepeats]
   * @param {Function} [options.execImpl]
   */
  constructor(options) {
    this.id = "scout-agent";
    this.sonarClient = options.sonarClient;
    this.targetServiceDir = options.targetServiceDir;
    this.repoRoot = options.repoRoot ?? process.cwd();
    this.flakyRepeats = options.flakyRepeats ?? 3;
    this.execImpl = options.execImpl;

    this.scan = traced(this._scan.bind(this), {
      name: "nightgate.agent.scout",
      kind: "chain",
    });
  }

  /**
   * @param {object} [options]
   * @param {boolean} [options.offline]
   */
  async _scan(options = {}) {
    const [sonarSnapshot, flakyReport] = await Promise.all([
      this.sonarClient.collectSnapshot({
        cwd: this.repoRoot,
        offline: Boolean(options.offline),
      }),
      detectFlakyTests(this.targetServiceDir, {
        repeats: this.flakyRepeats,
        execImpl: this.execImpl,
      }),
    ]);

    const docsDrift = detectDocsDrift(this.targetServiceDir);
    const localCodeFindings = scanLocalCodeHealth(this.targetServiceDir);
    const sonarFindings = normalizeSonarFindings(sonarSnapshot.issues?.issues ?? []);

    const findings = [
      ...sonarFindings,
      ...flakyReport.findings,
      ...docsDrift.findings,
      ...localCodeFindings,
    ];

    return {
      agentId: this.id,
      scannedAt: new Date().toISOString(),
      sonar: sonarSnapshot,
      flakyTests: flakyReport,
      docsDrift,
      findings,
      summary: {
        totalFindings: findings.length,
        sonarIssueCount: sonarFindings.length,
        flakyDetected: flakyReport.flaky,
        docsDriftCount: docsDrift.findings.length,
        localSmellCount: localCodeFindings.length,
      },
    };
  }
}
