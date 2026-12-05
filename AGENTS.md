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
