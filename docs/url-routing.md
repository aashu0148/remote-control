# Steward Web App URL Routing & History Map

Every navigable page, tab, section, panel, sheet, menu, dialog, and lightbox in `packages/pwa` is synchronized with the browser URL via the History API (`pushState` / `replaceState` / `popstate`).

## Core History & Navigation Rules

1. **Real browser history entries**:
   - **Push (`pushState`)**: Top-level tab switches, navigating into detail views (task, window, live view), switching task workspace tabs (`thread` / `plan`), switching Tasks segments (`active` / `schedule` / `done`), opening Host drill-down sections, and opening any bottom sheet, confirmation dialog, composer menu, or image lightbox.
   - **Replace (`replaceState`)**: Minor in-view UI state that should not pollute Back history — e.g., background apps accordion (`bg`), activity log actor filter (`actor`), skills memory accordion (`memory`), chat task context pill (`context`), VS Code target panel (`panel`), live view desktop/window crop toggle (`mode`), live stream quality/transport (`quality`, `transport`), canonicalizing `/` or legacy query links, and auto-cleaning stale/missing overlay params.
   - **Sheet-to-sheet or sheet-to-destination transitions**: Picking an action inside an action sheet or menu that opens another sheet or navigates to another screen (e.g., Composer Menu -> Attach Media, Window Actions -> Close Window confirm, Window Switcher -> Window B, Quick Vitals -> Host Controls) **replaces** the current sheet history entry so pressing Back steps cleanly to the page underneath rather than reopening the dismissed menu/sheet.
2. **Back closes overlays first**:
   - Opening a sheet/dialog/menu pushes a new history entry onto the current page URL.
   - Opening the full-screen `ImageLightbox` pushes an entry on top of the current URL (including over an open sheet, such as Window Past Chats preview).
   - Pressing browser/phone Back pops the lightbox first, then the sheet/dialog, then steps back through visited views.
   - Dismissing an overlay via its Close button, backdrop tap, or `Escape` pops that pushed history entry (`history.back()`) when the overlay was pushed in-session, preventing closed sheets from reappearing on subsequent Back presses.
3. **Stay in the app on the first screen**:
   - On a cold load (no existing Steward history state), the router seeds a root guard entry (`kind: 'guard', depth: 0`) followed by the logical parent chain (for deep links) and the requested view.
   - When the user presses Back on the first in-app screen and hits the guard entry, the router immediately re-enters the first in-app screen (`history.forward()` / re-arm) so pressing Back never exits the PWA or closes the site.
   - Reloading preserves `window.history.state`, keeping the user's real in-session navigation stack intact.
4. **Auth preservation**:
   - While unauthenticated (`AuthGate`), the requested deep-link pathname and query parameters stay untouched in the URL (except toggling `?sheet=theme`). After unlocking, the app immediately loads and opens the exact deep-linked view.
   - Signing out resets the route to `/now`.

---

## 1. Primary Views & Detail Pages (Paths)

| View / Screen | Component | Canonical URL | Accepted Aliases / Legacy | History Op |
| --- | --- | --- | --- | --- |
| Now (Glance) | `GlanceView` | `/now` | `/` (canonicalized via replace) | Push |
| Tasks — Active | `TasksView` | `/tasks` | `/tasks?view=active` | Push |
| Tasks — Schedule & Reminders | `TasksView` | `/tasks?view=schedule` | — | Push |
| Tasks — Done | `TasksView` | `/tasks?view=done` | — | Push |
| Task Detail — Thread | `TaskDetailView` | `/tasks/:taskId` | `/tasks/:taskId/thread`, `/?task=:taskId` | Push |
| Task Detail — Plan | `TaskDetailView` | `/tasks/:taskId/plan` | — | Push |
| General Chat | `GeneralChat` | `/chat` | — | Push |
| Window Detail | `WindowDetail` | `/windows/:windowId` | `/?window=:windowId` | Push |
| Live View — Full Desktop | `LiveView` | `/live` | — | Push |
| Live View — Window Target | `LiveView` | `/live/:windowId` | — | Push |
| Host Overview | `SystemPanel` | `/host` | — | Push |
| Host — Memory & Processes | `SystemPanel` | `/host/processes` | — | Push |
| Host — Activity Log | `SystemPanel` | `/host/audit` | — | Push |
| Host — Skills & Memory | `SystemPanel` | `/host/skills` | — | Push |
| Host — Security & Alerts | `SystemPanel` | `/host/security` | — | Push |
| Host — Voice-to-Text | `SystemPanel` | `/host/voice` | — | Push |
| Host — Model & Host Settings | `SystemPanel` | `/host/config` | — | Push |
| Unknown path | Fallback | `/now` | Any unrecognized path | Replace |

---

## 2. In-View Sections, Filters & Minor State (Query Params)

| Scope | State | Query Param | Values (Default Omitted) | History Op |
| --- | --- | --- | --- | --- |
| `/now` | Background apps section expanded | `bg` | `1` (default collapsed) | Replace |
| `/tasks` | Tasks segmented tab | `view` | `schedule`, `done` (default `active`) | Push |
| `/chat` | Attached task context pill | `context` | `<taskId>` (default none) | Replace |
| `/windows/:windowId` | VS Code target AI panel | `panel` | `claude`, `codex` (default `auto`) | Replace |
| `/live/:windowId` | Desktop vs window crop override | `mode` | `desktop` (default `window` when `:windowId` present) | Replace |
| `/live`, `/live/:windowId` | Stream quality mode | `quality` | `saver`, `balanced`, `crisp` (default `auto`) | Replace |
| `/live`, `/live/:windowId` | Stream transport engine | `transport` | `vnc`, `snapshot` (default `adaptive`) | Replace |
| `/host/audit` | Activity actor filter | `actor` | `agent`, `phone` (default `all`) | Replace |
| `/host/skills` | Expanded memory / review panel | `memory` | `working`, `projects`, `review` (default collapsed) | Replace |

---

## 3. Modals, Sheets, Menus & Lightbox (Overlay Query Params)

Overlays compose on top of the active route path and view params. Opening an overlay **pushes** a history entry; pressing Back or dismissing closes it.

### Global Overlays

| Overlay | Component | Query Params | Valid On |
| --- | --- | --- | --- |
| Quick Host Vitals Sheet | `HostHeader` | `sheet=vitals` | Any screen showing `HostHeader` (`/now`, `/tasks`, `/chat`, `/host`) |
| Appearance / Theme Sheet | `ThemeSheet` | `sheet=theme` | `/host`, or `AuthGate` (pre-auth) |
| Full-Screen Image Lightbox | `ImageLightbox` | `lightbox=<imgUrl>` (+ optional `lightboxCaption=<text>`) | Any screen (stacks independently above `sheet`) |

### Screen-Specific Sheets & Dialogs

| Screen | Overlay | Component | Query Params |
| --- | --- | --- | --- |
| `/now` | Open App or Project | `GlanceView` (`BottomSheet`) | `sheet=open-app` |
| `/now` | Task Prompt Actions | `TaskPromptActionsSheet` | `sheet=prompt-actions&promptTask=<taskId>` |
| `/tasks` | New Objective | `TasksView` (`BottomSheet`) | `sheet=new-task` |
| `/tasks` | New Reminder | `TasksView` (`BottomSheet`) | `sheet=new-reminder` |
| `/tasks` | Reminder Actions | `TasksView` (`BottomSheet`) | `sheet=schedule-actions&scheduleId=<scheduleId>` |
| `/tasks` | Delete Reminder Confirm | `TasksView` (`ConfirmSheet`) | `sheet=delete-schedule&scheduleId=<scheduleId>` |
| `/tasks` | Task Prompt Actions | `TaskPromptActionsSheet` | `sheet=prompt-actions&promptTask=<taskId>` |
| `/tasks/:taskId`, `/tasks/:taskId/plan` | Edit Task | `TaskDetailView` (`BottomSheet`) | `sheet=edit-task` |
| `/tasks/:taskId`, `/tasks/:taskId/plan` | Delete Task Confirm | `TaskDetailView` (`ConfirmSheet`) | `sheet=delete-task` |
| `/tasks/:taskId`, `/tasks/:taskId/plan` | Task Prompt Actions | `TaskPromptActionsSheet` | `sheet=prompt-actions` |
| `/tasks/:taskId` | Attach Media | `AttachMediaSheet` | `sheet=attach` |
| `/tasks/:taskId` | Trace Activity Detail | `TraceDetailSheet` | `sheet=trace&traceId=<traceId>` (+ optional `traceMsg=<msgId>`) |
| `/chat` | Composer Add Menu | `GeneralChat` (menu) | `sheet=composer-menu` |
| `/chat` | Attach Media | `AttachMediaSheet` | `sheet=attach` |
| `/chat` | Reference a Task | `GeneralChat` (`BottomSheet`) | `sheet=task-picker` |
| `/chat` | Trace Activity Detail | `TraceDetailSheet` | `sheet=trace&traceId=<traceId>` (+ optional `traceMsg=<msgId>`) |
| `/windows/:windowId` | Window Actions | `WindowDetail` (`BottomSheet`) | `sheet=window-actions` |
| `/windows/:windowId` | Switch Window | `WindowDetail` (`BottomSheet`) | `sheet=window-switcher` |
| `/windows/:windowId` | Past Chats | `WindowDetail` (`BottomSheet`) | `sheet=window-history` |
| `/windows/:windowId` | Close Window Confirm | `WindowDetail` (`ConfirmSheet`) | `sheet=close-window` |
| `/windows/:windowId` | Attach Media | `AttachMediaSheet` | `sheet=attach` |
| `/live`, `/live/:windowId` | Choose Live View Target | `LiveView` (`BottomSheet`) | `sheet=live-target` |
| `/live`, `/live/:windowId` | Stream Quality & Latency | `LiveView` (`BottomSheet`) | `sheet=live-quality` |
| `/live`, `/live/:windowId` | Screen Sharing Password | `LiveView` (`BottomSheet`) | `sheet=vnc-password` |
| `/host` | Appearance / Theme | `ThemeSheet` | `sheet=theme` |
| `/host` | Quit Steward Host Confirm | `SystemPanel` (`ConfirmSheet`) | `sheet=quit-host` |
| `/host/skills` | Roll Back Last Review Confirm | `SystemPanel` (`ConfirmSheet`) | `sheet=rollback-review` |
| `/host/security` | Remove Passkey Confirm | `SystemPanel` (`ConfirmSheet`) | `sheet=delete-passkey&passkeyId=<passkeyId>` |
| `/host/voice` | Delete Speech Model Confirm | `SystemPanel` (`ConfirmSheet`) | `sheet=delete-stt-model&modelId=<modelId>` |

---

## 4. Cold-Load Ancestor Chains & Async Fallbacks

When a user opens a deep link directly (new tab, shared link, push notification), the router seeds the logical parent chain above the root guard so Back steps naturally up the hierarchy and stops inside the app:

- `/now` -> `[guard(/now), /now]`
- `/tasks?view=schedule` -> `[guard(/tasks), /tasks, /tasks?view=schedule]`
- `/tasks/:taskId` -> `[guard(/tasks), /tasks, /tasks/:taskId]`
- `/tasks/:taskId/plan` -> `[guard(/tasks), /tasks, /tasks/:taskId/plan]`
- `/windows/:windowId` -> `[guard(/now), /now, /windows/:windowId]`
- `/live` or `/live/:windowId` -> `[guard(/now), /now, /live(...)]`
- `/host/:section` -> `[guard(/host), /host, /host/:section]`
- Any URL with `?sheet=...` -> base URL ancestor chain + base URL (without sheet) + URL with sheet
- Any URL with `?lightbox=...` -> chain without lightbox + URL with lightbox

### Async Loading & Missing Item Fallbacks

| Deep Link Resource | While Loading | When Missing / Deleted |
| --- | --- | --- |
| `/tasks/:taskId` (or `/plan`) | Full-screen mobile loading state ("Loading task…") with Back arrow | Clean "Task not found" fallback screen with Back arrow and "Go to Tasks" button |
| `/windows/:windowId` | Full-screen mobile loading state ("Loading window…") with Back arrow | Clean "Window not open" fallback screen with "Refresh Windows" and "Back to Now" buttons |
| `/live/:windowId` | Shows Live View loading state while snapshot arrives | Falls back via `replace` to `/live` (Full Desktop) + toast notice |
| `/chat?context=:taskId` | Waits for snapshot before validating | Strips `context` via `replace` if task no longer exists |
| `?sheet=prompt-actions&promptTask=:id` | Waits for snapshot | Closes sheet via `replace` if task no longer exists |
| `?sheet=schedule-actions` / `delete-schedule` | Waits for snapshot | Closes sheet via `replace` if schedule no longer exists |
| `?sheet=trace&traceId=:id` | Waits for channel chat history | Closes sheet via `replace` if trace item no longer exists |
| `?sheet=delete-passkey&passkeyId=:id` | Waits for passkey list | Closes sheet via `replace` if passkey no longer exists |
| `?sheet=delete-stt-model&modelId=:id` | Waits for STT status | Closes sheet via `replace` if model no longer exists or cannot be deleted |
| `?lightbox=local` (ephemeral blob preview) | N/A | Strips `lightbox` via `replace` if no in-memory preview URL exists |
