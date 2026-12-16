import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ScoutAgent,
  detectDocsDrift,
  detectFlakyTests,
  extractDocumentedSymbols,
  extractExportedSymbols,
  scanLocalCodeHealth,
} from "../src/agents/scout-agent.mjs";
import { TriageAgent, classifyFinding, isProtectedPath } from "../src/agents/triage-agent.mjs";
import { NightGateMemoryHub } from "../src/core/memory-hub.mjs";
import { SonarQubeClient } from "../src/core/sonarqube-client.mjs";

test("extractExportedSymbols and extractDocumentedSymbols detect missing and stale docs", () => {
  const exported = extractExportedSymbols(`
    export function alpha() {}
    export const beta = 1;
    export { gamma as gammaAlias, delta } from "./other.mjs";
  `);
  assert.deepEqual(exported, ["alpha", "beta", "delta", "gammaAlias"]);

  const documented = extractDocumentedSymbols(`
    # API
    ## \`alpha\`
    ### \`oldSymbol\`
  `);
  assert.deepEqual(documented, ["alpha", "oldSymbol"]);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ng-drift-"));
  try {
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "docs"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "src", "index.mjs"), "export function alpha() {}\nexport const beta = 1;\n");
    fs.writeFileSync(path.join(tmp, "docs", "API.md"), "## `alpha`\n## `removedFn`\n");

    const drift = detectDocsDrift(tmp);
    assert.equal(drift.checked, true);
    assert.deepEqual(drift.undocumentedExports, ["beta"]);
    assert.deepEqual(drift.staleDocumentedSymbols, ["removedFn"]);
    assert.equal(drift.findings.length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scanLocalCodeHealth catches var and console.log issues", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ng-smell-"));
  try {
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "src", "sample.mjs"),
      "var legacy = 1;\nconsole.log(legacy);\n",
      "utf8",
    );
    const findings = scanLocalCodeHealth(tmp);
    assert.equal(findings.length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("detectFlakyTests identifies flaky vs deterministic failing vs healthy test suites", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ng-flaky-"));
  try {
    fs.mkdirSync(path.join(tmp, "test"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "test", "dummy.test.mjs"), "", "utf8");

    let call = 0;
    const flakyRes = await detectFlakyTests(tmp, {
      repeats: 3,
      execImpl: async () => {
        call += 1;
        if (call === 2) {
          throw new Error("intermittent timeout");
        }
        return { stdout: "ok" };
      },
    });
    assert.equal(flakyRes.flaky, true);
    assert.equal(flakyRes.passedRuns, 2);
    assert.equal(flakyRes.failedRuns, 1);
    assert.equal(flakyRes.findings[0].category, "flaky_test");

    const failRes = await detectFlakyTests(tmp, {
      repeats: 2,
      execImpl: async () => {
        throw new Error("always fails");
      },
    });
    assert.equal(failRes.flaky, false);
    assert.equal(failRes.failedRuns, 2);
    assert.equal(failRes.findings[0].category, "test_failure");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("TriageAgent enforces strict SAFE_AUTOFIX vs NEEDS_HUMAN policy", async () => {
  assert.equal(isProtectedPath("target-service/src/auth-guard.mjs"), true);
  assert.equal(isProtectedPath("src/db/schema-migration.mjs"), true);
  assert.equal(isProtectedPath("target-service/src/payload-normalizer.mjs"), false);

  const authClassified = classifyFinding({
    id: "f1",
    category: "code_smell",
    severity: "MINOR",
    file: "target-service/src/auth-guard.mjs",
    message: "Refactor signature helper",
  });
  assert.equal(authClassified.decision, "NEEDS_HUMAN");

  const vulnClassified = classifyFinding({
    id: "f2",
    category: "sonar_issue",
    type: "VULNERABILITY",
    severity: "CRITICAL",
    file: "target-service/src/payload-normalizer.mjs",
    message: "Injection risk",
  });
  assert.equal(vulnClassified.decision, "NEEDS_HUMAN");

  const breakingClassified = classifyFinding({
    id: "f3",
    category: "docs_drift",
    severity: "MAJOR",
    file: "target-service/src/index.mjs",
    breakingChange: true,
    message: "Remove exported symbol",
  });
  assert.equal(breakingClassified.decision, "NEEDS_HUMAN");

  const safeClassified = classifyFinding({
    id: "f4",
    category: "docs_drift",
    severity: "MINOR",
    file: "target-service/docs/API.md",
    message: "Document extractEventFingerprint",
  });
  assert.equal(safeClassified.decision, "SAFE_AUTOFIX");

  const memoryHub = new NightGateMemoryHub();
  await memoryHub.remember({
    agentId: "scout-agent",
    content: "Docs drift recurring in target-service/docs/API.md",
    tags: ["docs-drift"],
  });

  const triage = new TriageAgent({ memoryHub });
  const result = await triage.triage([authClassified, safeClassified]);
  assert.equal(result.safeAutofix.length, 1);
  assert.equal(result.needsHuman.length, 1);
  assert.equal(result.priorMemories.length >= 1, true);
});

test("ScoutAgent aggregates SonarQube issues, flaky tests, docs drift, and local smells", async () => {
  const client = new SonarQubeClient({
    fetchImpl: async (url) => {
      if (String(url).includes("issues/search")) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          json: async () => ({
            total: 1,
            issues: [
              {
                key: "ISS-1",
                rule: "javascript:S1481",
                severity: "MINOR",
                type: "CODE_SMELL",
                component: "proj:target-service/src/payload-normalizer.mjs",
                line: 16,
                message: "Remove unused variable.",
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({
          projectStatus: { status: "OK", conditions: [] },
          component: { measures: [] },
        }),
      };
    },
    execImpl: async () => ({ stdout: JSON.stringify({ data: { phase: "disabled", message: "off" } }) }),
  });

  const scout = new ScoutAgent({
    sonarClient: client,
    targetServiceDir: path.resolve(process.cwd(), "target-service"),
    flakyRepeats: 1,
    execImpl: async () => ({ stdout: "ok" }),
  });

  const report = await scout.scan({ offline: false });
  assert.equal(report.summary.sonarIssueCount, 1);
  assert.equal(report.flakyTests.flaky, false);
  assert.equal(report.docsDrift.checked, true);
});
