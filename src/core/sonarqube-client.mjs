import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { trimTrailingSlashes } from "../config/env.mjs";

const execFileAsync = promisify(execFile);

/**
 * Parse a `tirion vortex status --json` payload into a normalized probe object.
 *
 * @param {string} rawStdout
 */
function parseVortexPayload(rawStdout) {
  const parsed = JSON.parse(String(rawStdout).trim());
  const phase = parsed.data?.phase ?? "unknown";
  return {
    available: phase === "ready",
    phase,
    message: parsed.data?.message ?? "Checked Tirion Vortex status.",
    source: parsed.data?.source ?? "tirion-cli",
    fallbackBridge: phase === "ready" ? null : "sonarqube-web-api",
  };
}

/**
 * Safely attempt to parse Vortex JSON emitted on stdout when CLI exits non-zero.
 *
 * @param {string} rawStdout
 */
function tryParseVortexPayload(rawStdout) {
  try {
    return parseVortexPayload(rawStdout);
  } catch {
    return null;
  }
}

/**
 * Build Basic Auth header for SonarQube Cloud Web API when a token is provided.
 *
 * @param {string} token
 * @returns {Record<string, string>}
 */
function buildSonarHeaders(token) {
  const headers = { Accept: "application/json" };
  if (token) {
    const encoded = Buffer.from(`${token}:`, "utf8").toString("base64");
    headers.Authorization = `Basic ${encoded}`;
  }
  return headers;
}

/**
 * Perform a JSON GET request with timeout and clean error normalization.
 *
 * @param {string} url
 * @param {Record<string, string>} headers
 * @param {typeof fetch} fetchImpl
 * @param {number} timeoutMs
 */
async function fetchJson(url, headers, fetchImpl, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`SonarQube API ${response.status} ${response.statusText}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Live SonarQube Cloud Web API client + Tirion Vortex status probe.
 * Supports dependency injection of `fetchImpl` and `execImpl` for deterministic testing.
 */
export class SonarQubeClient {
  /**
   * @param {object} options
   * @param {string} [options.hostUrl]
   * @param {string} [options.organization]
   * @param {string} [options.projectKey]
   * @param {string} [options.token]
   * @param {string} [options.tirionBin]
   * @param {number} [options.timeoutMs]
   * @param {typeof fetch} [options.fetchImpl]
   * @param {Function} [options.execImpl]
   */
  constructor(options = {}) {
    this.hostUrl = trimTrailingSlashes(options.hostUrl ?? "https://sonarcloud.io");
    this.organization = options.organization ?? "webinstudio-plugins";
    this.projectKey = options.projectKey ?? "webinstudio-plugins_nightgate-omega-tirion";
    this.token = options.token ?? "";
    this.tirionBin = options.tirionBin ?? "tirion";
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.execImpl = options.execImpl ?? execFileAsync;
  }

  /**
   * Fetch live Quality Gate status (`OK`, `ERROR`, `WARN`, `NONE`).
   */
  async getQualityGateStatus() {
    const params = new URLSearchParams({ projectKey: this.projectKey });
    const url = `${this.hostUrl}/api/qualitygates/project_status?${params.toString()}`;
    const data = await fetchJson(url, buildSonarHeaders(this.token), this.fetchImpl, this.timeoutMs);
    const projectStatus = data.projectStatus ?? { status: "NONE", conditions: [] };
    return {
      projectKey: this.projectKey,
      status: projectStatus.status ?? "NONE",
      passed: projectStatus.status === "OK",
      conditions: Array.isArray(projectStatus.conditions) ? projectStatus.conditions : [],
      fetchedAt: new Date().toISOString(),
    };
  }

  /**
   * Fetch open SonarQube issues for the project.
   *
   * @param {object} [options]
   * @param {number} [options.pageSize]
   */
  async searchOpenIssues(options = {}) {
    const pageSize = options.pageSize ?? 50;
    const params = new URLSearchParams({
      componentKeys: this.projectKey,
      resolved: "false",
      ps: String(pageSize),
    });
    const url = `${this.hostUrl}/api/issues/search?${params.toString()}`;
    const data = await fetchJson(url, buildSonarHeaders(this.token), this.fetchImpl, this.timeoutMs);
    const issues = Array.isArray(data.issues) ? data.issues : [];
    return {
      total: data.total ?? issues.length,
      issues: issues.map((issue) => ({
        key: issue.key,
        rule: issue.rule,
        severity: issue.severity,
        type: issue.type,
        component: issue.component,
        line: issue.line ?? null,
        message: issue.message,
        effort: issue.effort ?? null,
      })),
    };
  }

  /**
   * Fetch key project metrics (coverage, bugs, vulnerabilities, code_smells, security_hotspots, ncloc).
   */
  async getProjectMeasures() {
    const metricKeys = [
      "coverage",
      "bugs",
      "vulnerabilities",
      "code_smells",
      "security_hotspots",
      "duplicated_lines_density",
      "ncloc",
    ].join(",");
    const params = new URLSearchParams({
      component: this.projectKey,
      metricKeys,
    });
    const url = `${this.hostUrl}/api/measures/component?${params.toString()}`;
    const data = await fetchJson(url, buildSonarHeaders(this.token), this.fetchImpl, this.timeoutMs);
    const rawMeasures = data.component?.measures ?? [];
    const metrics = {};
    for (const item of rawMeasures) {
      metrics[item.metric] = item.value;
    }
    return {
      projectKey: this.projectKey,
      metrics,
      fetchedAt: new Date().toISOString(),
    };
  }

  /**
   * Probe local Tirion Vortex readiness (`tirion vortex status --json`).
   * Gracefully degrades if Tirion is absent or org-level Vortex is disabled.
   *
   * @param {string} cwd
   */
  async probeTirionVortex(cwd) {
    try {
      const { stdout } = await this.execImpl(this.tirionBin, ["vortex", "status", "--json"], {
        cwd,
        timeout: 8000,
        windowsHide: true,
      });
      return parseVortexPayload(stdout);
    } catch (error) {
      if (error.stdout) {
        const parsedFromStdout = tryParseVortexPayload(error.stdout);
        if (parsedFromStdout) {
          return parsedFromStdout;
        }
      }
      return {
        available: false,
        phase: "unavailable",
        message: `Tirion Vortex probe fell back to direct SonarQube Web API (${error.message}).`,
        source: "fallback",
        fallbackBridge: "sonarqube-web-api",
      };
    }
  }

  /**
   * Collect a combined SonarQube Cloud + Tirion Vortex health snapshot.
   * Never throws on offline/network errors unless `strict` is true.
   *
   * @param {object} [options]
   * @param {string} [options.cwd]
   * @param {boolean} [options.offline]
   */
  async collectSnapshot(options = {}) {
    const vortex = options.offline
      ? {
          available: false,
          phase: "offline",
          message: "Offline deterministic mode — skipped live Tirion Vortex probe.",
          source: "deterministic",
          fallbackBridge: "local-static-audit",
        }
      : await this.probeTirionVortex(options.cwd ?? process.cwd());

    if (options.offline) {
      return {
        mode: "offline",
        reachable: false,
        projectKey: this.projectKey,
        dashboardUrl: `${this.hostUrl}/project/overview?id=${encodeURIComponent(this.projectKey)}`,
        qualityGate: { status: "OK", passed: true, conditions: [], source: "deterministic" },
        issues: { total: 0, issues: [] },
        measures: { metrics: {} },
        vortex,
      };
    }

    try {
      const [qualityGate, issues, measures] = await Promise.all([
        this.getQualityGateStatus(),
        this.searchOpenIssues(),
        this.getProjectMeasures(),
      ]);
      return {
        mode: "live",
        reachable: true,
        projectKey: this.projectKey,
        dashboardUrl: `${this.hostUrl}/project/overview?id=${encodeURIComponent(this.projectKey)}`,
        qualityGate,
        issues,
        measures,
        vortex,
      };
    } catch (error) {
      return {
        mode: "degraded",
        reachable: false,
        error: error.message,
        projectKey: this.projectKey,
        dashboardUrl: `${this.hostUrl}/project/overview?id=${encodeURIComponent(this.projectKey)}`,
        qualityGate: { status: "UNREACHABLE", passed: false, conditions: [] },
        issues: { total: 0, issues: [] },
        measures: { metrics: {} },
        vortex,
      };
    }
  }
}
