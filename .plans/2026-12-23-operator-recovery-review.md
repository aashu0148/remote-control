# Operator recovery review, 23 December 2026

The merge base and HEAD are both 51e9d87. The integrated working tree has extensive pre-existing changes. This review covers the operator and benchmark paths plus regression checks across the workspace. It does not certify every unrelated change in the dirty tree.

## Blockers fixed

1. A failed helper reply could cause a second click by CLI fallback. The request path now fails closed on unknown mutation outcomes and still permits a read fallback (/Users/aashu/coding/my-attempts/remote-control/packages/host/src/helper-daemon.ts:308). Verified by six lost-receipt cases.
2. Speculative history reads could use an unrelated PID and click through chats. Window selection now requires a unique named agent, and an explicit archive can be read locally without a live app (/Users/aashu/coding/my-attempts/remote-control/packages/host/src/fast-operator-context.ts:160). Verified by four hydration cases.
3. Dispatch alone could produce a success message. Fresh PID and window checks guard Mac app launches and quits (/Users/aashu/coding/my-attempts/remote-control/packages/host/src/relay.ts:1518). False-success fixtures and real lifecycle runs passed.
4. Nested input needed the repository guard too. The dispatcher checks direct and batched typed repository commands and prevents bypass of workspace matching (/Users/aashu/coding/my-attempts/remote-control/scripts/steward-tool-guard.mjs:732). Tests check both refusals and genuine agent payloads.

## Structure and performance

The shared app verifier replaces two separate wait-and-accept branches. Standby allocation no longer sends a fabricated inference turn. The live model still dominates latency. See the measured trials in /Users/aashu/coding/my-attempts/remote-control/benchmarks/live-macos-results.md.

## Risks

The command filter is defense in depth. It cannot prove every arbitrary sequence of GUI events is harmless. Real repository writes, destructive actions and external sends were excluded. The automated suite had timing-sensitive failures during concurrent native compilation. Both a four-worker run and a normal rerun passed without relaxing assertions or deadlines. No database migration, production release or phone validation was performed.

## Docs and verdict

The benchmark guide identifies the changed default model tier, original-tier command, extra cohort and paid live path. On re-review the four scoped blockers above have regression coverage. Approve for local Dev testing. Production parity remains unmeasured.
