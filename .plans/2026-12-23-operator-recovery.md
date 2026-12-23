# Operator recovery on main
Source is the sibling operator-recovery spec. Preserve working tree and do not commit. Autonomous mode. Tasks 1–3 are independent and can run via parallel subagents.

- [x] 1. Improve shared operator policy and benchmark protocol in fast-operator-context.ts and benchmarks/runner.ts. Preserve strict grading, test with simulator checks and npm run bench -- all --json twice. Inspect failures.
- [x] 2. Validate and improve conversational window resolution and coding handoff in host agent.ts and related resolution helpers. Add regression cases to operator-focus-benchmark.test.ts. Verify with npm run bench:host.
- [x] 3. Improve lifecycle and browser verification/recovery in scripts/lib and macOS scripts and add multi-step fault cases to skydive-multiclick-and-speed.test.ts. Verify with targeted Vitest.
- [x] 4. Exercise real model and desktop through isolated chat, strengthen host execution and safety as live failures warrant. Add repeatable benchmarks. Run npm test, npm run typecheck, npm run bench:host, native live scripts and bash run.sh. Verify installed host and review changes. Record results in live-macos-results.md.
