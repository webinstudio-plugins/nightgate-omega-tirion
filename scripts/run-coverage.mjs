import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const COVERAGE_DIR = path.join(REPO_ROOT, "coverage");
const LCOV_PATH = path.join(COVERAGE_DIR, "lcov.info");

fs.mkdirSync(COVERAGE_DIR, { recursive: true });

const testFiles = [
  ...fs
    .readdirSync(path.join(REPO_ROOT, "test"))
    .filter((f) => f.endsWith(".test.mjs"))
    .sort((a, b) => a.localeCompare(b))
    .map((f) => path.join("test", f)),
  ...fs
    .readdirSync(path.join(REPO_ROOT, "target-service", "test"))
    .filter((f) => f.endsWith(".test.mjs"))
    .sort((a, b) => a.localeCompare(b))
    .map((f) => path.join("target-service", "test", f)),
];

const res = spawnSync(
  process.execPath,
  [
    "--experimental-test-coverage",
    "--test-coverage-exclude=test/**",
    "--test-coverage-exclude=target-service/test/**",
    "--test-coverage-exclude=scripts/**",
    "--test-reporter=spec",
    "--test-reporter-destination=stdout",
    "--test-reporter=lcov",
    `--test-reporter-destination=${LCOV_PATH}`,
    "--test",
    ...testFiles,
  ],
  {
    cwd: REPO_ROOT,
    stdio: "inherit",
    windowsHide: true,
  },
);

if (res.status !== 0) {
  process.exit(res.status ?? 1);
}

// Normalize Windows backslashes to forward slashes in lcov.info for SonarQube Cloud compatibility.
if (fs.existsSync(LCOV_PATH)) {
  const raw = fs.readFileSync(LCOV_PATH, "utf8");
  const normalized = raw
    .split(/\r?\n/)
    .map((line) => {
      if (!line.startsWith("SF:")) {
        return line;
      }
      const rawPath = line.slice(3).trim();
      const rel = path.isAbsolute(rawPath) ? path.relative(REPO_ROOT, rawPath) : rawPath;
      return `SF:${rel.replaceAll("\\", "/")}`;
    })
    .join("\n");
  fs.writeFileSync(LCOV_PATH, normalized, "utf8");
  console.log(`Normalized lcov report written to ${LCOV_PATH}`);
}
