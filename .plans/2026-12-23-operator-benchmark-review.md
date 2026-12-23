# Operator benchmark review

Reviewed the uncommitted benchmark files and the additions to package.json and README.md against main. Production code, unrelated ongoing edits and regular test files are outside this change.

## Blockers fixed

1. A single preplanned batch could get recovery credit without the model seeing an error. The in-memory desktop now checks whether failure was known before dispatch. The negative test rejects a batch with both readers, and the positive route recovers on the next decision (benchmarks/desktop.ts:39–40,78–87 and benchmarks/checks.ts:111).
2. A draft could pass by repeating the weekday. The draft scenarios now check for agreement or the demo subject as well as the date (benchmarks/runner.ts:63 and benchmarks/checks.ts:110). This is a heuristic for content, independent of the action block.

Both fixes are in the working tree. No commits were made. A second review found no remaining blockers in the benchmark changes.

## Simplification

The simulated report now shares the host's timing calculations via summarizeTraceSpeed (benchmarks/report.ts:7–17 and packages/host/src/debug-log.ts:239). The benchmark-only runner adapter supplies one method to pre-turn hydration (benchmarks/runner.ts:97–101). It has no live ScriptRunner instance.

## Performance

With the same Node process launch command per invocation, help took 66 ms, listing took 68 ms and importing 10,000 synthetic matching trace records took 76 ms, including startup. These are one-off local harness measurements. No live model timings were collected. Normal scripts stayed unchanged. Vitest list --filesOnly found 51 files and zero benchmark files.

## Safety, concurrency and deployment

Only a valid selection reaches the model loop (benchmarks/cli.ts:19–54). The subprocess has a constant executable, text-only arguments, shell disabled and a bounded timeout (benchmarks/runner.ts:27–36). Tool replies are data. Only approved in-memory operations are dispatched (benchmarks/desktop.ts:37–76). Batches and cases run sequentially with new state per case. A blocked step terminates its case and discards simulated state. The trace importer matches exact text locally and reports aggregates (benchmarks/report.ts:41–69). No shared writes, database, deployment change or permission grants.

## Verification and limitations

- The isolated checks passed 11/11. They cover all 14 scripted routes, wrong order, bad final state, denied actions, untrusted inputs, timing, invalid selections and private trace fields. CLI checks use a temporary executable on an isolated PATH (benchmarks/checks.ts:135–176).
- Benchmark typechecking passed. Missing trace input produced exit 2. Listing returned 14 cases, 4 quick.
- Two regular npm test runs returned 316 passed / 8 failed, then 314 passed / 10 failed. The second run reported chat queue, keep-awake, pending intents, recipe recovery, multiclick, send verification and approval failures. No benchmark was discovered. No clean baseline comparison was made.
- The model endpoint and native desktop were deliberately not exercised. Live provider response quality, command costs and end-to-end host performance remain unmeasured.
- The guide describes the distinction between recorded host timings and simulated scores, local isolation, and wording sensitivity (benchmarks/README.md:14–37).

## TLDR

1. **Recovery now requires seeing a failure.** A batch of guesses cannot earn recovery credit.
2. **A weekday alone no longer counts as a draft.** The checks still use words and may misgrade paraphrases.
3. **Timing reports share host statistics.** Importing 10,000 synthetic traces took 76 ms with startup.
4. **The regular suite remains red.** The last run failed 10 of 324 tests. All 11 separate checks passed without paid calls.

Verdict — Approve the standalone benchmark changes. The regular suite remains unresolved.
