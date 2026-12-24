# Spec: WebRTC UDP Live View — Google Meet-Grade HD Screen Streaming Without a Phone VPN App

**Status**: Ready for Review\
**Date**: 2026-12-24\
**Research**: [/Users/aashu/coding/my-attempts/remote-control/.research/2026-12-24-webrtc-live-view.md](file:///Users/aashu/coding/my-attempts/remote-control/.research/2026-12-24-webrtc-live-view.md)

## TL;DR

- Upgrades Live View's default video pipe from a cloud-proxied TCP WebSocket to direct peer-to-peer **WebRTC over UDP**, matching how Google Meet delivers crisp HD with low latency right inside mobile Safari and Chrome.
- Keeps the existing 1-click **Cloudflare Tunnel** link and QR code untouched for opening the PWA, Passkey login, chat, and WebRTC signaling — zero VPN or extra app needed on the phone.
- Uses a 100% pure-TypeScript Node WebRTC engine (`werift`) so `Steward.app` continues bundling cleanly with `esbuild` with zero native C++ Node addon signing issues.
- Removes the self-sabotaging quality caps in Auto mode: starts crisp at `1440px` and auto-ramps to `1920px` Full HD without needing pinch-zoom, stepping down only on real packet loss instead of normal tunnel ping.
- Automatically falls back within 4 seconds to the upgraded HD WebSocket stream if a strict mobile carrier firewall blocks direct UDP (with optional custom TURN credentials supported in config), and removes the 6-second drop to 0.5–2 fps JPEG disk screenshots.

---

## Problem Statement

1. **TCP Head-of-Line Blocking & Cloud Hairpinning**:
   - Live View currently transmits all video frames over a single TCP WebSocket (`wss://<host>/ws/stream` in [/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/streamClient.ts:191-194](file:///Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/streamClient.ts#L191-L194)) routed through Cloudflare Tunnel ([/Users/aashu/coding/my-attempts/remote-control/native/macos/StewardApp.swift:1228-1231](file:///Users/aashu/coding/my-attempts/remote-control/native/macos/StewardApp.swift#L1228-L1231)).
   - Even when the phone and Mac are on the same Wi-Fi, every frame detours through Cloudflare's edge proxy over TCP. One delayed or lost packet stalls delivery of all newer frames behind it until TCP retransmits, inflating `ws.bufferedAmount` and forcing multi-frame freezes while waiting for an IDR recovery keyframe ([/Users/aashu/coding/my-attempts/remote-control/packages/host/src/screen-stream.ts:1114-1129](file:///Users/aashu/coding/my-attempts/remote-control/packages/host/src/screen-stream.ts#L1114-L1129)).
2. **Self-Sabotaging ABR Thresholds Locking Blurry 640px–854px Video**:
   - `AdaptiveBitrateController` ([/Users/aashu/coding/my-attempts/remote-control/packages/host/src/screen-stream.ts:304-306](file:///Users/aashu/coding/my-attempts/remote-control/packages/host/src/screen-stream.ts#L304-L306)) boots in Tier 1 (`854px`, `12 fps`, `500 kbps`).
   - `evaluate()` ([/Users/aashu/coding/my-attempts/remote-control/packages/host/src/screen-stream.ts:435-469](file:///Users/aashu/coding/my-attempts/remote-control/packages/host/src/screen-stream.ts#L435-L469)) treats `latestRttMs > 220` or `inFlightFrames >= 6` as `mildCongestion` (freezing upgrades) and `latestRttMs > 380` or `inFlightFrames >= 10` as `severeCongestion` (downgrading to `640px`, `8 fps`, `240 kbps`). Because the client batches `feedback` ACKs every 4 frames or 150 ms ([/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/streamClient.ts:223-227](file:///Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/streamClient.ts#L223-L227)), normal Cloudflare Tunnel round-trip delay keeps 6–10 frames in flight even with zero real congestion.
   - Line `479` (`this.latestRttMs > 90 && this.zoom < 1.35`) blocks `1920px` Full HD whenever ping exceeds `90 ms`, and `getEffectiveTarget()` (`line 384`) applies a `0.85` viewport multiplier that caps unzoomed phones below Full HD.
3. **Aggressive 6-Second Permanent Downgrade to Disk JPEG Polling**:
   - [/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/LiveView.tsx:184-189](file:///Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/LiveView.tsx#L184-L189) permanently switches `transport` to `'snapshot'` if frame 1 takes >6s over the tunnel, degrading Live View to `GET /api/live-frame` (`screencapture` + `sips` disk JPEG polling at ~0.5–2 fps; [/Users/aashu/coding/my-attempts/remote-control/packages/host/src/server.ts:2307-2346](file:///Users/aashu/coding/my-attempts/remote-control/packages/host/src/server.ts#L2307-L2346)).

---

## Goals & Non-Goals

### Goals
1. **Direct Peer-to-Peer WebRTC UDP Video (`RTCPeerConnection` + SRTP/RTCP)**:
   - Stream hardware-encoded H.264 access units from `StewardStream.swift` (macOS `ScreenCaptureKit` + `VideoToolbox`) and `ffmpeg libx264` (Linux X11) over a native WebRTC RTP video track to `<video playsInline muted autoPlay>` in the mobile PWA.
   - Use ICE host candidates (instant `<5 ms` LAN UDP on same Wi-Fi even when opened via a `*.trycloudflare.com` link) + free public STUN servers (`stun:stun.cloudflare.com:3478`, `stun:stun.l.google.com:19302`) for zero-config WAN UDP hole-punching.
   - Handle single-packet UDP loss via WebRTC's native C++ jitter buffer + RTCP `NACK`, and handle unrecoverable loss via RTCP `PLI` (`Picture Loss Indication`) wired directly to `backend.requestKeyframe()`.
2. **Seamless Fallback for Strict Symmetric Cellular NATs + Optional TURN**:
   - If direct UDP ICE negotiation does not reach `connected` within `4000 ms` (configurable via `webrtc.iceFallbackTimeoutMs`), automatically switch the active stream session to the upgraded HD WebSocket WebCodecs transport over the already-open `/ws/stream` socket with zero page reload.
   - Support optional custom `turnUrls`, `turnUsername`, and `turnCredential` in `StewardConfigSchema.webrtc` so users who want UDP relay across strict double-Symmetric cellular NATs can configure any standard TURN service (e.g. Cloudflare Calls TURN or `coturn`).
3. **Crisp-First ABR (`1440px → 1920px` Full HD) Without Artificial Ping Penalties**:
   - Start `Auto` quality at Tier 2 (`Balanced`: `1440px`, `20 fps`, `2.2 Mbps`) and ramp automatically to Tier 3 (`Crisp HD`: `1920px`, `24 fps`, `4.5 Mbps`) after 3 clean intervals — without requiring pinch-zoom or `<90 ms` ping.
   - Step down only on real sustained packet loss / PLI bursts (on WebRTC) or real queueing-delay bloat + dropped frames (on WebSocket, using BDP-scaled in-flight limits rather than fixed `6`/`10` frame cutoffs).
   - Eliminate the 6-second permanent downgrade to `/api/live-frame` disk JPEG polling.
4. **100% Phone-Only Mobile UX Parity (`AGENTS.md`)**:
   - Keep `LiveOverlayLayer` ("Show vs. Do" annotations), pinch-to-zoom, pan, window/desktop crop switching, and quality presets (`Auto`, `Data Saver`, `Balanced`, `Crisp Text HD`) working identically across WebRTC `<video>` and WebSocket `<canvas>`.
   - Surface active delivery mode (`UDP` vs `WS`) and network path (`LAN` / `P2P` / `TURN` / `Tunnel`) in the existing `44×44px` Live View quality pill and Stream Quality `BottomSheet`.

### Non-Goals
- **Replacing Cloudflare Tunnel for HTTP/Chat/Auth**: Cloudflare Tunnel remains the 1-click zero-phone-app HTTPS entrypoint for loading the PWA, Passkey WebAuthn, REST APIs, `/ws/events`, and WebRTC SDP/ICE signaling.
- **Audio Streaming from Mac Desktop**: Live View remains silent desktop/window video (`capturesAudio = false`, `<video muted>`), avoiding mobile autoplay blocks and audio echo during voice commands.
- **Desktop or Tablet Layouts in `packages/pwa`**: Per `AGENTS.md`, all UI remains strictly mobile-phone-only (`375px–430px` portrait, `44×44px` touch targets, `16px` inputs, `BottomSheet` controls).
- **Mandatory Third-Party Cloud Accounts**: Out-of-the-box WebRTC requires zero new accounts, API keys, or billing setup.

---

## Detailed Design

### 1. Configuration & Shared Types (`packages/shared` & `packages/pwa`)

Add an optional, backward-compatible `webrtc` object to `StewardConfigSchema` in [/Users/aashu/coding/my-attempts/remote-control/packages/shared/src/types.ts](file:///Users/aashu/coding/my-attempts/remote-control/packages/shared/src/types.ts):

```ts
webrtc: z.object({
  enabled: z.boolean().default(true),
  stunUrls: z.array(z.string()).default([
    'stun:stun.cloudflare.com:3478',
    'stun:stun.l.google.com:19302',
  ]),
  turnUrls: z.array(z.string()).default([]),
  turnUsername: z.string().optional(),
  turnCredential: z.string().optional(),
  iceFallbackTimeoutMs: z.number().int().min(1500).max(15000).default(4000),
}).default({})
```

Extend `LiveTransportOption` in [/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/router.ts](file:///Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/router.ts) to `'adaptive' | 'ws' | 'vnc' | 'snapshot'`:
- `'adaptive'` (the default, omitted from URL query string so all existing `/live` routes stay 100% compatible) attempts **WebRTC UDP first** and seamlessly falls back to **WebSocket WebCodecs** if UDP ICE fails.
- `'ws'` forces **WebSocket WebCodecs** directly (useful for comparison or debugging behind strict corporate UDP blocks).
- `'vnc'` and `'snapshot'` retain their existing roles (`'snapshot'` used only as an emergency last-resort fallback when hardware/ffmpeg streaming fails completely).

Extend `StreamStats` in [/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/streamClient.ts](file:///Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/streamClient.ts) with:
- `delivery: 'webrtc' | 'ws'`
- `routeKind?: 'lan' | 'p2p' | 'turn' | 'proxy'`

### 2. Modular Host Architecture (`packages/host/src/`)

To keep each unit small, isolated, and independently testable:

1. **`packages/host/src/webrtc-rtp.ts` *(new — pure RFC 6184 H.264 RTP packetization)*:**
   - **Purpose**: Converts `STV1` H.264 `avcC` configuration records and 4-byte length-prefixed AVCC access units (from `StewardStream.swift` or `AnnexBToAvccConverter`) into MTU-safe (`<= 1200` byte payload) RFC 6184 `packetization-mode=1` `RtpPacket` sequences.
   - **Interface**:
     - `parseAvcCSpsPps(avcC: Buffer): { sps: Buffer[]; pps: Buffer[] }`
     - `splitAvccNalus(avccPayload: Buffer): Buffer[]`
     - `class H264RtpFramePacketizer`: caches latest `SPS`/`PPS` from `avcC`, prepends in-band `SPS` and `PPS` RTP packets before every `IDR` keyframe (`naluType === 5`), emits Single NAL Unit packets for NALUs `<= 1200` bytes, emits `FU-A` (`type 28`) fragments for NALUs `> 1200` bytes, sets RTP marker `m = true` only on the last RTP packet of each frame, assigns monotonic 16-bit sequence numbers, and maps `tsMs` to a 90 kHz RTP clock (`Math.round(tsMs * 90) >>> 0`).
   - **Dependencies**: `werift` (`RtpPacket`, `RtpHeader`) + Node `Buffer` only (zero I/O, 100% deterministic unit tests).

2. **`packages/host/src/webrtc-peer.ts` *(new — `werift` WebRTC Peer Session)*:**
   - **Purpose**: Manages a single viewer's `RTCPeerConnection` lifecycle, SDP offer/answer & trickle ICE signaling, H.264 RTP transmission, RTCP PLI/NACK handling, and UDP telemetry.
   - **Interface**:
     - `createWebrtcStreamPeer(options)`:
       - Configures `RTCPeerConnection` with `iceServers` built from `StewardConfig['webrtc']` and H.264 video codecs (`42e01f` Constrained Baseline + `4d001f` Main, `packetization-mode=1`, `level-asymmetry-allowed=1`, RTCP `nack` + `pli` + `goog-remb` + `transport-cc`).
       - Adds a `sendonly` video transceiver (`MediaStreamTrack({ kind: 'video' })`), generates the server SDP Offer, and emits local trickle ICE candidates via callback.
       - `applyAnswer(sdp)` and `addIceCandidate(candidate)` handle client responses.
       - Subscribes to `sender.onPictureLossIndication` / `onKeyFrameRequest` (debounced to `250 ms`) to invoke `onKeyframeRequest()`, immediately generating a fresh IDR + SPS/PPS burst from `StewardStream.swift`.
       - `sendH264Config(avcC)` and `sendH264Frame(avccPayload, isKeyframe, tsMs)` packetize via `H264RtpFramePacketizer` and write RTP packets to `videoTrack.writeRtp(pkt)` when connected.
       - Reports connection state (`connecting` | `connected` | `failed` | `closed`), selected candidate route (`lan` for private host candidates, `p2p` for `srflx`/`prflx` STUN candidates, `turn` for `relay` candidates), and `pliCount` delta for ABR health evaluation.
       - `close()` deterministically tears down ICE sockets and DTLS/SRTP transports on viewer disconnect or fallback.

3. **`packages/host/src/screen-stream.ts` *(upgraded ABR & dual-transport session coordinator)*:**
   - **Updated Stream Tiers**:
     - Tier 0 (`ultra_low` / `Ultra Saver`): `854px`, `12 fps`, `450 kbps` (floor raised from `640px` / `240 kbps` so text stays legible even on terrible 3G).
     - Tier 1 (`low` / `Data Saver`): `1024px`, `15 fps`, `800 kbps`.
     - Tier 2 (`balanced` / `Balanced` — **new Auto start tier**): `1440px`, `20 fps`, `2.2 Mbps`.
     - Tier 3 (`crisp` / `Crisp HD`): `1920px`, `24 fps`, `4.5 Mbps`.
   - **Fixed `AdaptiveBitrateController`**:
     - `Auto` mode initializes at `tierIndex = 2` (`1440px`) and removes the `0.85` unzoomed viewport shrink and `latestRttMs > 90` Full HD block — after 3 clean 1-second intervals (`3.0s`), `Auto` automatically promotes to Tier 3 (`1920px` Full HD).
     - **WebRTC mode (`transport: 'webrtc'`)**: Ignores WebSocket `bufferedBytes` and `inFlightFrames`; downgrades one tier only on sustained UDP loss (`pliDelta >= 3` in a 1s window or `queueDelayMs > 220` + `pliDelta >= 1`), and upgrades back after 4 loss-free intervals.
     - **WebSocket mode (`transport: 'ws'`)**: Computes BDP-aware `maxInFlightFrames = Math.max(16, Math.ceil(fps * Math.max(0.8, (latestRttMs + 200) / 1000) * 1.5))` and triggers congestion only on actual queueing delay growth (`queueDelayMs > 180 ms`), `bufferedBytes > maxBuf`, or `droppedFramesDelta >= 2` — never on static Cloudflare baseline ping alone.
   - **Signaling Messages over `/ws/stream`** (extends `ClientStreamMessage` & server JSON control messages, keeping authentication via `/ws/stream` upgrade in [/Users/aashu/coding/my-attempts/remote-control/packages/host/src/server.ts:3215-3220](file:///Users/aashu/coding/my-attempts/remote-control/packages/host/src/server.ts#L3215-L3220)):
     - Client -> Server:
       - `hello`: adds `preferWebrtc?: boolean`
       - `webrtc_answer`: `{ type: 'webrtc_answer', sdp: string }`
       - `webrtc_ice`: `{ type: 'webrtc_ice', candidate: RTCIceCandidateInit | null }`
       - `webrtc_fallback`: `{ type: 'webrtc_fallback', reason?: string }` (switches existing capture backend output from RTP to binary `STV1` over `/ws/stream` and requests an immediate keyframe; if client supports HEVC over WebCodecs, optionally reconfigures native backend to HEVC or continues seamless H.264!).
     - Server -> Client:
       - `webrtc_offer`: `{ type: 'webrtc_offer', sdp: string, iceServers: RTCIceServer[], fallbackTimeoutMs: number }`
       - `webrtc_ice`: `{ type: 'webrtc_ice', candidate: RTCIceCandidateInit }`
       - `webrtc_state`: `{ type: 'webrtc_state', state: 'connected' | 'failed', routeKind?: 'lan' | 'p2p' | 'turn' }`
       - `stats`: adds `delivery: 'webrtc' | 'ws'` and `routeKind`.

### 3. Native macOS Encoder Compatibility (`native/macos/StewardStream.swift`)

- Currently, `StewardStream.swift:380` configures H.264 with `kVTProfileLevel_H264_Main_AutoLevel` and CABAC (`4d00xx`), which both iOS Safari (hardware VideoToolbox) and Android Chrome decode natively when negotiated with `4d001f` / `42e01f`.
- Add an optional `--h264-profile <main|baseline>` flag (and `reconfigure` field `h264Profile`) to `StewardStream.swift` defaulting to `main`, with `baseline` (`kVTProfileLevel_H264_Baseline_AutoLevel` + `CAVLC`) available if a client SDP ever negotiates strictly Baseline-only (`42e01f` without `4d00xx`).
- Keep `StewardStream.swift`'s 40 µs `LumaChangeDetector` and 320 ms crisp-on-stop keyframe refinement active for WebRTC so static desktop text uses ~0 kbps after sharpening!

### 4. Mobile PWA Client & UI (`packages/pwa/src/` — Phone-Only per `AGENTS.md`)

1. **`packages/pwa/src/streamClient.ts` (`AdaptiveStreamClient`)**:
   - Accepts `video?: HTMLVideoElement | null` in `StreamClientOptions` alongside `canvas: HTMLCanvasElement`, plus `forceWebSocket?: boolean`.
   - When `RTCPeerConnection` is available in the browser and `!forceWebSocket`:
     - Sends `hello` with `preferWebrtc: true` and `codecs: ['h264', ...(hevc ? ['hevc'] : []), 'jpeg']`.
     - On `webrtc_offer`: creates browser `RTCPeerConnection({ iceServers: msg.iceServers })`, binds `ontrack` to attach `ev.streams[0]` (or `new MediaStream([ev.track])`) to `this.video.srcObject`, calls `this.video.play()`, exchanges trickle `webrtc_ice` candidates and `webrtc_answer`, and starts an `iceFallbackTimer` (`msg.fallbackTimeoutMs ?? 4000`).
     - If `this.video` fires `playing` / `loadeddata` (or `iceConnectionState` enters `connected`/`completed`), clears `iceFallbackTimer`, sets `stats.delivery = 'webrtc'`, tracks `video.videoWidth` / `video.videoHeight` on `loadedmetadata` + `resize`, and polls lightweight `pc.getStats()` every `1.5s` to feed real browser `currentRoundTripTime` + `framesPerSecond` back to the UI and host!
     - If `iceConnectionState === 'failed'` or `iceFallbackTimer` expires before connection, closes `RTCPeerConnection` cleanly and sends `{ type: 'webrtc_fallback', reason: 'ice_timeout' }`, seamlessly receiving `STV1` frames on `<canvas>` over the already-open `/ws/stream` WebSocket!
2. **`packages/pwa/src/components/LiveView.tsx` & `LiveViewSheets.tsx`**:
   - Render `<video ref={videoRef} playsInline muted autoPlay>` right beside `<canvas ref={canvasRef}>` inside the zoom/pan container (`max-w-full max-h-full object-contain select-none pointer-events-none`), toggling visibility cleanly based on `stats.delivery === 'webrtc'` vs `'ws'`.
   - Remove the 6-second permanent `setTransport('snapshot')` timer (`LiveView.tsx:184-189`); only fall back to `'snapshot'` if an explicit capture backend error occurs and zero frames arrive via both WebRTC and WebSocket after `12s`.
   - Top-right `44×44px` quality pill shows `UDP · H.264 · 3.2M` when on WebRTC (or `WS · HEVC · 2.1M` when on WebSocket).
   - `LiveViewSheets.tsx` Transport Engine section (`44×44px` touch buttons, zero desktop breakpoints) offers:
     - `WebRTC UDP (Auto)` (`transport: 'adaptive'`)
     - `WebSocket TCP` (`transport: 'ws'`)
     - `Legacy VNC` (`transport: 'vnc'`)

---

## Design Decisions

| Decision | Options Considered | Chosen Option | Rationale |
| :--- | :--- | :--- | :--- |
| **Host WebRTC Library** | 1. `werift` (100% pure TypeScript)<br>2. `@roamhq/wrtc` / `node-datachannel` (C++ `.node` addon)<br>3. Swift `libwebrtc.xcframework` | **`werift` (`0.29.4`, pure TypeScript)** | Zero native C++ `.node` addons (`npm view werift dependencies`); bundles directly into `Steward.app/Contents/Resources/runtime/host.mjs` via `esbuild`, works on macOS + Linux + Vitest, and prevents macOS notarization/ABI issues. |
| **WebRTC Payload Channel** | 1. Native RTP Video Track (`SRTP` + `<video>`)<br>2. Unordered `RTCDataChannel` + WebCodecs | **Native RTP Video Track (`SRTP` + `<video>`)** | Keyframes (50–150 KB) over unreliable `RTCDataChannel` fail completely if 1 UDP packet drops; native RTP fragments into `<=1200 B` packets with browser C++ `libwebrtc` NACKing single lost packets without head-of-line stalls and decoding on hardware off the JS thread. |
| **Signaling Channel & Auth** | 1. Reuse authenticated `/ws/stream`<br>2. Separate `/api/webrtc/offer` HTTP endpoints | **Reuse authenticated `/ws/stream`** | Zero new auth surface (inherits `verifySessionToken` in `server.ts:3215-3220`), supports instant bidirectional trickle ICE, and keeps `/ws/stream` warm for 0-reconnect fallback if strict carrier NAT blocks UDP. |
| **Strict Cellular NAT Fallback** | 1. Free STUN + auto-fallback to fixed HD WebSocket + optional TURN config<br>2. STUN + WebSocket fallback only<br>3. Mandatory Cloudflare TURN token setup | **Free STUN + auto-fallback to fixed HD WebSocket + optional TURN config** | Chosen by user (Q1): works out of the box with zero new accounts (100% direct UDP on Wi-Fi and ~80–85% of 4G/5G), falls back in 4s to crisp 1440p/1080p WebSocket on strict carrier NATs, and lets power users add TURN credentials if desired. |
| **Default Auto Resolution Behavior** | 1. Start at `1440px` Balanced, auto-ramp to `1920px` Full HD without zoom<br>2. Lock `1920px` immediately from frame 1<br>3. Keep `854px` Data Saver start | **Start at `1440px` Balanced, auto-ramp to `1920px` Full HD without zoom** | Chosen by user (Q2): delivers sharp readable code on frame 1 (~0.3s startup even on mobile data), promotes to Full HD `1920px` within ~3s on clean links regardless of >90 ms RTT or 1.0× zoom, and steps down only on real packet loss. |
| **Video Codec over WebRTC vs WS** | 1. H.264 over WebRTC RTP; HEVC/H.264 over WS WebCodecs<br>2. HEVC everywhere | **H.264 over WebRTC RTP; HEVC/H.264 over WS WebCodecs** | H.264 (`42e01f` / `4d001f`, `packetization-mode=1`) has 100% universal hardware `<video>` WebRTC support across iOS Safari and Android Chrome, whereas WebRTC HEVC RTP is non-universal across Android/WebKit versions. |

---

## Acceptance Criteria

1. **Direct P2P WebRTC UDP Connection**:
   - Opening Live View (`/live`) on mobile Safari or Chrome (including through a Cloudflare Tunnel HTTPS URL) negotiates a WebRTC `RTCPeerConnection` over `/ws/stream`, renders live hardware-decoded H.264 video in `<video>`, and displays `UDP · H.264` in the Live View quality pill within `<2s` on Wi-Fi/STUN-reachable networks.
2. **Same-LAN Zero-Cloud-Hop Bypass**:
   - When phone and Mac share a LAN/Wi-Fi network and the PWA is opened via the Cloudflare Tunnel URL, ICE selects a direct `lan` / `p2p` UDP candidate pair (`rttMs < 15 ms`) so video frames bypass Cloudflare completely.
3. **Crisp `1440px → 1920px` Auto Quality Without Zoom**:
   - A newly opened `Auto` Live View session starts at `1440px` (`Balanced`) instead of `854px`, and promotes automatically to `1920px` (`Crisp HD`, `24 fps`) within 4 clean 1-second ABR ticks even when `zoom === 1.0` and baseline `rttMs` is `150–250 ms`.
4. **RFC 6184 Packetization & Instant PLI Keyframe Recovery**:
   - Unit tests verify `H264RtpFramePacketizer` extracts `SPS`/`PPS` from `avcC`, prepends `SPS` + `PPS` before every `IDR` keyframe, splits NALUs `>1200` bytes into valid `FU-A` packets (`<=1200` bytes each) with marker bit `m = true` only on the final packet of each access unit, and triggers `backend.requestKeyframe()` when an RTCP `PLI` arrives.
5. **Deterministic Fallback Under Blocked UDP & Zero Leak Teardown**:
   - When UDP ICE is blocked/unreachable (simulated in tests via unreachable ICE / forced timeout), `AdaptiveStreamClient` falls back within `iceFallbackTimeoutMs` (`4s`) to `STV1` WebCodecs over the same `/ws/stream` socket at `1440px+` without dropping into `/api/live-frame` 0.5–2 fps JPEG snapshots, and closing `/ws/stream` closes the `RTCPeerConnection` with `0` leaked active sessions.
6. **App Bundle & Mobile-Only Rules**:
   - `npm test`, `npm run typecheck`, `npm run build`, and `esbuild` bundling of `host.mjs` succeed cleanly with zero native `.node` addon dependencies, and all modified `packages/pwa` components strictly obey `AGENTS.md` (`375px–430px` portrait layout, `>=44×44px` hit targets, `>=16px` inputs, zero `md:`/`lg:`/`xl:` breakpoints).

---

## Resolved Open Questions

- [x] **On Wi-Fi and most 4G/5G networks, free STUN connects WebRTC directly Mac-to-phone over UDP with zero setup. For the ~15% of strict mobile carrier NATs that block direct UDP, how should fallback work?** — **Answer:** Free STUN direct UDP + automatic fallback to fixed HD WebSocket stream (plus optional custom TURN settings in config). Gives zero-account out-of-the-box setup while guaranteeing every network still gets crisp 1440p/1080p video and allowing optional TURN credentials later.
- [x] **What default Live View resolution behavior do you want in Auto mode once WebRTC is active?** — **Answer:** Start crisp at `1440px` and auto-ramp to `1920px` Full HD (even without pinch-zooming), stepping down only on real packet loss. Eliminates the blurry `854px` startup and `>90 ms` ping cap while keeping first-frame startup snappy.

---

## Changelog

- **2026-12-24**: Initial specification drafted after codebase latency audit, domain research (`.research/2026-12-24-webrtc-live-view.md`), and user design resolution.
