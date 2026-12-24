# Domain Research: Zero-Phone-App WebRTC UDP Live View over Cloudflare Tunnel

**Date**: 2026-12-24\
**Scope**: Replacing TCP WebSocket video transport (`/ws/stream`) as the primary Live View engine with browser-native WebRTC over UDP (`RTCPeerConnection` + SRTP/RTCP), while keeping 1-click Cloudflare Tunnel HTTPS for PWA delivery and signaling.

---

## 1. Root Cause Audit in Current Codebase

1. **TCP Head-of-Line Blocking + Cloud Hairpinning**:
   - `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/streamClient.ts:191-194` streams all encoded video access units over a single `wss://<host>/ws/stream` TCP WebSocket proxied through `cloudflared` (`/Users/aashu/coding/my-attempts/remote-control/native/macos/StewardApp.swift:1228-1231`).
   - Even when the phone and Mac sit on the same Wi-Fi LAN, opening the Cloudflare HTTPS URL forces every frame to hairpin `Mac -> Cloudflare Edge -> Phone` over TCP. Any single lost wireless packet stalls delivery of all subsequent frames until TCP retransmits, spiking `ws.bufferedAmount` and triggering frame drops + `awaitingRecoveryKeyframe` pauses (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/screen-stream.ts:1114-1129`).
2. **Self-Sabotaging ABR & `inFlightFrames` Thresholds**:
   - `AdaptiveBitrateController` (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/screen-stream.ts:304-306`) boots in Tier 1 (`854px`, `12 fps`, `500 kbps`).
   - `evaluate()` (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/screen-stream.ts:435-469`) flags `mildCongestion` whenever `latestRttMs > 220` or `inFlightFrames >= 6` (Tier 1) / `9` (Tier 2), and `severeCongestion` (downgrading to `640px`, `8 fps`, `240 kbps`) whenever `latestRttMs > 380` or `inFlightFrames >= 10`. Because the client batches `feedback` ACKs every 4 frames or 150 ms (`streamClient.ts:223-227, 309-313`), normal Cloudflare Tunnel bandwidth-delay product keeps 6–10 frames in flight with zero real congestion, locking the stream in 640px–854px.
   - Line `479` (`if (this.tierIndex === 2 && this.zoom < 1.35 && this.latestRttMs > 90) return false;`) hard-blocks upgrading to `1920px` Full HD whenever RTT exceeds `90 ms` unless pinch-zoomed.
3. **6-Second Permanent Snapshot Downgrade**:
   - `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/LiveView.tsx:184-189` permanently switches transport to `'snapshot'` if frame 1 takes >6s over the tunnel, falling back to `GET /api/live-frame` (`screencapture` + `sips` disk I/O at ~0.5–2 fps; `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/server.ts:2307-2346`).

---

## 2. How Google Meet Solves Zero-App Browser Screen Sharing

1. **HTTPS Signaling + UDP Media Separation**:
   - The web page and SDP/ICE signaling load over standard HTTPS/WSS (which Cloudflare Tunnel provides with zero phone app).
   - Actual video travels over **WebRTC SRTP/UDP** directly between endpoints using ICE host candidates (instant `<2 ms` LAN UDP when on same Wi-Fi, even if the page was opened via a public `*.trycloudflare.com` URL!) and free public STUN servers (`stun:stun.cloudflare.com:3478`, `stun:stun.l.google.com:19302`) for WAN NAT hole-punching (~80–85% of home + mobile networks).
2. **RTP Media Track (`<video>`) vs. Unreliable `RTCDataChannel`**:
   - Sending 40–120 KB keyframes over an unordered/unreliable SCTP `RTCDataChannel` (`maxRetransmits: 0`) fails whenever a single 1200-byte UDP packet drops because the entire SCTP message is discarded.
   - Native WebRTC **RTP Video Tracks** fragment H.264 NALUs into ~1200-byte MTU RTP packets (RFC 6184 `packetization-mode=1`: single NALU + FU-A fragments). The browser's native C++ `libwebrtc` engine NACKs *only* the missing 1200-byte RTP packet without stalling later packets, sends RTCP `PLI` (`Picture Loss Indication`) only on unrecoverable loss, and decodes/renders directly via hardware `<video playsInline muted autoPlay>` off the JS main thread.

---

## 3. Node.js Host Stack & `Steward.app` Bundling Compatibility

- `/Users/aashu/coding/my-attempts/remote-control/native/macos/build-app.sh:81-87` bundles `@steward/host` with `esbuild` into a single self-contained ESM file (`Contents/Resources/runtime/host.mjs`) without copying `node_modules` native `.node` C++ binaries.
- **`werift` (`0.29.4`)** is a 100% pure TypeScript WebRTC implementation for Node.js (`ICE`, `STUN`, `TURN`, `DTLS`, `SRTP`, `RTP`, `RTCP NACK/PLI/TWCC`) built on Node's standard `node:dgram` and `node:crypto` with **zero native C++ dependencies** (verified via `npm view werift dependencies` -> `buffer`, `mediabunny`, `multicast-dns`, `@types/multicast-dns`).
- **iOS Safari + Android Chrome H.264 Compatibility**:
  - `StewardStream.swift` (`VideoToolbox` hardware encoder) and Linux `ffmpeg libx264` already output H.264 (`avcC` SPS/PPS + AVCC 4-byte length-prefixed NALUs).
  - For universal iOS Safari + Android Chrome WebRTC hardware decode:
    1. Negotiate H.264 with `packetization-mode=1` supporting both Constrained Baseline (`42e01f`) and Main (`4d001f`) profiles.
    2. Prepend in-band `SPS` and `PPS` RTP NALUs immediately before every `IDR` keyframe NALU (`naluType === 5`), fragment slices > `1200` bytes with RFC 6184 `FU-A` (`naluType 28`), set RTP marker bit `m = true` on the final packet of each access unit, and use a `90 kHz` RTP clock.
    3. Subscribe to `sender.onPictureLossIndication` / `onKeyFrameRequest` to call `backend.requestKeyframe()` on `StewardStream.swift`.

---

## 4. Strict Carrier Symmetric-NAT Fallback

- Direct UDP via host + STUN candidates succeeds on 100% of same-LAN Wi-Fi sessions and ~80–85% of remote WAN/cellular sessions.
- On the ~15–20% of double-Symmetric-NAT mobile carrier connections where direct UDP cannot punch through:
  - Without TURN: `iceConnectionState` fails/times out in ~3.5s and the client can seamlessly fall back to the upgraded `/ws/stream` WebCodecs stream (with fixed ABR thresholds so it still delivers 1440px–1920px instead of 640px/854px).
  - With TURN (optional `iceServers` or Cloudflare Calls TURN): media stays on UDP via the nearest TURN relay.
