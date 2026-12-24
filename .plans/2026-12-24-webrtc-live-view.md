# WebRTC UDP Live View — implementation plan

**Spec / source:** [/Users/aashu/coding/my-attempts/remote-control/.specs/2026-12-24-webrtc-live-view.md](file:///Users/aashu/coding/my-attempts/remote-control/.specs/2026-12-24-webrtc-live-view.md)\
**Branch:** `main` (per user global Git rule: work on `main` by default; never commit without explicit user permission)

## Progress
- [x] Task 1: Add `WebrtcConfigSchema` to `@steward/shared` and rebuild shared artifacts
- [x] Task 2: Install `werift` in `@steward/host` and build RFC 6184 H.264 RTP packetizer (`webrtc-rtp.ts`) + unit tests
- [x] Task 3: Build `werift` WebRTC Peer Session manager (`webrtc-peer.ts`)
- [x] Task 4: Upgrade `AdaptiveBitrateController` and wire dual WebRTC UDP / WebSocket streaming in `screen-stream.ts` & `server.ts`
- [x] Task 5: Add `--h264-profile` support to `StewardStream.swift` and compile native macOS binaries
- [x] Task 6: Upgrade mobile PWA `router.ts`, `streamClient.ts`, `LiveView.tsx`, and `LiveViewSheets.tsx`
- [x] Task 7: Run full workspace verification, `esbuild` bundle check, and live `Steward Dev.app` build

## Verification on 2026-12-24

- `npm run build:native`, `npm run build`, and `npm run typecheck` passed. `npm test` passed all 437 tests in 56 files, including RTCP keyframe requests and the 1440px fallback regression.
- The native encoder produced a 1440×900 keyframe for each H.264 profile when switching from Baseline to Main with synthetic input.
- Headless Chrome at phone widths of 375, 390, and 430px used the bundled host and PWA with synthetic H.264 video. The first frame appeared in 299ms locally. Auto requested 1920px without zoom. With UDP blocked, the same socket delivered 1440×900 video after the four-second timeout. Selecting WebSocket manually persisted across a quality change.
- `./run.sh` installed and launched Steward Dev. The installed host matched the tested bundle, `codesign --verify --deep --strict` passed, and `/internal/status` returned HTTP 200 on port 8444.
- Physical phones, Safari, live cellular networks, and TURN relay service were outside the local test environment.

### Follow-up with real Mac capture

- Reproduced the freeze in authenticated Chrome through the public tunnel. With an animated test window on the Mac, WebRTC decoded only seven keyframes in 18 seconds with no packet loss. The WebSocket check yielded one frame. The original synthetic test bypassed ScreenCaptureKit.
- Increased ScreenCaptureKit queue depth from two to five and rebuilt and relaunched Steward Dev with `./run.sh --fast`. The installed signature passed verification and the host returned HTTP 200 on port 8444.
- Retested the visible Live View after ten seconds of idle time. The WebRTC frame counter advanced from 8 to 56 at 1920×1246 as the test pattern appeared, moved, and disappeared. Pixel samples changed on both WebRTC and forced WebSocket. The browser ran on the Mac, so phone playback remains unverified.

### Full Desktop and latency retest

- The original helper event loop received zero of two active Space notifications in an isolated test. The AppKit loop received both. On the rebuilt app the live session reported both Space changes, and decoded frames showed the test window filling Space 9 and disappearing on return to Space 2.
- Tested desktop → window → desktop, four rapid target changes ending on desktop, and pause/resume over the authenticated public tunnel. The final session delivered 195 frames with zero errors and resumed at the desktop dimensions.
- Measured frame age by comparing a clock drawn on the Mac to its decoded value in visible Chrome on the same machine, sampling every 16 ms for ten seconds. WebRTC median age fell from 172 to 83 ms and the 95th percentile fell from 396 to 110 ms. The number of distinct clock values displayed rose from 46 to 247. Forced WebSocket through the tunnel measured 263 ms median and 299 ms at the 95th percentile. These measurements exclude initial page load and do not measure a physical phone or cellular link.
- Typechecking and all 437 tests passed. The signed Steward Dev build was installed, relaunched and returned HTTP 200 on port 8444.

## Dependencies
- `Task 2` needs `Task 1`
- `Task 3` needs `Task 1` and `Task 2`
- `Task 4` needs `Task 3`
- `Task 5` is independent of `Tasks 1–4`
- `Task 6` needs `Task 1` and `Task 4`
- `Task 7` needs `Tasks 4, 5, and 6`

---

## Task 1: Add `WebrtcConfigSchema` to `@steward/shared` and rebuild shared artifacts

**Depends on:** none\
**Files:**
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/shared/src/types.ts` — define `WebrtcConfigSchema` / `WebrtcConfig` and add `webrtc: WebrtcConfigSchema.default({})` to `StewardConfigSchema`.

**Steps:**
1. In `/Users/aashu/coding/my-attempts/remote-control/packages/shared/src/types.ts` right before `StewardConfigSchema`, export:
   ```ts
   export const WebrtcConfigSchema = z.object({
     enabled: z.boolean().default(true),
     stunUrls: z.array(z.string()).default([
       'stun:stun.cloudflare.com:3478',
       'stun:stun.l.google.com:19302',
     ]),
     turnUrls: z.array(z.string()).default([]),
     turnUsername: z.string().optional(),
     turnCredential: z.string().optional(),
     iceFallbackTimeoutMs: z.number().int().min(1500).max(15000).default(4000),
   });
   export type WebrtcConfig = z.infer<typeof WebrtcConfigSchema>;
   ```
2. Add `webrtc: WebrtcConfigSchema.default({}),` inside `StewardConfigSchema` right after `live: LiveConfigSchema.default({}),`.
3. Immediately rebuild `@steward/shared` so its compiled `dist/*.d.ts` files expose `WebrtcConfig` and `StewardConfig['webrtc']` to `@steward/host` and `@steward/pwa`.

**Verify:**
```bash
npm run build:shared && npm -w @steward/shared run typecheck
# Expected: both commands exit 0 with zero TypeScript errors
```

**Out of scope:** Do not modify unrelated schemas in `packages/shared/src/types.ts` or touch `packages/host` / `packages/pwa` yet.

---

## Task 2: Install `werift` in `@steward/host` and build RFC 6184 H.264 RTP packetizer (`webrtc-rtp.ts`) + unit tests

**Depends on:** Task 1\
**Files:**
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/host/package.json` & `/Users/aashu/coding/my-attempts/remote-control/package-lock.json` — add pure-TypeScript `werift` dependency.
- Create: `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/webrtc-rtp.ts`
- Create: `/Users/aashu/coding/my-attempts/remote-control/tests/webrtc-rtp.test.ts`

**Steps:**
1. Run `npm install -w @steward/host werift` and verify zero native `.node` build scripts fail. If `werift` pulls any native addon that fails to install or bundle, STOP and report — do not improvise.
2. Create `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/webrtc-rtp.ts` implementing:
   - `DEFAULT_RTP_MAX_PAYLOAD = 1180` (safe below 1200-byte WebRTC SRTP/UDP/WireGuard/cellular MTU).
   - `parseAvcCSpsPps(avcC: Buffer): { sps: Buffer[]; pps: Buffer[]; profileIdc?: number; compat?: number; levelIdc?: number }`: parses ISO/IEC 14496-15 `avcC` configuration records (`numSps = avcC[5] & 0x1f`, 16-bit big-endian lengths, followed by `numPps` and 16-bit big-endian lengths), guarding truncated buffers safely.
   - `splitAvccNalus(avccPayload: Buffer): Buffer[]`: parses 4-byte big-endian length-prefixed AVCC access units into individual raw NALUs (without start codes), skipping empty or corrupt trailing lengths.
   - `H264RtpFramePacketizer`:
     - Constructor options: `{ payloadType?: number; ssrc?: number; maxPayloadSize?: number; initialSeq?: number }`.
     - `setPayloadType(pt: number)` / `getSsrc(): number`.
     - `updateAvcC(avcC: Buffer): void`: updates cached `SPS` and `PPS` arrays.
     - `packetizeAccessUnit(avccPayload: Buffer, isKeyframe: boolean, tsMs: number): RtpPacket[]`:
       - Extracts NALUs via `splitAvccNalus`. Filters out pure AUD (`type 9`). If any NALU is `SPS` (`7`) or `PPS` (`8`), caches it; when `isKeyframe` (or NALU `type 5` IDR is present) and `SPS`/`PPS` are not already leading in this access unit, prepends cached `SPS` and `PPS` NALUs in-band so Safari/Chrome hardware decoders initialize immediately.
       - Computes 90 kHz 32-bit RTP timestamp `Math.round(tsMs * 90) >>> 0`.
       - For each NALU:
         - If `nalu.length <= maxPayloadSize`: emits one Single NAL Unit RTP payload.
         - If `nalu.length > maxPayloadSize`: fragments per RFC 6184 Section 5.8 (`FU-A`, indicator `(nalu[0] & 0xe0) | 28`, header `(isStart ? 0x80 : 0) | (isEnd ? 0x40 : 0) | (nalu[0] & 0x1f)`, slicing `nalu.subarray(1)` into chunks of `maxPayloadSize - 2`).
       - Sets RTP header `marker: true` **only** on the very last `RtpPacket` of the entire access unit (`marker: false` on all preceding packets including prepended `SPS`/`PPS`), increments `sequenceNumber = (sequenceNumber + 1) & 0xffff`, and sets `version: 2`, `payloadType`, `timestamp`, `ssrc`.
3. Create `/Users/aashu/coding/my-attempts/remote-control/tests/webrtc-rtp.test.ts` testing:
   - `parseAvcCSpsPps` with valid and malformed `avcC` records.
   - `splitAvccNalus` with multi-NALU AVCC buffers.
   - `H264RtpFramePacketizer` prepending `SPS` + `PPS` before IDR keyframes, keeping marker `false` until final packet, fragmenting a `4000`-byte IDR NALU into RFC 6184 `FU-A` chunks (`<= 1180` bytes each) whose reassembled bytes equal the original NALU byte-for-byte, wrapping 16-bit sequence numbers cleanly at `65535 → 0`, and scaling `tsMs` at `90 kHz`.

**Verify:**
```bash
npx vitest run tests/webrtc-rtp.test.ts
# Expected: all tests in tests/webrtc-rtp.test.ts pass
```

**Out of scope:** Do not wire `RTCPeerConnection` or touch `screen-stream.ts` in this task.

---

## Task 3: Build `werift` WebRTC Peer Session manager (`webrtc-peer.ts`)

**Depends on:** Task 1, Task 2\
**Files:**
- Create: `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/webrtc-peer.ts`
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/index.ts` — export `webrtc-rtp.js` and `webrtc-peer.js`.

**Steps:**
1. Inspect `werift`'s exported types (`RTCPeerConnection`, `MediaStreamTrack`, `RTCRtpCodecParameters`, `useH264`, `useNACK`, `usePLI`, `useREMB`, `useTWCC`, `RTCIceServer`) in `node_modules/werift` before writing `webrtc-peer.ts` so every import and method call matches the exact installed `0.29.4` API. If any assumed `werift` API differs, adapt strictly to the installed `.d.ts` definitions; if H.264 `sendonly` RTP injection is unsupported, STOP and report.
2. Create `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/webrtc-peer.ts` providing:
   - `buildBrowserIceServers(cfg: WebrtcConfig): Array<{ urls: string | string[]; username?: string; credential?: string }>` (builds standard browser/werift `iceServers` list from `cfg.stunUrls` and optional `cfg.turnUrls` / `turnUsername` / `turnCredential`).
   - `WebrtcRouteKind = 'lan' | 'p2p' | 'turn'`.
   - `WebrtcStreamPeer`:
     - Creates `RTCPeerConnection` with `iceServers` and H.264 video codec entries covering both Constrained Baseline (`profile-level-id=42e01f;packetization-mode=1;level-asymmetry-allowed=1`) and Main (`profile-level-id=4d001f;packetization-mode=1;level-asymmetry-allowed=1`) with RTCP feedback (`nack`, `nack pli`, `goog-remb`).
     - Adds a `sendonly` video transceiver with `new MediaStreamTrack({ kind: 'video' })`.
     - Subscribes to `pc.onIceCandidate` to emit `{ candidate, sdpMid, sdpMLineIndex }` JSON objects to the signaling callback.
     - Subscribes to `pc.connectionStateChange` / `pc.iceConnectionStateChange` to track `'connecting' | 'connected' | 'failed' | 'closed'`, classify `routeKind` (`'turn'` if relay candidate, `'lan'` if private RFC1918/loopback/Tailscale IP candidate, else `'p2p'`), and invoke `onStateChange(state, routeKind)`.
     - Subscribes to keyframe / PLI feedback on `transceiver.sender` (debounced to `250 ms`), incrementing `pliCount` and invoking `onKeyframeRequest()`.
     - `createOffer(): Promise<{ sdp: string; iceServers: ReturnType<typeof buildBrowserIceServers> }>`: creates & sets local offer description, returning the SDP string cleanly for immediate trickle ICE.
     - `applyAnswer(sdp: string): Promise<void>`: applies client's `answer` SDP and updates `packetizer.setPayloadType(...)` to match the negotiated H.264 payload type from the transceiver/SDP.
     - `addIceCandidate(cand: { candidate?: string; sdpMid?: string | null; sdpMLineIndex?: number | null } | null): Promise<void>`.
     - `updateAvcC(avcC: Buffer): void` and `sendFrame(avccPayload: Buffer, isKeyframe: boolean, tsMs: number): number` (returns bytes sent when connected; returns `0` before connected).
     - `consumePliDelta(): number` (returns PLIs received since last ABR tick and resets delta counter).
     - `close(): Promise<void>` (idempotent cleanup closing `RTCPeerConnection` and unsubscribing listeners).
3. Export `export * from './webrtc-rtp.js';` and `export * from './webrtc-peer.js';` in `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/index.ts`.

**Verify:**
```bash
npm -w @steward/host run typecheck
# Expected: exits 0 with zero TypeScript errors
```

**Out of scope:** Do not modify `screen-stream.ts` or PWA files yet.

---

## Task 4: Upgrade `AdaptiveBitrateController` and wire dual WebRTC UDP / WebSocket streaming in `screen-stream.ts` & `server.ts`

**Depends on:** Task 3\
**Files:**
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/screen-stream.ts` — upgrade `STREAM_TIERS` and `AdaptiveBitrateController`, add WebRTC UDP signaling/streaming + seamless WebSocket fallback.
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/server.ts` — merge `webrtc` in `applyConfigPatch` and pass `() => config.webrtc` into `ScreenStreamManager`.
- Modify: `/Users/aashu/coding/my-attempts/remote-control/tests/screen-stream.test.ts` — update ABR expectations to `1440px → 1920px` crisp-first behavior and add end-to-end WebRTC UDP streaming + fallback tests.

**Steps:**
1. In `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/screen-stream.ts`:
   - Update `STREAM_TIERS` to:
     - Tier 0 (`ultra_low`, `'Ultra Saver'`): `maxDim: 854`, `fps: 12`, `bitrate: 450_000`, `jpegQuality: 0.54`
     - Tier 1 (`low`, `'Data Saver'`): `maxDim: 1024`, `fps: 15`, `bitrate: 800_000`, `jpegQuality: 0.62`
     - Tier 2 (`balanced`, `'Balanced'`): `maxDim: 1440`, `fps: 20`, `bitrate: 2_200_000`, `jpegQuality: 0.76`
     - Tier 3 (`crisp`, `'Crisp HD'`): `maxDim: 1920`, `fps: 24`, `bitrate: 4_500_000`, `jpegQuality: 0.86`
   - Update `AdaptiveBitrateController`:
     - Constructor initializes `tierIndex = 1` for `'saver'`, `3` for `'crisp'`, and **`2` (`1440px` Balanced) for `'auto'` and `'balanced'`**.
     - `getEffectiveTarget()` returns full `tier.maxDim` without shrinking unzoomed phones by `0.85` (so `auto` delivers true `1440px` at Tier 2 and true `1920px` at Tier 3).
     - `getMaxInFlightFrames()` scales with Bandwidth-Delay Product: `Math.max(16, Math.ceil(fps * Math.max(0.8, (this.latestRttMs + 200) / 1000) * 1.5))`.
     - Extend `AbrTelemetrySample` with optional `delivery?: 'webrtc' | 'ws'` and `pliDelta?: number`.
     - In `evaluate(sample)`:
       - When `sample.delivery === 'webrtc'`: `severeCongestion = (sample.pliDelta ?? 0) >= 3 || (queueDelayMs > 220 && (sample.pliDelta ?? 0) >= 1)`; `mildCongestion = (sample.pliDelta ?? 0) >= 1 || queueDelayMs > 180`.
       - When `sample.delivery !== 'webrtc'` (`'ws'`): `severeCongestion = sample.droppedFramesDelta >= 2 || sample.bufferedBytes > maxBuf || sample.inFlightFrames >= severeInFlight || sample.decodeQueueSize >= 4 || queueDelayMs > 220`; `mildCongestion = sample.droppedFramesDelta >= 1 || sample.bufferedBytes > maxBuf * 0.75 || sample.inFlightFrames >= mildInFlight || sample.decodeQueueSize >= 3 || queueDelayMs > 120` (never penalizing raw static Cloudflare baseline `latestRttMs`!).
       - Auto ramp-up: after `3` clean intervals (`sample.nowMs - this.lastUpgradeAtMs >= 3000 && sample.nowMs - this.lastDowngradeAtMs >= 4000`), increment `this.tierIndex` up to `getMaxAllowedTier()` **without** checking `this.zoom < 1.35 && this.latestRttMs > 90`.
2. In `ScreenStreamManager` (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/screen-stream.ts`):
   - Accept optional `{ getWebrtcConfig?: () => WebrtcConfig }` in `constructor(paths, customFactory, options)`.
   - Extend `ClientStreamMessage` with `preferWebrtc?: boolean`, `'webrtc_answer'`, `'webrtc_ice'`, `'webrtc_fallback'`, `sdp?: string`, `candidate?: Record<string, unknown> | null`, `reason?: string`.
   - When `hello` arrives with `preferWebrtc === true` and `webrtcCfg.enabled !== false` and `clientCodecs.includes('h264')`:
     - Select `format = 'h264'` for the capture backend (universal WebRTC `<video>` codec).
     - Start `WebrtcStreamPeer` (`webrtc-peer.ts`), wire `onKeyframeRequest` to `backend?.requestKeyframe()`, wire trickle `onIceCandidate` to `sendJson({ type: 'webrtc_ice', candidate })`, wire `onStateChange` to `sendJson({ type: 'webrtc_state', state, routeKind })` (and request an immediate keyframe upon `'connected'`, or auto-trigger fallback to `'ws'` upon `'failed'`), and send `webrtc_offer` (`{ type: 'webrtc_offer', sdp, iceServers, fallbackTimeoutMs: webrtcCfg.iceFallbackTimeoutMs }`).
     - Set an `iceFallbackTimer` (`webrtcCfg.iceFallbackTimeoutMs`) on the server side too so if ICE hasn't connected in time, it closes `webrtcPeer` and switches `delivery = 'ws'`.
     - While `delivery === 'webrtc'` (or negotiating WebRTC): feed `STV1_FLAG_CONFIG` `pkt.payload` into `webrtcPeer.updateAvcC(pkt.payload)` and video frames into `webrtcPeer.sendFrame(pkt.payload, isKeyframe, pkt.tsMs)` instead of flooding the TCP WebSocket with duplicate binary frames!
     - On `webrtc_fallback` (or ICE failure/timeout): close `webrtcPeer`, switch `delivery = 'ws'`, send cached `lastConfigPacket.raw` over `ws` immediately, and call `backend?.requestKeyframe()` so `<canvas>` WebCodecs snaps live in `<100 ms`.
     - Include `delivery` (`'webrtc' | 'ws'`) and `routeKind` (`'lan' | 'p2p' | 'turn' | 'proxy'`) in `ready` and `stats` messages, and ensure `sessionRecord.cleanup` always calls `void webrtcPeer?.close()`.
3. In `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/server.ts`:
   - Pass `{ getWebrtcConfig: () => config.webrtc }` when constructing `new ScreenStreamManager(...)`.
   - Add `webrtc: { ...config.webrtc, ...((patch.webrtc as Record<string, unknown> | undefined) ?? {}) },` inside `applyConfigPatch`.
4. Update `/Users/aashu/coding/my-attempts/remote-control/tests/screen-stream.test.ts`:
   - Update existing ABR unit tests for the new `1440px` (`balanced`) Auto start, automatic promotion to `1920px` (`crisp`) even at `zoom = 1.0` and `rttMs = 180`, and updated tier specs (`854` / `1024` / `1440` / `1920`).
   - Add a real end-to-end WebRTC UDP test where a `werift` client `RTCPeerConnection` connects to `/ws/stream` (`preferWebrtc: true`), completes SDP + ICE over localhost UDP, receives RTP H.264 packets emitted from the mock capture backend, triggers an RTCP PLI / keyframe request, and tests `webrtc_fallback` seamlessly switching to `STV1` binary WebSocket frames + clean disconnect teardown.

**Verify:**
```bash
npm -w @steward/host run typecheck && npx vitest run tests/webrtc-rtp.test.ts tests/screen-stream.test.ts
# Expected: typecheck exits 0 and all tests in webrtc-rtp.test.ts and screen-stream.test.ts pass
```

**Out of scope:** Do not modify Swift or React PWA files in this task.

---

## Task 5: Add `--h264-profile` support to `StewardStream.swift` and compile native macOS binaries

**Depends on:** none\
**Files:**
- Modify: `/Users/aashu/coding/my-attempts/remote-control/native/macos/StewardStream.swift` — add optional `h264Profile` (`"main"` | `"baseline"`) CLI flag and `reconfigure` field.

**Steps:**
1. In `/Users/aashu/coding/my-attempts/remote-control/native/macos/StewardStream.swift`:
   - Add `var h264Profile: String = "main"` to `StreamParams` and `let h264Profile: String?` to `StdinCommand`.
   - In `HardwareVideoEncoder`, track `private var h264Profile: String = "main"`, include `h264Profile` changes in `updateConfig` reset checks, and in `ensureSession`:
     - When `codec == "h264"` and `h264Profile == "baseline"`, set `kVTCompressionPropertyKey_ProfileLevel` to `kVTProfileLevel_H264_Baseline_AutoLevel` and `kVTCompressionPropertyKey_H264EntropyMode` to `kVTH264EntropyMode_CAVLC`.
     - Otherwise keep `kVTProfileLevel_H264_Main_AutoLevel` + `kVTH264EntropyMode_CABAC`.
   - Parse `--h264-profile` in `parseArgs()` and handle `cmd.h264Profile` in `applyCommand("reconfigure")`.
2. Compile native macOS binaries via `npm run build:native`.

**Verify:**
```bash
npm run build:native
# Expected: compiles steward-helper, steward-sleep-guard, steward-banner, steward-stream cleanly and prints "Built macOS native binaries"
```

**Out of scope:** Do not modify `StewardHelper.swift` or `StewardApp.swift`.

---

## Task 6: Upgrade mobile PWA `router.ts`, `streamClient.ts`, `LiveView.tsx`, and `LiveViewSheets.tsx`

**Depends on:** Task 1, Task 4\
**Files:**
- Include the existing stream stats reconciler in `packages/pwa/src/stateSync.ts` and its tests in `tests/pwa-render-stability.test.ts` so a delivery or route change reaches the player even when other stats are identical.
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/router.ts` — add `'ws'` to `LiveTransportOption`.
- Modify: `/Users/aashu/coding/my-attempts/remote-control/tests/pwa-url-routing.test.ts` — test `/live/win_42?transport=ws` round-trip.
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/streamClient.ts` — add browser WebRTC `RTCPeerConnection` + `<video>` receiver, trickle ICE, `getStats()` RTT/FPS telemetry, and 4s automatic fallback to WebSocket `<canvas>`.
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/LiveView.tsx` — mount `<video playsInline muted autoPlay>` beside `<canvas>`, remove 6s `'snapshot'` trap, and display `UDP`/`WS` pill status.
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/LiveViewSheets.tsx` — update tier descriptions, show active delivery/route (`UDP · Direct` / `WebSocket`), and expose `WebRTC UDP (Auto)` / `WebSocket TCP` / `Legacy VNC` transport controls.
- Copy from (precedent): `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/LiveView.tsx` & `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/LiveViewSheets.tsx` (obeying `/Users/aashu/coding/my-attempts/remote-control/AGENTS.md` phone-only `375px–430px` layout, `>=44×44px` touch targets, `16px` inputs, and referential/effect stability).

**Steps:**
1. In `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/router.ts`:
   - Change `export type LiveTransportOption = 'adaptive' | 'ws' | 'vnc' | 'snapshot';` and update `parseLiveTransport` to recognize `'ws'`, `'vnc'`, and `'snapshot'` (defaulting to `'adaptive'`).
   - Add `['/live/win_42?transport=ws', '/live/win_42?transport=ws']` to `/Users/aashu/coding/my-attempts/remote-control/tests/pwa-url-routing.test.ts`.
2. In `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/streamClient.ts`:
   - Extend `StreamStats` with `delivery: 'webrtc' | 'ws'` and `routeKind?: 'lan' | 'p2p' | 'turn' | 'proxy'`.
   - Extend `StreamClientOptions` with `video?: HTMLVideoElement | null` and `forceWebSocket?: boolean`.
   - When `!this.forceWebSocket && typeof RTCPeerConnection !== 'undefined' && this.video`:
     - Send `preferWebrtc: true` in `hello` (putting `'h264'` in `codecs`).
     - Handle `webrtc_offer`: create `RTCPeerConnection({ iceServers })`, listen for `ontrack` -> attach `MediaStream` to `this.video.srcObject`, listen for `loadedmetadata` / `resize` / `playing` on `this.video` to update `width`/`height` and fire `onFirstFrame` once, send trickle `webrtc_ice` and `webrtc_answer`, and start `webrtcFallbackTimer` (`fallbackTimeoutMs ?? 4000`).
     - Handle `webrtc_ice` (queuing remote ICE candidates until `remoteDescription` is set!) and `webrtc_state`.
     - Poll `pc.getStats()` every `1500 ms` while WebRTC is connected to read inbound-rtp `bytesReceived`/`framesPerSecond`/`framesDropped` and candidate-pair `currentRoundTripTime`, updating `StreamStats` (skipping `onStats` callback if values haven't meaningfully changed) and sending lightweight `pong`/telemetry if needed.
     - On ICE `'failed'` or `webrtcFallbackTimer` expiry before connection: close `RTCPeerConnection`, detach `this.video.srcObject`, set `delivery = 'ws'`, and send `{ type: 'webrtc_fallback', reason }` over `/ws/stream`.
   - Ensure `cleanupSocket()` and `destroy()` always close `RTCPeerConnection`, clear `webrtcFallbackTimer` and `webrtcStatsTimer`, and clear `video.srcObject = null`.
3. In `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/LiveView.tsx`:
   - Add `videoRef = useRef<HTMLVideoElement | null>(null)` and pass `video: videoRef.current` + `forceWebSocket: transport === 'ws'` to `AdaptiveStreamClient` when `transport === 'adaptive' || transport === 'ws'`.
   - Keep `useEffect` dependencies strictly primitive (`[transport]` for client lifecycle, `[transport, activeWindowId]` for target switch, `[transport, qualityPref]` for quality, `[transport, scale]` for zoom) per `AGENTS.md` Rule 2.1!
   - Replace the 6s unconditional `setTransport('snapshot')` watchdog with a `12000 ms` emergency guard that triggers `'snapshot'` **only** when `!receivedFirst && hasExplicitBackendError`.
   - Render `<video ref={videoRef} playsInline muted autoPlay className={...} />` right beside `<canvas ref={canvasRef} ... />`, showing `<video>` when `(transport === 'adaptive' || transport === 'ws') && hasFirstFrame && stats.delivery === 'webrtc'` and `<canvas>` when `stats.delivery === 'ws'`.
   - Update `pillLabel` to prefix `UDP` when `stats.delivery === 'webrtc'` (`UDP · H.264 · 3.4M`) and `WS` when `transport === 'ws'` (`WS · ${codecLabel} · ...`).
4. In `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/LiveViewSheets.tsx`:
   - Update `QUALITY_OPTIONS` subtitles to match the new crisp tiers (`1024px` Data Saver, `1440px` Balanced, `1920px` Crisp Text HD, and `Auto` starting at `1440px → 1920px`).
   - Show delivery badge (`UDP Direct` / `UDP P2P` / `UDP TURN` / `WebSocket`) under Latency/Bandwidth diagnostics.
   - Update Transport Engine selector (`min-h-[48px]` `>=44×44px` touch buttons, 3 stacked or 3-col mobile cards fitting `375px` width with zero overflow and zero desktop `md:`/`lg:` classes) for `WebRTC UDP` (`'adaptive'`), `WebSocket` (`'ws'`), and `Legacy VNC` (`'vnc'`).

**Verify:**
```bash
npm -w @steward/pwa run typecheck && npm -w @steward/pwa run build && npx vitest run tests/pwa-url-routing.test.ts
# Expected: PWA typecheck, Vite production build, and pwa-url-routing tests all exit 0
```

**Out of scope:** Do not add desktop breakpoints, `window.confirm`/`window.prompt`, or full-object `useEffect` dependencies.

---

## Task 7: Run full workspace verification, `esbuild` bundle check, and live `Steward Dev.app` build

**Depends on:** Task 4, Task 5, Task 6\
**Files:**
- Modify: `/Users/aashu/coding/my-attempts/remote-control/.plans/2026-12-24-webrtc-live-view.md` — check off completed tasks in Progress.

**Steps:**
1. Run full workspace build & typecheck (`npm run build && npm run typecheck`).
2. Run the full test suite (`npm test`) and confirm 100% pass rate including `webrtc-rtp.test.ts` and `screen-stream.test.ts`.
3. Rebuild and relaunch the local isolated `/Applications/Steward Dev.app` (`./run.sh`) to verify `esbuild` bundles `werift` into `Steward Dev.app/Contents/Resources/runtime/host.mjs` with zero missing native bindings and port `8444` comes back healthy.
4. Check `git status` to ensure no stray temporary files were left in the repo (and do NOT commit without user permission).

**Verify:**
```bash
npm run typecheck && npm test && ./run.sh
# Expected: typecheck exits 0, all vitest test files pass, and ./run.sh builds, signs, and launches Steward Dev on port 8444
```

**Out of scope:** Do not run `git commit` or `git push` unless explicitly instructed by the user.
