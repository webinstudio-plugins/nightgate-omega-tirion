import fs from "node:fs";
import path from "node:path";

/**
 * Parse a .env file into key/value pairs without mutating process.env
 * for keys already set in the environment.
 *
 * @param {string} content
 * @returns {Record<string, string>}
 */
export function parseEnvContent(content) {
  const result = {};
  const lines = String(content).split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const sep = line.indexOf("=");
    if (sep <= 0) {
      continue;
    }
    const key = line.slice(0, sep).trim();
    let value = line.slice(sep + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

/**
 * Remove trailing forward slashes from a URL string in linear time (no regex backtracking).
 *
 * @param {string} value
 * @returns {string}
 */
export function trimTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value.codePointAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

/**
 * Load .env from repoRoot into an isolated config object (merged with process.env,
 * where explicit process.env always takes precedence). Never logs or returns raw
 * tokens in serialized summaries.
 *
 * @param {object} [options]
 * @param {string} [options.repoRoot]
 * @param {NodeJS.ProcessEnv} [options.env]
 */
export function loadNightGateConfig(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const baseEnv = options.env ?? process.env;
  const envFilePath = path.join(repoRoot, ".env");

  let fileValues = {};
  if (fs.existsSync(envFilePath)) {
    fileValues = parseEnvContent(fs.readFileSync(envFilePath, "utf8"));
  }

  const get = (key, fallback = "") => {
    const fromProcess = baseEnv[key];
    if (fromProcess !== undefined && fromProcess !== "") {
      return fromProcess;
    }
    const fromFile = fileValues[key];
    if (fromFile !== undefined && fromFile !== "") {
      return fromFile;
    }
    return fallback;
  };

  const modeRaw = get("NIGHTGATE_MODE", "deterministic").toLowerCase();
  const mode = modeRaw === "tirion" ? "tirion" : "deterministic";

  return {
    repoRoot,
    runsRoot: path.resolve(repoRoot, get("NIGHTGATE_RUNS_DIR", "runs")),
    targetServiceDir: path.resolve(repoRoot, get("NIGHTGATE_TARGET_DIR", "target-service")),
    mode,
    sonar: {
      hostUrl: trimTrailingSlashes(get("SONAR_HOST_URL", "https://sonarcloud.io")),
      organization: get("SONAR_ORGANIZATION", "webinstudio-plugins"),
      projectKey: get("SONAR_PROJECT_KEY", "webinstudio-plugins_nightgate-omega-tirion"),
      token: get("SONAR_TOKEN", ""),
    },
    tirion: {
      bin: get("TIRION_BIN", "tirion"),
      providerProfile: get("TIRION_BUILD_PROVIDER_PROFILE", ""),
      baseModel: get("TIRION_BUILD_BASE_MODEL", ""),
      timeoutSeconds: Number.parseInt(get("TIRION_TIMEOUT_SECONDS", "120"), 10) || 120,
    },
  };
}

/**
 * Return a safe redacted summary of config for logs and reports (never exposes tokens).
 *
 * @param {ReturnType<typeof loadNightGateConfig>} config
 */
export function redactConfig(config) {
  return {
    repoRoot: config.repoRoot,
    runsRoot: config.runsRoot,
    targetServiceDir: config.targetServiceDir,
    mode: config.mode,
    sonar: {
      hostUrl: config.sonar.hostUrl,
      organization: config.sonar.organization,
      projectKey: config.sonar.projectKey,
      tokenConfigured: Boolean(config.sonar.token),
    },
    tirion: {
      bin: config.tirion.bin,
      providerProfile: config.tirion.providerProfile || null,
      baseModel: config.tirion.baseModel || null,
      timeoutSeconds: config.tirion.timeoutSeconds,
    },
  };
}
