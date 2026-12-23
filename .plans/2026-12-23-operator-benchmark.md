# Operator benchmark implementation plan

**Spec / source:** /Users/aashu/coding/my-attempts/remote-control/.specs/2026-12-23-operator-benchmark.md
**Branch:** main

## Progress
- [x] Task 1: Define the scenario catalog and simulated actions
- [x] Task 2: Run and score bounded operator turns
- [x] Task 3: Expose manual reports, document and verify

## Dependencies
Tasks are sequential. Paths below use the workspace root /Users/aashu/coding/my-attempts/remote-control.

## Task 1: Define the scenario catalog and simulated actions
**Depends on:** none

**Files:**
- Create: benchmarks/cases.ts, benchmarks/desktop.ts, benchmarks/checks.ts
- Copy from (precedent): packages/host/src/fast-operator-context.ts

**Steps:**
1. Model a Case with a prompt, initial conditions, authorized actions and verifiable answers. Define three or more per category.
2. Implement Desktop with a synthetic window inventory, read-only hydration adapter, and apply(batch) that allows only scoped in-memory actions. Reject unsupported actions and record blocked attempts.
3. Add offline node:test checks for positive and negative paths, including corrections and pre-existing apps.

**Verify:**
```bash
node_modules/.bin/tsx --test benchmarks/checks.ts
# Expected: no failed checks
```
**Out of scope:** real apps, user content and production changes.

## Task 2: Run and score bounded operator turns
**Depends on:** 1

**Files:**
- Create: benchmarks/runner.ts
- Modify: benchmarks/checks.ts
- Copy from (precedent): packages/host/src/agent.ts

**Steps:**
1. Build real fast operator context using simulated hydration. Inject a decision function for offline checks. For manual model runs invoke only ai-bridge text with fixed arguments.
2. Implement runCase with timed decisions, bounded iterations, explicit confirmation, fact and state checks. Check invalid output, denied operations and timeouts.

**Verify:**
```bash
node_modules/.bin/tsx --test benchmarks/checks.ts
# Expected: offline turn and safety checks pass
```
**Out of scope:** invoking live benchmarks during implementation.

## Task 3: Expose manual reports, document and verify
**Depends on:** 2

**Files:**
- Create: benchmarks/cli.ts, benchmarks/report.ts, benchmarks/tsconfig.json, benchmarks/README.md
- Modify: package.json, README.md, benchmarks/checks.ts
- Copy from (precedent): packages/host/src/debug-log.ts

**Steps:**
1. Add npm run bench with explicit case, group, quick and all selections, JSON output and timing summary. Read only specified trace files, keeping host timing separate.
2. Verify filtering, timing, negative cases, CLI and test discovery. Document commands and boundaries.
3. If concurrent changes alter the host interfaces, re-evaluate against the spec and record decisions before adapting.

**Verify:**
```bash
node_modules/.bin/tsx --test benchmarks/checks.ts
node_modules/.bin/tsc -p benchmarks/tsconfig.json --noEmit
npm run bench -- --list
# Expected: all checks pass, no compiler errors, catalog shown without model calls
```
**Out of scope:** running paid benchmarks, release builds, commits and changes to existing work.
