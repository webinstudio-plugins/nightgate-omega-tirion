# Headless Tirion Session Proof

This directory stores sanitized, verbatim artifacts from live headless `tirion` CLI remediation runs executed against this repository.

## Session `sess_b3759b7c8c3134be` (2026-12-17)

- **Tirion CLI Version:** `0.5.0.983+a793bae22837`
- **Invocation Mode:** Headless `--prompt` with `--format jsonl --result-file ... --prompt-permission-mode auto-approve-ask --shell-sandbox best-effort`
- **Model Route:** Local CPU-isolated Ollama (`qwen2.5:3b`, `num_ctx=32768`, `estimated_usd_micros: 0`)
- **Outcome:** `completed` (`exit_code: 0`)
- **Wire Events Recorded:** 150 `PromptWireEvent` JSONL lines ([2026-12-17-target-service-remediation.jsonl](2026-12-17-target-service-remediation.jsonl))
- **Result Aggregate:** [2026-12-17-target-service-remediation.result.json](2026-12-17-target-service-remediation.result.json)
- **Remediation Performed by Tirion `apply_patch`:**
  - Replaced legacy `var normalizedType` with `const normalizedType` in `target-service/src/payload-normalizer.mjs`
  - Removed unused `const legacyDebugFlag = false;` in `target-service/src/payload-normalizer.mjs`
  - Demonstrated Tirion's built-in optimistic concurrency guard (`Stale` check on missing `expected_sha256` followed by self-corrected atomic `apply_patch: Success`)
  - Respected NightGate safety boundaries: zero modifications to protected `target-service/src/auth-guard.mjs`
