---
description: Strict architectural and UX rules for the Steward repository, including the mandatory mobile-only rule for the web app (PWA).
---

# Steward Workspace Rules

## 1. Strict Rule: Web App (`packages/pwa`) Is Mobile-Only

The Steward web app (`packages/pwa`) is built **strictly and exclusively for mobile phones** — NOT for desktop, laptop, or tablet devices. If the user is at their computer, they use their laptop directly; the web app exists solely to operate the machine from a phone.

Every design decision, component, stylesheet, interaction, and layout in `packages/pwa` MUST obey these non-negotiable constraints:

1. **Phone-Only Layout & Viewport**:
   - Design strictly for portrait mobile viewports (`375px`–`430px` wide) in standalone PWA mode (iOS Safari / Android Chrome).
   - Never build desktop layouts, multi-column desktop grids, desktop sidebars, desktop popovers, or `md:`/`lg:`/`xl:` desktop breakpoints.
   - Use `100dvh` flex app shells with `env(safe-area-inset-top)` and `env(safe-area-inset-bottom)` — never hardcode `calc(100vh - Npx)` heights that break with mobile address bars or software keyboards.
   - Zero unintended horizontal page overflow (`overflow-x: hidden`).

2. **Touch-First Ergonomics (Thumb Zone)**:
   - Minimum `44×44px` interactive hit targets for all buttons, tabs, chips, icons, and list controls.
   - Never rely on hover states (`:hover`) to reveal information or controls; use explicit visible affordances and tactile press feedback (`active:scale-*` / pressed backgrounds).
   - Keep primary navigation, composers, and frequent actions within comfortable bottom thumb reach.
   - Separate destructive actions (e.g., Close App, Quit Host, Rollback) safely from routine actions and always guard them behind a mobile bottom-sheet confirmation — never use browser `window.confirm()` or `window.prompt()`.

3. **Mobile Typography & Inputs**:
   - All `<input>`, `<textarea>`, and `<select>` elements MUST use at least `16px` (`text-base` / `text-[16px]`) font size to prevent iOS Safari auto-zoom on focus.
   - Maintain crisp, legible mobile typography (body `14px–15px`, titles `15px–18px`, secondary metadata `12px–13px`; avoid cramped `10px` micro-copy).
   - Use appropriate mobile keyboard hints (`inputMode`, `autoComplete`, `enterKeyHint`) and auto-growing multi-line textareas for chat/relay composers.

4. **Native Mobile Patterns**:
   - Use slide-up **bottom sheets** (with backdrop dismiss and drag handle) instead of centered desktop modals or ugly native `<select>` pickers when selecting windows/options.
   - Make all screenshots tappable into a full-screen zoomable lightbox so small desktop text is readable on a phone screen.
   - Surface clear loading skeletons, offline/paused recovery actions, and visible toast feedback near the top of the viewport.

## 2. Strict Rule: Render Stability & UI State Preservation (`packages/pwa`)

The Steward PWA receives continuous background updates (WebSocket `health`, `latency`, `windows`, `tasks`, `keep_awake`, `chat_progress`, and 10s `control` syncs). Background updates MUST NEVER reset interactive user state (pinch-zoom/pan, open form edits, scroll position, active timers, or recording/voice state) or trigger unnecessary subtree re-renders.

Every change to `packages/pwa` MUST obey these non-negotiable constraints:

1. **Never Put Unstable Callbacks or Full Server Objects in State-Resetting `useEffect` Dependencies**:
   - Never include callback props (`onClose`, `onSyncChat`, `onRefreshAudit`, `onError`, `onTranscript`, etc.) in `useEffect` dependency arrays that reset UI state, restart timers/intervals, re-fetch data, or re-bind global listeners. Store callbacks in a ref (`const onCloseRef = useRef(onClose); onCloseRef.current = onClose;`) and keep effect deps strictly minimal.
   - Never depend on full server objects (`task`, `windowEntry`, `targetWindow`, `screenBounds`, `control`) in effects that reset zoom/pan or seed form inputs. Key those effects ONLY on primitive identifiers or open-state transitions (e.g., `[src]`, `[transport, mode, activeWindowId]`, `[showEditSheet, task.id]`), reading latest object fields through a ref.

2. **Reconcile All Polling & WebSocket Payloads Structurally**:
   - Never call `setState(incomingPayload)` blindly on periodic polls or WebSocket broadcasts (`control`, `windows`, `tasks`, `confirmations`, `schedules`, `overlays`, `keepAwake`, `tunnelLatency`, `stt`, `liveConfig`, `chat_queue`, `windowOutput`, `streamStats`).
   - Always pass incoming payloads through structural reconcilers (`packages/pwa/src/stateSync.ts`, `taskSync.ts`, `controlSync.ts`) that return the exact `prev` reference (`===`) when nothing meaningfully changed, and preserve `===` identity on unchanged items inside arrays.

3. **Keep Props to Views, Overlays, and `React.memo` Components Referentially Stable**:
   - Wrap top-level views, overlays (`ImageLightbox`), and list row components in `React.memo`.
   - Never pass inline arrow functions (`() => ...`), inline fallback arrays (`?? []`), or inline object literals (`{{ ... }}`) as props from `App.tsx` or list parents to memoized children or overlays. Use `useCallback`, `useMemo`, and module-level empty constants (`EMPTY_MESSAGES`, `EMPTY_QUEUE`, `REMARK_PLUGINS`, `MARKDOWN_COMPONENTS`).

4. **Protect Active User Edits & Gestures**:
   - Form sheets/drilldowns (e.g., Edit Task, Host Settings) MUST seed their local inputs once on open (or entity ID switch) and never overwrite in-progress user edits when background WS updates arrive.
   - Interactive media/canvas views (`ImageLightbox`, `LiveView`) MUST preserve user pinch-zoom and pan across all background host updates, resetting only when the target image URL or stream target ID explicitly changes.
