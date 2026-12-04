---
name: summarize-away
description: Glance at all open coding agents, recent audit events, and 24-hour working memory to give a concise mobile summary of what happened while the user was away.
---

# summarize-away

## Workflow
1. Run `scripts/steward-os.sh list-windows` to inspect active apps and coding sessions.
2. Read `$STEWARD_HOME/memory/working.md` and the tail of `$STEWARD_HOME/audit/audit.jsonl`.
3. Report concisely in mobile-friendly Markdown:
   - What each coding agent is doing (`working`, `waiting_for_input`, `error`, `idle`)
   - Any blocked confirmations or memory alerts
   - Recent completed actions
