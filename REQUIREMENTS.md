# Steward: Personal Home Operator Agent (Requirements)

Dec 4, 2026 · @aashu

## Overview
Steward is an always-on personal agent that lives on my home machine, has full control of it, and lets me run all my AI coding work from my phone. "Steward" is a placeholder name for this document.

**Problem.** I mostly direct AI agents (Claude, Codex, Antigravity, ChatGPT and others) instead of writing code. Most of that is chatting, which a phone can do. But each tool lives in its own app, only some vendors offer remote control, and none of them can open apps, check the machine or report across tools.

**Goal.** One agent on my own machine that acts as me on that machine. From one phone app I can ask what is running, read any agent's latest output, watch the screen live, have it type into any app, open or close apps, and leave it to keep work moving while I am away. When I return to the desk, I take over exactly where it left things.

**Product in one line:** a self-improving, full-permission agent that runs my computer for me and reports to my phone.

## Functional Requirements (A1–H1)
- **A1**: Runs all the time as a background service on the host and restarts itself after a crash or reboot.
- **A2**: Powered by the local Claude CLI. The model and provider can be swapped through config.
- **A3**: Has full user-level control: launch, quit and focus apps, activate controls without moving the system pointer, skip unsupported mouse gestures, type, use the shell and files.
- **A4**: Handles general requests outside this spec by working out a plan with its tools, and asks only when it cannot proceed.
- **A5**: Uses a project scripts folder of small tools, plus global skills such as mac-control.
- **A6**: Supports reminders and scheduled checks ("check the Codex run at 6 and tell me").
- **W1**: Keeps a live inventory of open apps, windows and agent sessions, each with a status: working, idle, waiting for input, error.
- **W2**: Reads an agent app's latest chat output as text, using the accessibility API, app DOM or terminal buffer before falling back to screenshot OCR.
- **W3**: Returns that output in its original structure (markdown, code, lists) for the phone to render.
- **W4**: Detects when an agent is stuck or waiting on a question and flags it on the glance view.
- **R1**: Types a message into a chosen app's chat input and sends it, then confirms delivery.
- **R2**: Opens an app or a folder in an app when it is not already running (for example Antigravity on a new folder).
- **R3**: Works with any app on screen, not only apps that offer remote control.
- **V1**: Takes a screenshot of a window or the full screen on request.
- **V2**: Streams a window or the full screen live to the phone, with low latency and pinch to zoom.
- **V3**: Shows screenshots (or before/after comparison) in chat only when requested or visually necessary (e.g., unexpected modal, unconfirmed delivery, blind GUI action), compressed for readable text with low mobile bandwidth.
- **M1**: Connects to my device in one tap and reconnects automatically.
- **M2**: Glance home screen: window list, one-line statuses, host health header.
- **M3**: Window detail screen: latest output, a chat box to Steward, and View, Screenshot and Close buttons.
- **M4**: A general chat with Steward for anything.
- **M5**: Push notifications for: agent waiting on me, agent finished, error, memory alert.
- **M6**: Audit log viewer listing every action Steward took.
- **C1**: Shows a persistent "Steward has control" indicator on the host, with pause and resume.
- **C2**: Pause and resume from the phone, including turning Steward on remotely.
- **C3**: Quitting the host app ends all remote access immediately.
- **S1**: Logs every request, the steps taken and the outcome.
- **S2**: A periodic review turns repeated tasks into skills and prunes stale memory (every 3 days over last 7 days, git-backed home folder).
- **G1**: Monitors memory all the time and keeps headroom (Watchdog + Agent, 4-tier ladder: Watch/Warn/Act/Protect).
- **H1**: Runs on both macOS and Linux (X11 session), with one implementation per OS behind the same scripts.

## Decisions
- **Strict Mobile-Only Web App**: The web app (`packages/pwa`) is strictly and exclusively designed for mobile phones (portrait phone viewports, touch-first thumb ergonomics, `44px+` tap targets, `16px+` inputs, bottom sheets, `100dvh` safe-area shell). Never design for desktop or tablet.
- **Phone app stack**: React PWA served by the host app over HTTPS (Cloudflare Tunnel / Tailscale) and installed to the home screen (Web Push, Passkeys for Face ID, live video).
- **Live view transport**: VNC (macOS built-in Screen Sharing, x11vnc on Linux), shown in the PWA through noVNC in view-only mode. Window view zooms to that window's bounds from the inventory.
- **Product name**: Steward.
- **Paused state**: Read-only (glance, latest output, screenshots, live view; no clicks, typing or app changes).
- **Review cadence**: Every 3 days, covering the last 7 days.
