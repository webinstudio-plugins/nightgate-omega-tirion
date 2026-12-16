import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadNightGateConfig } from "../config/env.mjs";
import { runDurableNightShift } from "../core/durable-orchestrator.mjs";

/**
 * Parse CLI flags for `run-shift.mjs`.
 *
 * @param {string[]} argv
 */
export function parseShiftArgs(argv = []) {
  const parsed = {
    shiftId: `shift-${new Date().toISOString().replaceAll(/[:.]/g, "-")}`,
    mode: "",
    runsDir: "",
    offline: false,
    holdStep3Ms: 0,
    flakyRepeats: 2,
    verifyRepeats: 2,
    simulateGateFailure: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--shift-id" && argv[i + 1]) {
      parsed.shiftId = argv[++i];
    } else if (arg === "--mode" && argv[i + 1]) {
      parsed.mode = argv[++i];
    } else if (arg === "--runs-dir" && argv[i + 1]) {
      parsed.runsDir = argv[++i];
    } else if (arg === "--hold-step3-ms" && argv[i + 1]) {
      parsed.holdStep3Ms = Number.parseInt(argv[++i], 10) || 0;
    } else if (arg === "--flaky-repeats" && argv[i + 1]) {
      parsed.flakyRepeats = Number.parseInt(argv[++i], 10) || 2;
    } else if (arg === "--verify-repeats" && argv[i + 1]) {
      parsed.verifyRepeats = Number.parseInt(argv[++i], 10) || 2;
    } else if (arg === "--offline") {
      parsed.offline = true;
    } else if (arg === "--simulate-gate-failure") {
      parsed.simulateGateFailure = true;
    } else if (arg === "--json") {
      parsed.json = true;
    }
  }
  return parsed;
}

/**
 * Execute a single 6-superstep crash-safe NightGate shift from CLI options.
 *
 * @param {string[]} argv
 * @param {object} [overrides]
 */
export async function runShiftCli(argv = process.argv.slice(2), overrides = {}) {
  const args = parseShiftArgs(argv);
  const config = loadNightGateConfig({
    repoRoot: overrides.repoRoot ?? process.cwd(),
    env: {
      ...process.env,
      ...(args.mode ? { NIGHTGATE_MODE: args.mode } : {}),
      ...(args.runsDir ? { NIGHTGATE_RUNS_DIR: args.runsDir } : {}),
    },
  });

  const result = await runDurableNightShift({
    config,
    shiftId: args.shiftId,
    offline: args.offline,
    holdStep3Ms: args.holdStep3Ms,
    flakyRepeats: args.flakyRepeats,
    verifyRepeats: args.verifyRepeats,
    simulateGateFailure: args.simulateGateFailure,
    onLifecycleEvent: (eventName, detail) => {
      if (!args.json) {
        process.stdout.write(`NIGHTGATE_EVENT:${eventName} ${JSON.stringify(detail)}\n`);
      }
    },
  });

  if (args.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(
      `NightGate shift ${result.shiftId} finished (${result.status}), duplicateEffects=${result.idempotencyAudit.duplicateCount}\n`,
    );
  }
  return result;
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  await runShiftCli();
}
