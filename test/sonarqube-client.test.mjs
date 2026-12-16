import assert from "node:assert/strict";
import test from "node:test";
import { SonarQubeClient } from "../src/core/sonarqube-client.mjs";

function makeMockFetch(responses) {
  return async (url) => {
    for (const [needle, spec] of Object.entries(responses)) {
      if (String(url).includes(needle)) {
        return {
          ok: spec.ok ?? true,
          status: spec.status ?? 200,
          statusText: spec.statusText ?? "OK",
          json: async () => spec.body,
        };
      }
    }
    return { ok: false, status: 404, statusText: "Not Found", json: async () => ({}) };
  };
}

test("SonarQubeClient collects live quality gate, issues, measures, and Vortex status", async () => {
  const client = new SonarQubeClient({
    hostUrl: "https://sonarcloud.io",
    organization: "webinstudio-plugins",
    projectKey: "webinstudio-plugins_nightgate-omega-tirion",
    token: "mock-token",
    fetchImpl: makeMockFetch({
      "qualitygates/project_status": {
        body: { projectStatus: { status: "OK", conditions: [{ metricKey: "new_bugs", status: "OK" }] } },
      },
      "issues/search": {
        body: {
          total: 1,
          issues: [
            {
              key: "AX1",
              rule: "javascript:S3504",
              severity: "MAJOR",
              type: "CODE_SMELL",
              component: "proj:target-service/src/payload-normalizer.mjs",
              line: 15,
              message: "Unexpected var, use let or const instead.",
            },
          ],
        },
      },
      "measures/component": {
        body: {
          component: {
            measures: [
              { metric: "coverage", value: "92.4" },
              { metric: "bugs", value: "0" },
              { metric: "code_smells", value: "1" },
            ],
          },
        },
      },
    }),
    execImpl: async () => ({
      stdout: JSON.stringify({
        data: { phase: "ready", message: "Vortex connected.", source: "settings" },
      }),
    }),
  });

  const snap = await client.collectSnapshot({ cwd: process.cwd(), offline: false });
  assert.equal(snap.mode, "live");
  assert.equal(snap.reachable, true);
  assert.equal(snap.qualityGate.status, "OK");
  assert.equal(snap.qualityGate.passed, true);
  assert.equal(snap.issues.total, 1);
  assert.equal(snap.measures.metrics.coverage, "92.4");
  assert.equal(snap.vortex.available, true);
  assert.equal(snap.vortex.phase, "ready");
});

test("SonarQubeClient degrades cleanly on network errors and supports offline mode", async () => {
  const client = new SonarQubeClient({
    fetchImpl: async () => ({ ok: false, status: 503, statusText: "Service Unavailable" }),
    execImpl: async () => {
      throw new Error("tirion missing");
    },
  });

  const offlineSnap = await client.collectSnapshot({ offline: true });
  assert.equal(offlineSnap.mode, "offline");
  assert.equal(offlineSnap.qualityGate.passed, true);
  assert.equal(offlineSnap.vortex.phase, "offline");

  const degradedSnap = await client.collectSnapshot({ offline: false });
  assert.equal(degradedSnap.mode, "degraded");
  assert.equal(degradedSnap.reachable, false);
  assert.equal(degradedSnap.qualityGate.status, "UNREACHABLE");
  assert.equal(degradedSnap.vortex.fallbackBridge, "sonarqube-web-api");

  // Also test non-zero tirion vortex exit that still writes valid JSON to stdout
  const vortexDisabledClient = new SonarQubeClient({
    execImpl: async () => {
      const err = new Error("exit 1");
      err.stdout = JSON.stringify({
        data: { phase: "disabled", message: "Vortex is off.", source: "settings" },
      });
      throw err;
    },
  });
  const vortex = await vortexDisabledClient.probeTirionVortex(process.cwd());
  assert.equal(vortex.available, false);
  assert.equal(vortex.phase, "disabled");
  assert.equal(vortex.fallbackBridge, "sonarqube-web-api");
});
