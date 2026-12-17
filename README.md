# NightGate (`nightgate-omega-tirion`)

**Crash-safe autonomous overnight tech-debt, flaky-test & docs-drift crew built with [Tirion](https://tirion.dev), orchestrated on [Omega](https://docs.futureagi.com/docs/omega), and gated by [SonarQube Cloud](https://sonarcloud.io/project/overview?id=webinstudio-plugins_nightgate-omega-tirion).**

### Live Links & Verified 6.50-Hour Unattended Overnight Proof
- **2m 34s Live 1080p Demo Video (Morning Report + Live SonarQube Cloud Gate + OS `SIGKILL` Pull-the-Plug Test + Headless Tirion Remediation):**
  https://youtu.be/dVBX08vhazc
- **Interactive Morning Report Dashboard (`Best Morning Report`):**
  https://nightgate-shift.pages.dev/
- **Live SonarQube Cloud Quality Gate (`OK` · `95.1%` coverage · `0` bugs / `0` vulns / `0` code smells · `3 → 0` remediated):**
  https://sonarcloud.io/project/overview?id=webinstudio-plugins_nightgate-omega-tirion
- **Real 6.50-Hour Unattended Shift (`27 / 27` cycles, `2026-12-16T19:14:17Z` → `2026-12-17T01:44:27Z`, Cycle 12 real OS `SIGKILL` on PID `66064` → resumed from Step 3/6 with `0` duplicate side effects):**
  - Executive report: [docs/overnight-shift-2026-12-17/morning-report.md](docs/overnight-shift-2026-12-17/morning-report.md)
  - Timestamped shift log: [docs/overnight-shift-2026-12-17/night-shift.log](docs/overnight-shift-2026-12-17/night-shift.log)
  - Cycle 12 `SIGKILL` recovery checkpoint & idempotency ledger: [docs/overnight-shift-2026-12-17/cycle12-sigkill-recovery/](docs/overnight-shift-2026-12-17/cycle12-sigkill-recovery/)
  - Headless Tirion remediation JSONL (`sess_b3759b7c8c3134be`, `150` `PromptWireEvent` lines): [docs/tirion-sessions/](docs/tirion-sessions/)

NightGate runs unattended overnight shifts that scan your repository for SonarQube Cloud issues, flaky test suites, and docs-vs-code API drift; enforce strict safety boundaries so security/auth/schema code is **never** auto-merged; dispatch low-risk remediation to headless **Tirion** supervised by **Omega**; revert automatically if any test or Quality Gate check fails; survive abrupt `SIGKILL` crashes with **zero duplicate side effects**; and leave an honest executive **Morning Report** on your desk by sunrise.

---

## Architecture

```mermaid
flowchart LR
  SQ[SonarQube Cloud API\n+ Tirion Vortex Probe] --> S1[Step 1: ScoutAgent\nIssues + Flaky Tests + Docs Drift]
  S1 --> S2[Step 2: TriageAgent\nSAFE_AUTOFIX vs NEEDS_HUMAN]
  S2 -->|Protected Paths / High Risk| HUMAN[Blocked / Needs You\nHuman Review Queue]
  S2 -->|Low-Risk Hygiene| S3[Step 3: TirionWorkerSupervisor\nOmega SubagentSupervisor + Headless Tirion]
  S3 --> S4[Step 4: GateVerifierAgent\nTest Repeats + Quality Gate OK]
  S4 -->|FAIL -> Snapshot Rollback| HUMAN
  S4 -->|PASS| S5[Step 5: Omega MemoryHub\n+ SqliteWorkflowStore]
  S5 --> S6[Step 6: MorningBrieferAgent\nmorning-report.md + json + log]

  JOURNAL[(Omega FileOmegaDurableTaskJournalStore\n+ Atomic checkpoint.json + effects.jsonl)] -.-> S1
  JOURNAL -.-> S2
  JOURNAL -.-> S3
  JOURNAL -.-> S4
  JOURNAL -.-> S5
  JOURNAL -.-> S6
```

### Real Omega SDK Integration (`@future-agi/omega-*`)
- **Durable Execution & Crash Recovery (Omega Cookbook 39):** `FileOmegaDurableTaskJournalStore`, `planOmegaDurableTaskRecovery`, and `runOmegaDurableTaskEpoch` (with `takeOverStepIds` for `SIGKILL`-interrupted steps) paired with atomic `checkpoint.json` (temp-file + `renameSync`) and append-only `effects.jsonl` idempotency auditing.
- **Supervised Headless Tirion Workers (Omega Cookbook 52):** `CommandSubagentRunner`, `SubagentSupervisor`, `FileSubagentSessionStore`, `LocalSandbox`, `createShellSubagentProfile`, and `createSubagentSessionReplay` in [src/agents/tirion-supervisor.mjs](src/agents/tirion-supervisor.mjs).
- **Observability, Workflow State & Episodic Memory:** `@future-agi/omega-sdk` (`traced`, `withTraceSink`), `FileTraceSink`, `SqliteWorkflowStore`, and `@future-agi/omega-memory` (`InMemoryMemoryStore` persisted via atomic cross-platform JSON snapshots).

### Tirion & SonarQube Cloud Integration
- **Headless Tirion CLI:** Invokes `tirion --prompt "..." --format jsonl --result-file ... --prompt-permission-mode auto-approve-ask` under Omega supervision, with real sanitized headless session transcripts archived in [docs/tirion-sessions/](docs/tirion-sessions/).
- **Live SonarQube Cloud Gate:** Queries live `api/qualitygates/project_status`, `api/issues/search`, and `api/measures/component` on `https://sonarcloud.io/project/overview?id=webinstudio-plugins_nightgate-omega-tirion` and probes `tirion vortex status --json` (gracefully bridging to the direct Web API when org-level Vortex is not enabled).
- **Zero-API-Key Deterministic Mode:** Works out-of-the-box anywhere (`NIGHTGATE_MODE=deterministic`) so reviewers can run the entire test suite and Pull-the-Plug `SIGKILL` crash test with **zero API keys**.

---

## Quickstart (Zero API Keys Required)

```bash
git clone https://github.com/webinstudio-plugins/nightgate-omega-tirion.git
cd nightgate-omega-tirion
npm install

# 1. Run full unit + integration test suite with LCOV coverage
npm run test:coverage

# 2. Run the live "Pull-the-Plug" SIGKILL crash-safety verification
npm run test:pull-the-plug

# 3. Run a deterministic 6-step shift demo
npm run shift:demo
```

---

## Pull-the-Plug Crash Safety Verification

Run `npm run test:pull-the-plug` to reproduce an abrupt power-loss/container-eviction test:

1. Spawns a real child Node.js process running a 6-step NightGate shift.
2. Waits until Step 2 is atomically checkpointed and Step 3 emits `STEP3_STARTED`.
3. Delivers a real OS-level **`SIGKILL`** to the worker process mid-step.
4. Immediately spawns a fresh Node.js process pointing at the same `runs/<shiftId>/` directory.
5. Asserts:
   - Steps 1–2 are replayed from Omega's durable journal with **0 re-executions** and **0 duplicate entries** in `effects.jsonl`.
   - Steps 3–6 complete cleanly under the new PID.
   - `morning-report.md` explicitly records the crash timestamp and `picked up again from step 3 of 6`.

---

## Unattended Overnight Shift Daemon (`>= 6.5 Hours`)

Copy `.env.example` to `.env` with your `SONAR_TOKEN`, then launch an unattended overnight patrol:

```bash
# Full 6.5-hour unattended patrol (polls SonarQube Cloud every 15m + mid-shift SIGKILL drill at cycle 12)
npm run shift:overnight

# Fast 2-cycle smoke test with mid-shift crash-recovery drill
node src/cli/overnight-shift.mjs --cycles 2 --interval-seconds 2 --crash-at-cycle 2 --offline
```

Artifacts produced in `runs/`:
- `runs/morning-report.md` & `runs/morning-report.json` — executive summary, SonarQube Quality Gate metrics, crash-recovery proof, and `"Blocked / Needs You"` items
- `runs/night-shift.log` & `runs/night-shift-events.jsonl` — timestamped unattended shift log
- `runs/<shiftId>/checkpoint.json`, `effects.jsonl`, `omega-durable-journal.jsonl`, `omega-subagent-sessions.json`, `omega-traces.json`, `workflow.sqlite`

---

## Project Structure

- [src/core/durable-orchestrator.mjs](src/core/durable-orchestrator.mjs) — 6-superstep Omega Durable Task orchestrator
- [src/core/ledger.mjs](src/core/ledger.mjs) — Atomic `checkpoint.json` & `effects.jsonl` idempotency ledger
- [src/core/sonarqube-client.mjs](src/core/sonarqube-client.mjs) — Live SonarQube Cloud Web API + Tirion Vortex probe
- [src/core/memory-hub.mjs](src/core/memory-hub.mjs) — Omega MemoryHub with cross-platform persistence
- [src/agents/scout-agent.mjs](src/agents/scout-agent.mjs) — SonarQube, multi-repeat flaky-test & docs-drift scanner
- [src/agents/triage-agent.mjs](src/agents/triage-agent.mjs) — `SAFE_AUTOFIX` vs `NEEDS_HUMAN` safety policy engine
- [src/agents/tirion-supervisor.mjs](src/agents/tirion-supervisor.mjs) — Omega Cookbook 52 supervisor for headless Tirion CLI
- [src/agents/gate-verifier-agent.mjs](src/agents/gate-verifier-agent.mjs) — Post-edit verification + automatic snapshot rollback
- [src/agents/morning-briefer-agent.mjs](src/agents/morning-briefer-agent.mjs) — Honest Morning Report generator
- [target-service/](target-service/) — Realistic webhook microservice patrolled and remediated by NightGate

---

## Tooling & AI Assistance Disclosure

Built for the **WeMakeDevs Night Shift Hackathon** using:
- **Tirion** (`0.5.0.983`) for headless repository inspection and code remediation
- **Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory` `1.4.0`) for multi-agent supervision, durable execution journals, workflow storage, tracing, and memory
- **SonarQube Cloud** (`SonarSource/sonarqube-scan-action@v5`) for continuous static analysis and Quality Gate enforcement
- **AI Coding Assistants** (Antigravity / Gemini and local CPU-isolated Ollama models via Tirion) assisted with code authoring, test design, and remediation verification; all tests, `SIGKILL` crash drills, and CI/SonarQube scans were executed and verified end-to-end.

## License

MIT — see [LICENSE](LICENSE).
