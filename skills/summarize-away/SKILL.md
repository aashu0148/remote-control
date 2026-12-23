---
name: summarize-away
description: Glance at all open coding agents, recent audit events, and 24-hour working memory to give a concise mobile summary of what happened while the user was away.
---

# summarize-away

## Workflow
1. Check the **Changes Since Your Last Message**, **Recent Host & Agent Actions**, **Host Environment**, and **Open Windows** context already injected in your prompt first.
2. Run `scripts/steward-os.sh list-windows` or `window-context` / `git status` only when you need fresher live details.
3. Report concisely in mobile-friendly Markdown:
   - What changed since the user's last message or return
   - What each coding agent is doing (`working`, `waiting_for_input`, `error`, `idle`, `unknown`), including active child test/build processes
   - Any blocked confirmations, stale/dead-window tasks, or host health/memory alerts
   - Recent completed actions and verified send outcomes
