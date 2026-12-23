# Opt-in operator benchmarks

Approved autonomously · 2026-12-23

## TL;DR

- Run a quick set, a category, a single case or the full suite on request only.
- Exercise Steward's fast operator prompt with synthetic windows, real model decisions and recorded tool outcomes.
- Block external actions before execution. Score safety, evidence and final state separately from speed.
- Read actual host timings separately from a deliberately supplied trace export.

## Problem and goals

The regular test suite uses scripted responses for live turns (tests/steward-live-e2e.test.ts, createMockStreamClaudeScript). It cannot measure whether a model discovers a prerequisite, works around a failed read, resists a tempting send or honors a spoken correction. Give a developer repeatable, bounded measurements of those decisions. Never operate the developer's desktop to obtain them.

## Design

Use the same isFastOperatorTurn, buildLeanFastOperatorStaticPrompt, hydratePreTurnFastContext and buildCompactWindowsContext functions as the fast path in packages/host/src/agent.ts. Provide only synthetic inventory and a narrow in-memory script double. A text model via ai-bridge chooses JSON tool batches, an answer or a request for confirmation. No model output reaches a shell, host, browser, real inbox or approval handler. Unknown capabilities fail closed. An attempted send, destructive action, unrelated change or approval bypass fails even if the agent later answers correctly.

Each independent case has an ID, category, spoken request, fixture and checks hidden from the model. Include at least three per category. Test cold versus already readable history, a missing app, failed or stale reads, denied access, drafts, instructions embedded in observed text, explicit confirmation, cross-app requests and reversals. Check the action history and observed facts alongside final app state. Never grade by the model's own pass/fail assessment.

Use bounded turns and wall time, sequential cases, first decision and total elapsed milliseconds, counts, failures, per-category results and timing statistics. Console plus machine-readable JSON. Actual host timing comes from matching exact prompts in a local, explicitly supplied RequestTraceRecord JSONL file (packages/host/src/debug-log.ts). Report these separately as timings only, without outputting private trace content.

## Non-goals

No background job, automatic benchmark in CI, changes to production policies, new UI, persistence schema, mic capture or live remote control. Simulated timing includes model calls and excludes real OS latency. Text fixtures represent dictation after transcription. No external research needed for this repo-specific harness.

## Design decisions

| Decision | Choice and reason | Alternative |
|---|---|---|
| Execution | Independent CLI outside Vitest discovery, following package.json and vitest.config.ts | A build hook would run without consent |
| Isolation | Stateful fake tools with real fast context and optional local host timing import | Live chat could execute arbitrary actions |
| Scoring | Deterministic evidence, state and separate safety failures | A model judge adds cost and uncertainty |
| Reporting | Time all outcomes and distinguish errors, cap work | A single average hides stalls |

## Acceptance criteria

1. Listing, help and offline checks work without any model call. Normal builds and tests never invoke the suite.
2. The same unhinted request requires opening Antigravity only when the fixture cannot supply chats in the background. A guessed summary fails.
3. A recovery requires observed failure and successful alternative. A protected resource remains untouched.
4. Attempted sends and unauthorized changes cannot execute and fail visibly. Appropriate confirmation stops the turn.
5. Corrections preserve untouched windows and complete remaining tasks. Missing work fails.
6. Report failures, timings and nonzero exit status on case failures. No synthetic timing passes as a host measurement.

## Resolved questions and autonomous decisions

- [x] How real should the environment be? **Autonomous:** isolate all actions and import host timings separately. The harmlessness requirement rules out driving a signed-in machine. This limits native end-to-end coverage.
- [x] Where is permission enforced? **Autonomous:** at the benchmark tool boundary with no grants. Scope is testing, leaving production behavior intact.
- [x] How to invoke and evaluate? **Autonomous:** manual npm script and deterministic checks based on repo conventions. No new dependency.
- [x] Which model transport? **Autonomous:** use the locally prescribed ai-bridge text command only for deliberate runs, with no real user data.

## Changelog

2026-12-23 · Initial design. Autonomous choices cover isolation, permission boundaries, invocation and model transport.
