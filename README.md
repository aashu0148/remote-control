# Steward — Personal Home Operator Agent

Steward is a self-improving, single-user personal operator agent that runs on your always-on macOS or Linux (X11) machine and serves a mobile-first React PWA over your private Tailscale network.

## Architecture
- **`packages/shared`**: Domain schemas, prompt-injection delimiters, destructive-action & risky-skill classifiers, Markdown output normalizer, and stuck/waiting/error analyzer.
- **`packages/host`**: Node.js/TypeScript host daemon wrapping the local `claude` CLI, window inventory & 4-tier output reader, relay engine with before/after screenshots, 3-state control machine (`active` / `paused` / `quit`) with local HID yield detection, authenticated WebSocket-to-VNC proxy, WebAuthn Passkeys (Face ID) + passcode auth, Web Push notifications, scheduler/reminders, append-only audit log, and 3-day self-evolution engine.
- **`packages/watchdog`**: Independent non-AI Memory Guardian process implementing the 4-tier escalation ladder (**Watch** → **Warn** → **Act** → **Protect**) with Steward/Tailscale/system immunity and automatic restart of stopped dev servers after memory recovery.
- **`packages/pwa`**: Mobile-first React PWA (Glance view, native Markdown Window Detail, noVNC view-only Live View with window crop & pinch-to-zoom, General Chat, Audit Log Viewer, Self-Evolution Skill Review, Memory Dashboard, Reminders, Kill Switch).
- **`native/macos` & `native/linux`**: Compiled Swift `steward-helper` (CGWindowList, AXUIElement, Apple Vision OCR, CGEvent input/idle) & floating AppKit `"Steward has control"` banner on macOS; AT-SPI2 reader & GTK3 control banner on Linux X11.
- **`scripts/`**: Unified cross-platform OS dispatcher (`scripts/steward-os.sh`) with complete macOS and Linux X11 implementations.
- **`deploy/`**: `launchd` plists (macOS), `systemd` units (Linux), and host setup/hardening scripts.

## Quick Start (macOS Native App)
```bash
npm install
npm run build:app          # builds everything + compiles & signs dist/Steward.app
open dist/Steward.app      # launches Steward.app (host + watchdog + menu bar + floating banner)
```
To install into `/Applications`:
```bash
cp -R dist/Steward.app /Applications/Steward.app
```
Add **Steward.app** to **System Settings → General → Login Items** so it starts automatically on reboot. Click the **Steward** menu bar icon to copy your 6-digit pairing code, grant Accessibility/Screen Recording permissions, pause/resume, check for updates, or quit Steward (cutting all remote access immediately).

### Fast Local Development (`./run.sh`)
Build and launch an isolated `/Applications/Steward Dev.app` (`com.steward.app.dev`, port `8444`, data in `~/.steward-dev`) that never touches your installed release `/Applications/Steward.app`:
```bash
./run.sh          # full build + sign + launch Steward Dev
./run.sh --fast   # Swift-only UI rebuild (~3s) + relaunch
./run.sh stop     # stop Steward Dev
./run.sh clean    # remove Steward Dev & dev artifacts (spares release)
```

### One-Command macOS Release & Sparkle Auto-Updates
Build, test, embed Sparkle 2, Developer-ID sign, Apple-notarize & staple (using Keychain profile `diurnal`), package a compact ULMO APFS `.dmg` + Sparkle `.zip`, and generate an EdDSA-signed `appcast.xml` with zero Keychain prompts:
```bash
npm run release                                                # signed + notarized DMG, ZIP, appcast.xml
bash scripts/release-macos.sh --bump --publish --install       # bump version, release, publish GitHub Release & install DMG
bash scripts/release-macos.sh --no-notarize --skip-tests       # fast local signed build without notarization
```

### Running via CLI / Linux X11
```bash
npm run build          # builds shared, watchdog, host, and React PWA
npm test               # runs full unit + integration verification suite
npm run start:watchdog # independent memory guardian
npm run start:host     # host daemon
```

### Manual operator benchmarks

Run `npm run bench -- --list` to browse scenarios or `npm run bench -- quick` for one per category.
The [benchmark guide](benchmarks/README.md) covers model costs, simulated windows, scoring and local host timing reports.

### Exposing Safely to Your Phone Over Tailscale HTTPS
```bash
tailscale serve --bg http://127.0.0.1:8443
```
Open your Tailscale HTTPS URL on your phone, tap **Add to Home Screen** to install the PWA, pair with the 6-digit code, enroll Face ID / Passkey, and enable Push Notifications.

### Production Host Installation
- **macOS**: `bash deploy/macos/setup-host.sh`
- **Linux (X11)**: `bash deploy/linux/setup-host.sh`

## Steward Home Folder (`~/.steward`)
Completely isolated from application code and backed by its own local git repository so every 3-day self-evolution review can be rolled back cleanly:
- `config.json` — Claude CLI binary/model/provider, guardian thresholds, startup state (`paused` or `active`)
- `memory/working.md` — 24-hour working context (auto-pruned)
- `memory/projects.md` — known projects, folders, and tools
- `journal/YYYY-MM-DD.jsonl` — daily request/step/outcome logs (older than 7d rolled into `weekly-YYYY-Www.md`)
- `skills/` — Steward's self-authored skills (risky skills held as `pending_review`)
- `reviews/` — review reports
- `audit/audit.jsonl` — append-only audit log
