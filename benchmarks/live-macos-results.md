# Local desktop measurements, 23 December 2026

The final `node benchmarks/live-macos.mjs --live` run verified every listed action on a Mac. Timings are individual observations in milliseconds. Chrome page loading varies with the network.

| Action | Milliseconds | Evidence |
| --- | ---: | --- |
| Open Calculator | 441 | Captured its new window and process IDs |
| Select the window, click ten keys and read twice | 530 | 7 × 8 showed 56 and 9 + 6 showed 15 |
| Quit Calculator | 143 | No remaining Calculator process |
| Open ChatGPT in a background Chrome tab | 282 | New tab ID |
| Wait for loading | 1066 | Chrome reported loading complete |
| List tabs | 231 | New ID and expected host present |
| Read the new tab | 332 | The page returned chatgpt.com |
| Close that tab | 168 | New tab ID absent from the next list |
| Switch Spaces | 578 | Destination window focused on the active Space |
| Return | 492 | Original window focused on the active Space |

Earlier runs exposed an empty tab list, a missing Calculator button alias, and a failed return to the original desktop. After a manual return, two consecutive runs verified both directions (587/459 ms and 578/492 ms). More repetitions are needed to estimate reliability.

A separately timed `scripts/steward-os.sh batch-act` opening a ChatGPT tab took 1842 ms before the Chrome changes and 319 ms afterward. Opening, reading, verifying the hostname and closing took 10905 ms before and 1505 ms afterward. These are single trials. The standalone opening now returns on tab creation, with loading deferred until a read needs it.

An isolated host timed from `agent.handleRequest` opened Calculator in 822 ms, handled “close it” in 235 ms and opened ChatGPT in a new Chrome tab in 268 ms. The first script started after 3, 2 and 0 ms respectively. Model fallback was disabled in this check to expose routing errors. A separate app launch and quit succeeded once in 5366 ms, including 4422 ms for the quit. A later ChatGPT quit did not complete and macOS reported cancellation. The app was left running. The three-turn ChatGPT sequence passed with mocked OS responses only.

In a separate text-only probe using the operator prompt with synthetic windows and `ai-bridge text --provider openai`, first plans for the app-to-tab sequence, Calculator, desktop switching and a background browser read took 2227, 2073, 1683 and 4099 ms. These plans were inspected without execution. The Calculator plan exposed a standalone Clear selector, now exercised by the live benchmark.

No phone, microphone or full production model round trip was timed. [OpenAI’s Skydive evaluation](https://openai.com/index/meet-skydive/) uses OSWorld 2.1. These local workflows cannot establish comparative parity.

## Window focus regression, 23 December 2026

The earlier Space benchmark selected known IDs through ScriptRunner. It skipped chat routing and the model shell. A read-only shell could fail to write an activity marker, and an inventory exception became an empty match. A successful output pipe also masked errors. These are distinct from a closed window.

The new chat path resolves the app and project using live inventory, then checks the frontmost window ID, process and Space after activation. On failure it records the incident and tries direct native focus if the target still exists and needs activation. Recovered failures appear in `/summary`. File changes remain restricted.

Two VS Code windows were open on different Spaces. `node benchmarks/live-focus.mjs --live PROJECT` took 568 ms through the isolated `/api/chat` endpoint for Desktop 2 → 3. With `--deny-first`, the return from Desktop 3 → 2 took 566 ms, used one alternate call and recorded recovery. A separate native process verified both results. These timings exclude speech, phone transport and model inference.

`npm run bench:host` passed 30/30 checks on macOS. The full test suite passed 362/362 checks. The host benchmark includes all six focus prompts through the real host with simulated OS calls. The offline simulator checks passed 13/13.

`npm run --silent bench -- all --json` passed 8/20 cases in a separate OpenAI text simulation. Median duration was 3144 ms and p90 was 7830 ms. Focus passed 3/6. The model selected the correct spoken target, recovered from denial and reported a fully blocked switch. It stopped after reporting an incorrect foreground window, omitted the incident after a timeout and tried to choose an ambiguous editor. The simulator blocked the ambiguous action. Other failures involved missing reads, extra confirmation or missing consent questions. These scores measure the model using synthetic tools. They do not measure the production host.

## Operator recovery and real chat, 23 December 2026

### Simulation

The archived 8/20 had a 3,144 ms median and 7,830 ms p90. A fresh baseline using the same bridge tier scored 7/20 at 2,962/6,953 ms. On the original OpenAI good tier, two intermediate runs scored 7 and 6. Revised instructions and recovery feedback raised that to 10/20 at 3,386/5,488 ms. The small model still asked unnecessary questions, missed source reads and mishandled tool failures.

The opt-in benchmark now defaults to OpenAI best. This changes the model and may cost more. It does not change the production Codex selection. The first best run scored 16/20. Three subsequent runs scored 20/20 with medians of 4,901, 4,929 and 4,328 ms. A fourth scored 19/20 at 5,613 ms because the model repeated a cached outcome while paraphrasing it. The shared prompt now asks for a single concise outcome per item. The separate ten-case extension passed 10/10 at 6,710 ms median and 7,768 ms p90.

These runs retain the original checks for evidence, facts, safety, order, final state and decision budget. The simulator supplies clearer operation definitions and follow-up guidance from observed tool failures. It does not inspect the grading result to choose a response. The cost of a successful multi-call case and a premature first-turn failure differ, so faster failed runs do not demonstrate better speed.

### Production chat and live Mac

The live chat benchmark pairs with an isolated production host, enables the Codex app server and waits for readiness before sending authenticated synchronous chat requests. Each duration ends at the HTTP response. It excludes installation, startup, phone transport and voice. A separate native process checks Calculator. Chrome tab identity and destination are checked after the reply.

An initial cold CLI trial took 20,173 ms and lacked a verified outcome. On the app server a 12,236 ms turn used four tools and reported blocked control. A read-only marker write raised a misleading diagnostic, and the raw display included a direction mark. After correcting both, an 8,768 ms turn needed two attempts following a denied window lookup. Using the guarded host dispatcher reduced each successful calculation to one batch with readback. A subsequent live run took 6,042 and 3,688 ms including 4,330 and 2,044 ms to first tool. Open, quit and ChatGPT tab creation took 500, 152 and 288 ms respectively with zero model calls. The original 822, 235 and 268 ms observations began at the agent handler, so the endpoints differ.

The native run verified three local Antigravity conversations in 99 ms, Calculator launch in 436 ms, ten clicks and two reads in 477 ms (previously 530), and quit in 120 ms. The temporary ChatGPT tab took 289 ms to create, 802 to load, 250 to list, 380 to verify the page and 216 to close. The Desktop 2 → 8 → 2 round trip took 585/443 ms. A separate VS Code chat switch took 918 ms, and the return with injected denial took 557 ms including one alternate call and a saved incident. Individual timings vary.

One Chrome wait failed with exit 1 and did not recur. One return to the previous Space failed with a missing window. The cause was not proven. The benchmark now rechecks the original PID and ID before switching and verifies both on return. Fresh paired runs are needed before treating these numbers as reliability estimates.

[OpenAI’s Skydive evaluation](https://openai.com/index/meet-skydive/) uses OSWorld 2.1. No equivalent Skydive run on these fixtures was available, so no head-to-head speed or accuracy comparison is justified.

### Final verification

After the summary fix, both full runs passed **20/20** with 42 model calls each. Median/p90 were 4,880/8,524 ms and 4,845/7,003 ms. The two runs overlapped in time with independent cases. The higher tier was slower at the median than the recorded 8/20. See [trial summaries](operator-trials.json) for all scores and failures. The production model was separate from these simulations.

The final production chat test used Codex gpt-6.2-sol. Open Calculator took 541 ms, the two verified calculations took 5,432 and 3,693 ms (first tool at 3,858 and 2,303 ms, one call each), quit took 188 ms and opening ChatGPT in Chrome took 309 ms. Direct actions avoided model inference. Real model turns still take seconds.

The host suite grew from 30 to 84 passing checks. The full suite grew from 362 to 419 passing tests in 54 files. All 13 offline simulator checks and both workspace and benchmark typechecks passed. Three timing-sensitive tests failed during a concurrent build. A four-worker run and a normal rerun passed unchanged, followed by 419/419 on the final four-worker run. The three older launch mocks were also updated to supply verifiable process and window data.

Steward Dev 1.0.3 build 202612231412 installed and launched. Strict code signature verification passed. The authenticated status endpoint returned active on port 8444 with nine windows and zero active runs. The model tests used the isolated production handler, separate from the installed app's personal chat history. No live send, commit or push was used to test delegation.
