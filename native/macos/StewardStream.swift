import AppKit
import CoreGraphics
import CoreImage
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import ScreenCaptureKit
import VideoToolbox

// MARK: - Wire Protocol (STV1)
// 24-byte big-endian header + payload:
// [0..3]   uint32 magic = 0x53545631 ("STV1")
// [4]      uint8  flags (bit0=keyframe, bit1=codec config avcC/hvcC, bit2=jpeg, bit3=hevc)
// [5]      uint8  tier  (0=ultra_low, 1=low, 2=balanced, 3=crisp)
// [6..7]   uint16 width
// [8..9]   uint16 height
// [10..11] uint16 fps
// [12..15] uint32 seq
// [16..19] uint32 tsMs
// [20..23] uint32 payloadLength

let STV1_MAGIC: UInt32 = 0x53545631
let FLAG_KEYFRAME: UInt8 = 0x01
let FLAG_CONFIG: UInt8 = 0x02
let FLAG_JPEG: UInt8 = 0x04
let FLAG_HEVC: UInt8 = 0x08

private let stdoutQueue = DispatchQueue(label: "com.steward.stream.stdout", qos: .userInteractive)
private let startTimeNs = DispatchTime.now().uptimeNanoseconds

func monotonicMs() -> UInt32 {
    let elapsedNs = DispatchTime.now().uptimeNanoseconds &- startTimeNs
    return UInt32(truncatingIfNeeded: elapsedNs / 1_000_000)
}

func emitStderrJson(_ dict: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
       var str = String(data: data, encoding: .utf8) {
        str.append("\n")
        str.withCString { ptr in
            _ = write(STDERR_FILENO, ptr, strlen(ptr))
        }
    }
}

private func writeAll(_ fd: Int32, _ base: UnsafeRawPointer, _ count: Int) -> Bool {
    var written = 0
    while written < count {
        let n = Darwin.write(fd, base.advanced(by: written), count - written)
        if n > 0 {
            written += n
        } else if n == -1 && errno == EINTR {
            continue
        } else {
            return false
        }
    }
    return true
}

func sendPacket(
    flags: UInt8,
    tier: UInt8,
    width: UInt16,
    height: UInt16,
    fps: UInt16,
    seq: UInt32,
    tsMs: UInt32,
    payload: Data
) {
    var header = [UInt8](repeating: 0, count: 24)
    var m = STV1_MAGIC.bigEndian
    var w = width.bigEndian
    var h = height.bigEndian
    var f = fps.bigEndian
    var s = seq.bigEndian
    var t = tsMs.bigEndian
    var len = UInt32(payload.count).bigEndian

    withUnsafeBytes(of: &m) { header.replaceSubrange(0..<4, with: $0) }
    header[4] = flags
    header[5] = tier
    withUnsafeBytes(of: &w) { header.replaceSubrange(6..<8, with: $0) }
    withUnsafeBytes(of: &h) { header.replaceSubrange(8..<10, with: $0) }
    withUnsafeBytes(of: &f) { header.replaceSubrange(10..<12, with: $0) }
    withUnsafeBytes(of: &s) { header.replaceSubrange(12..<16, with: $0) }
    withUnsafeBytes(of: &t) { header.replaceSubrange(16..<20, with: $0) }
    withUnsafeBytes(of: &len) { header.replaceSubrange(20..<24, with: $0) }

    stdoutQueue.sync {
        let okHeader = header.withUnsafeBytes { buf -> Bool in
            guard let base = buf.baseAddress else { return false }
            return writeAll(STDOUT_FILENO, base, 24)
        }
        if !okHeader {
            exit(0)
        }
        if !payload.isEmpty {
            let okPayload = payload.withUnsafeBytes { buf -> Bool in
                guard let base = buf.baseAddress else { return false }
                return writeAll(STDOUT_FILENO, base, payload.count)
            }
            if !okPayload {
                exit(0)
            }
        }
    }
}

// MARK: - Stream Configuration

struct StreamParams {
    var format: String = "hevc" // "hevc" | "h264" | "jpeg"
    var windowId: UInt32? = nil
    var maxDim: Int = 854
    var fps: Int = 12
    var bitrate: Int = 180_000
    var tier: UInt8 = 1
    var jpegQuality: Double = 0.56
}

struct StdinCommand: Decodable {
    let cmd: String
    let maxDim: Int?
    let fps: Int?
    let bitrate: Int?
    let tier: Int?
    let jpegQuality: Double?
    let windowId: String?
    let format: String?
}

func parseWindowNumber(_ raw: String?) -> UInt32? {
    guard let raw = raw, !raw.isEmpty else { return nil }
    if raw.hasPrefix("mac-"), let n = UInt32(raw.dropFirst(4)) {
        return n
    }
    return UInt32(raw)
}

func computeEvenDimensions(srcW: Int, srcH: Int, maxDim: Int) -> (Int, Int) {
    let safeW = max(64, srcW)
    let safeH = max(64, srcH)
    let clampedMax = max(320, min(2560, maxDim))
    let longest = max(safeW, safeH)
    let scale = longest > clampedMax ? Double(clampedMax) / Double(longest) : 1.0
    var outW = Int((Double(safeW) * scale).rounded())
    var outH = Int((Double(safeH) * scale).rounded())
    outW = max(64, outW & ~1)
    outH = max(64, outH & ~1)
    return (outW, outH)
}

// MARK: - Ultra-Fast NV12 Luma Change Detector (~40µs per frame)
// Google Meet "detail" screencast motion classification:
// - 0 changed cells: identical screen -> 0 kbps (skip!)
// - <= 6 cells (<0.8%): blinking cursor / spinner / clock -> cap at 3 fps
// - <= 60 cells (<8%): typing / small UI update -> cap at 10 fps
// - > 60 cells (>8%): scrolling / window switch -> instant full tier fps!

enum MotionLevel {
    case identical
    case micro
    case medium
    case high
}

final class LumaChangeDetector {
    private let cols = 32
    private let rows = 24
    private var prevSig: [UInt8] = []
    private var prevW = 0
    private var prevH = 0

    func reset() {
        prevSig.removeAll(keepingCapacity: true)
        prevW = 0
        prevH = 0
    }

    func inspect(pixelBuffer: CVPixelBuffer, commit: Bool) -> MotionLevel {
        let w = CVPixelBufferGetWidthOfPlane(pixelBuffer, 0)
        let h = CVPixelBufferGetHeightOfPlane(pixelBuffer, 0)
        guard w >= 32, h >= 24 else { return .high }

        let total = cols * rows
        var cur = [UInt8](repeating: 0, count: total)

        CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }

        guard let base = CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 0) else {
            return .high
        }
        let stride = CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 0)
        let ptr = base.assumingMemoryBound(to: UInt8.self)

        var idx = 0
        for r in 0..<rows {
            let y = (r * h) / rows + (h / (rows * 2))
            let rowPtr = ptr.advanced(by: min(h - 1, y) * stride)
            for c in 0..<cols {
                let x = (c * w) / cols + (w / (cols * 2))
                cur[idx] = rowPtr[min(w - 1, x)]
                idx += 1
            }
        }

        if prevSig.count != total || prevW != w || prevH != h {
            if commit {
                prevSig = cur
                prevW = w
                prevH = h
            }
            return .high
        }

        var changedCells = 0
        for i in 0..<total {
            let diff = cur[i] > prevSig[i] ? (cur[i] - prevSig[i]) : (prevSig[i] - cur[i])
            if diff > 3 {
                changedCells += 1
            }
        }

        if commit {
            prevSig = cur
            prevW = w
            prevH = h
        }

        if changedCells == 0 { return .identical }
        if changedCells <= 6 { return .micro }
        if changedCells <= 60 { return .medium }
        return .high
    }
}

// MARK: - Hardware HEVC / H.264 Encoder (Apple VideoToolbox)

final class HardwareVideoEncoder {
    private var session: VTCompressionSession?
    private var codec: String = "hevc" // "hevc" | "h264"
    private var width: Int = 0
    private var height: Int = 0
    private var fps: Int = 12
    private var bitrate: Int = 180_000
    private var tier: UInt8 = 1
    private var seq: UInt32 = 0
    private var forceKeyframePending: Bool = true
    private var sentConfigForSession: Bool = false

    deinit {
        invalidate()
    }

    func invalidate() {
        if let s = session {
            VTCompressionSessionInvalidate(s)
            session = nil
        }
        width = 0
        height = 0
        sentConfigForSession = false
    }

    func requestKeyframe() {
        forceKeyframePending = true
    }

    func updateConfig(codec: String, fps: Int, bitrate: Int, tier: UInt8) {
        let normalizedCodec = (codec == "hevc") ? "hevc" : "h264"
        let clampedFps = max(1, min(60, fps))
        let clampedBitrate = max(60_000, min(12_000_000, bitrate))
        let needsReset = normalizedCodec != self.codec || clampedBitrate != self.bitrate || tier != self.tier
        self.codec = normalizedCodec
        self.fps = clampedFps
        self.bitrate = clampedBitrate
        self.tier = tier
        if needsReset {
            // Recreate VTCompressionSession on codec/bitrate/tier change so Apple VideoToolbox
            // resets VBV/QP state immediately and emits a clean config + IDR keyframe at the new quality.
            invalidate()
            forceKeyframePending = true
            return
        }
        guard let s = session else { return }
        applyRateProperties(s)
    }

    private func applyRateProperties(_ s: VTCompressionSession) {
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: NSNumber(value: fps))
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: bitrate))
        // Allow 2.5x 1-second burst headroom so static/detailed screen-text IDR keyframes are razor-sharp
        // instead of getting crushed to low-QP mush, while AverageBitRate governs sustained motion bandwidth.
        let maxBytesPerSec = max(32_000, Int(Double(bitrate) * 2.5 / 8.0))
        let limits: [NSNumber] = [NSNumber(value: maxBytesPerSec), NSNumber(value: 1.0)]
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_DataRateLimits, value: limits as CFArray)
        // Long screen-share GOP (60s): avoids periodic keyframe bandwidth spikes; relies on instant PLI when needed
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: NSNumber(value: max(fps * 60, 600)))
    }

    private func ensureSession(w: Int, h: Int) -> Bool {
        if let _ = session, width == w, height == h {
            return true
        }
        invalidate()

        var newSession: VTCompressionSession?
        let encoderSpec: [CFString: Any] = [
            kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder: kCFBooleanTrue!
        ]

        let isHevc = (codec == "hevc")
        let codecType: CMVideoCodecType = isHevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264
        let refcon = Unmanaged.passUnretained(self).toOpaque()
        var status = VTCompressionSessionCreate(
            allocator: kCFAllocatorDefault,
            width: Int32(w),
            height: Int32(h),
            codecType: codecType,
            encoderSpecification: encoderSpec as CFDictionary,
            imageBufferAttributes: nil,
            compressedDataAllocator: nil,
            outputCallback: videoOutputCallback,
            refcon: refcon,
            compressionSessionOut: &newSession
        )

        // If HEVC hardware session somehow fails, transparently fall back to H.264
        if (status != noErr || newSession == nil) && isHevc {
            codec = "h264"
            status = VTCompressionSessionCreate(
                allocator: kCFAllocatorDefault,
                width: Int32(w),
                height: Int32(h),
                codecType: kCMVideoCodecType_H264,
                encoderSpecification: encoderSpec as CFDictionary,
                imageBufferAttributes: nil,
                compressedDataAllocator: nil,
                outputCallback: videoOutputCallback,
                refcon: refcon,
                compressionSessionOut: &newSession
            )
        }

        guard status == noErr, let s = newSession else {
            emitStderrJson(["event": "encoder_error", "status": Int(status)])
            return false
        }

        // Google Meet ultra-low latency screen-content encoder settings
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: NSNumber(value: 60.0))
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_MaxFrameDelayCount, value: NSNumber(value: 1))
        if codec == "hevc" {
            VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_HEVC_Main_AutoLevel)
        } else {
            VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_Main_AutoLevel)
            VTSessionSetProperty(s, key: kVTCompressionPropertyKey_H264EntropyMode, value: kVTH264EntropyMode_CABAC)
        }
        applyRateProperties(s)
        VTCompressionSessionPrepareToEncodeFrames(s)

        self.session = s
        self.width = w
        self.height = h
        self.forceKeyframePending = true
        self.sentConfigForSession = false
        return true
    }

    func encode(pixelBuffer: CVPixelBuffer, pts: CMTime) {
        let w = CVPixelBufferGetWidth(pixelBuffer)
        let h = CVPixelBufferGetHeight(pixelBuffer)
        guard w >= 64, h >= 64 else { return }
        guard ensureSession(w: w, h: h), let s = session else { return }

        var frameProps: CFDictionary? = nil
        if forceKeyframePending {
            forceKeyframePending = false
            frameProps = [kVTEncodeFrameOptionKey_ForceKeyFrame: kCFBooleanTrue!] as CFDictionary
        }

        let duration = CMTime(value: 1, timescale: CMTimeScale(max(1, fps)))
        var infoFlags = VTEncodeInfoFlags()
        let status = VTCompressionSessionEncodeFrame(
            s,
            imageBuffer: pixelBuffer,
            presentationTimeStamp: pts,
            duration: duration,
            frameProperties: frameProps,
            sourceFrameRefcon: nil,
            infoFlagsOut: &infoFlags
        )
        if status != noErr {
            forceKeyframePending = true
        }
    }

    fileprivate func handleEncodedSample(_ sampleBuffer: CMSampleBuffer) {
        guard CMSampleBufferDataIsReady(sampleBuffer) else { return }

        var isKeyframe = true
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[CFString: Any]],
           let first = attachments.first,
           let notSync = first[kCMSampleAttachmentKey_NotSync] as? Bool {
            isKeyframe = !notSync
        }

        let tsMs = monotonicMs()
        let outW = UInt16(clamping: width)
        let outH = UInt16(clamping: height)
        let outFps = UInt16(clamping: fps)
        let isHevc = (codec == "hevc")
        let codecFlag: UInt8 = isHevc ? FLAG_HEVC : 0

        // Emit ISO/IEC 14496-15 hvcC or avcC config atom before every keyframe (or first frame of session)
        if (isKeyframe || !sentConfigForSession), let fmtDesc = CMSampleBufferGetFormatDescription(sampleBuffer) {
            let cfgData = isHevc ? extractConfigAtom(from: fmtDesc, atomKey: "hvcC") : (extractConfigAtom(from: fmtDesc, atomKey: "avcC") ?? buildAvcC(from: fmtDesc))
            if let cfg = cfgData {
                sentConfigForSession = true
                seq &+= 1
                sendPacket(
                    flags: FLAG_CONFIG | codecFlag,
                    tier: tier,
                    width: outW,
                    height: outH,
                    fps: outFps,
                    seq: seq,
                    tsMs: tsMs,
                    payload: cfg
                )
            }
        }

        guard let blockBuffer = CMSampleBufferGetDataBuffer(sampleBuffer) else { return }
        let totalLen = CMBlockBufferGetDataLength(blockBuffer)
        guard totalLen > 0 else { return }

        var payload = Data(count: totalLen)
        let copyStatus = payload.withUnsafeMutableBytes { ptr -> OSStatus in
            guard let base = ptr.baseAddress else { return -1 }
            return CMBlockBufferCopyDataBytes(blockBuffer, atOffset: 0, dataLength: totalLen, destination: base)
        }
        guard copyStatus == kCMBlockBufferNoErr else { return }

        seq &+= 1
        sendPacket(
            flags: (isKeyframe ? FLAG_KEYFRAME : 0) | codecFlag,
            tier: tier,
            width: outW,
            height: outH,
            fps: outFps,
            seq: seq,
            tsMs: tsMs,
            payload: payload
        )
    }

    private func extractConfigAtom(from formatDesc: CMFormatDescription, atomKey: String) -> Data? {
        guard let extensions = CMFormatDescriptionGetExtensions(formatDesc) as? [String: Any],
              let atoms = extensions[kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms as String] as? [String: Any],
              let atomData = atoms[atomKey] as? Data,
              !atomData.isEmpty else {
            return nil
        }
        return atomData
    }

    private func buildAvcC(from formatDesc: CMFormatDescription) -> Data? {
        var spsPtr: UnsafePointer<UInt8>?
        var spsSize: Int = 0
        var ppsPtr: UnsafePointer<UInt8>?
        var ppsSize: Int = 0
        var paramCount: Int = 0
        var nalHeaderLen: Int32 = 4

        let spsStatus = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
            formatDesc,
            parameterSetIndex: 0,
            parameterSetPointerOut: &spsPtr,
            parameterSetSizeOut: &spsSize,
            parameterSetCountOut: &paramCount,
            nalUnitHeaderLengthOut: &nalHeaderLen
        )
        let ppsStatus = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
            formatDesc,
            parameterSetIndex: 1,
            parameterSetPointerOut: &ppsPtr,
            parameterSetSizeOut: &ppsSize,
            parameterSetCountOut: nil,
            nalUnitHeaderLengthOut: nil
        )
        guard spsStatus == noErr, ppsStatus == noErr,
              let sps = spsPtr, spsSize >= 4,
              let pps = ppsPtr, ppsSize >= 1 else {
            return nil
        }

        var avcC = Data()
        avcC.append(1)
        avcC.append(sps[1])
        avcC.append(sps[2])
        avcC.append(sps[3])
        avcC.append(0xFF)
        avcC.append(0xE1)
        avcC.append(UInt8((spsSize >> 8) & 0xFF))
        avcC.append(UInt8(spsSize & 0xFF))
        avcC.append(sps, count: spsSize)
        avcC.append(1)
        avcC.append(UInt8((ppsSize >> 8) & 0xFF))
        avcC.append(UInt8(ppsSize & 0xFF))
        avcC.append(pps, count: ppsSize)
        return avcC
    }
}

private let videoOutputCallback: VTCompressionOutputCallback = { refcon, _, status, infoFlags, sampleBuffer in
    guard status == noErr,
          !infoFlags.contains(.frameDropped),
          let sampleBuffer = sampleBuffer,
          let refcon = refcon else {
        return
    }
    let encoder = Unmanaged<HardwareVideoEncoder>.fromOpaque(refcon).takeUnretainedValue()
    encoder.handleEncodedSample(sampleBuffer)
}

// MARK: - ScreenCaptureKit Stream Controller

@available(macOS 12.3, *)
final class StewardScreenStreamer: NSObject, SCStreamOutput, SCStreamDelegate {
    private var params: StreamParams
    private var stream: SCStream?
    private let encoder = HardwareVideoEncoder()
    private let changeDetector = LumaChangeDetector()
    private let ciContext = CIContext(options: [.useSoftwareRenderer: false])
    private let colorSpace = CGColorSpaceCreateDeviceRGB()
    private let captureQueue = DispatchQueue(label: "com.steward.stream.capture", qos: .userInteractive)
    private let stateLock = NSLock()

    private var sourceW: Int = 1440
    private var sourceH: Int = 900
    private var paused: Bool = false
    private var jpegSeq: UInt32 = 0
    private var forceNextFrame: Bool = true
    private var lastFrameSentMs: UInt32 = 0
    private var lastHighMotionMs: UInt32 = 0
    private var pendingRefinement: Bool = false
    private var refinementWorkItem: DispatchWorkItem? = nil
    private var isRestarting: Bool = false
    private var reconfigureGeneration: UInt64 = 0
    private var lastPixelBuffer: CVPixelBuffer? = nil

    init(params: StreamParams) {
        self.params = params
        super.init()
    }

    private func withStateLock<T>(_ body: () -> T) -> T {
        stateLock.lock()
        defer { stateLock.unlock() }
        return body()
    }

    private func markKeyframeForced() {
        withStateLock {
            changeDetector.reset()
            forceNextFrame = true
        }
        captureQueue.async { [weak self] in
            self?.encoder.requestKeyframe()
        }
    }

    private func clearRestarting() {
        withStateLock {
            isRestarting = false
        }
    }

    func start() async {
        do {
            try await startCapture()
        } catch {
            emitStderrJson([
                "event": "error",
                "code": "capture_start_failed",
                "message": error.localizedDescription
            ])
            exit(2)
        }
    }

    private func resolveFilterAndSize() async throws -> (SCContentFilter, Int, Int, String) {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)

        if let targetWinId = params.windowId {
            if let win = content.windows.first(where: { $0.windowID == targetWinId }) {
                let scale = NSScreen.main?.backingScaleFactor ?? 2.0
                let w = max(128, Int((Double(win.frame.width) * Double(scale)).rounded()))
                let h = max(128, Int((Double(win.frame.height) * Double(scale)).rounded()))
                return (SCContentFilter(desktopIndependentWindow: win), w, h, "window:\(targetWinId)")
            }
        }

        guard let display = content.displays.first else {
            throw NSError(domain: "StewardStream", code: 1, userInfo: [NSLocalizedDescriptionKey: "No active display found"])
        }
        let scale = NSScreen.main?.backingScaleFactor ?? 2.0
        let w = max(320, Int((Double(display.width) * Double(scale)).rounded()))
        let h = max(240, Int((Double(display.height) * Double(scale)).rounded()))
        return (SCContentFilter(display: display, excludingWindows: []), w, h, "display:\(display.displayID)")
    }

    private func buildStreamConfig(srcW: Int, srcH: Int, maxDim: Int, fps: Int) -> SCStreamConfiguration {
        let (outW, outH) = computeEvenDimensions(srcW: srcW, srcH: srcH, maxDim: maxDim)
        let cfg = SCStreamConfiguration()
        cfg.width = outW
        cfg.height = outH
        cfg.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(max(1, fps)))
        cfg.queueDepth = 2
        cfg.showsCursor = true
        cfg.scalesToFit = true
        if #available(macOS 13.0, *) {
            cfg.capturesAudio = false
        }
        return cfg
    }

    private func startCapture() async throws {
        if let existing = stream {
            try? await existing.stopCapture()
            stream = nil
        }

        let (filter, srcW, srcH, targetDesc) = try await resolveFilterAndSize()
        let snap = withStateLock { () -> StreamParams in
            self.sourceW = srcW
            self.sourceH = srcH
            changeDetector.reset()
            forceNextFrame = true
            return params
        }

        let cfg = buildStreamConfig(srcW: srcW, srcH: srcH, maxDim: snap.maxDim, fps: snap.fps)
        captureQueue.sync {
            if snap.format != "jpeg" {
                encoder.updateConfig(codec: snap.format, fps: snap.fps, bitrate: snap.bitrate, tier: snap.tier)
                encoder.requestKeyframe()
            }
        }

        let newStream = SCStream(filter: filter, configuration: cfg, delegate: self)
        try newStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: captureQueue)
        try await newStream.startCapture()
        self.stream = newStream

        emitStderrJson([
            "event": "started",
            "format": params.format,
            "target": targetDesc,
            "width": cfg.width,
            "height": cfg.height,
            "fps": params.fps,
            "bitrate": params.bitrate
        ])
    }

    func applyCommand(_ cmd: StdinCommand) {
        switch cmd.cmd {
        case "stop":
            Task {
                if let s = self.stream {
                    try? await s.stopCapture()
                }
                self.captureQueue.sync {
                    self.encoder.invalidate()
                }
                exit(0)
            }

        case "keyframe":
            let (cached, isPaused) = withStateLock { () -> (CVPixelBuffer?, Bool) in
                forceNextFrame = true
                return (lastPixelBuffer, paused)
            }
            captureQueue.async { [weak self] in
                guard let self = self else { return }
                self.encoder.requestKeyframe()
                if !isPaused, let pb = cached {
                    self.encodeNow(pixelBuffer: pb, pts: CMTime(value: Int64(monotonicMs()), timescale: 1000))
                }
            }

        case "pause":
            withStateLock {
                paused = true
                refinementWorkItem?.cancel()
                refinementWorkItem = nil
            }

        case "resume":
            let cached = withStateLock { () -> CVPixelBuffer? in
                paused = false
                changeDetector.reset()
                forceNextFrame = true
                return lastPixelBuffer
            }
            captureQueue.async { [weak self] in
                guard let self = self else { return }
                self.encoder.requestKeyframe()
                if let pb = cached {
                    self.encodeNow(pixelBuffer: pb, pts: CMTime(value: Int64(monotonicMs()), timescale: 1000))
                }
            }

        case "reconfigure":
            let (dimChanged, fpsChanged, encoderChanged, curSrcW, curSrcH, snap, gen, cachedPb, isPaused) = withStateLock {
                () -> (Bool, Bool, Bool, Int, Int, StreamParams, UInt64, CVPixelBuffer?, Bool) in
                let prevMaxDim = params.maxDim
                let prevFps = params.fps
                let prevBitrate = params.bitrate
                let prevTier = params.tier
                let prevJpegQuality = params.jpegQuality
                let prevFormat = params.format
                if let md = cmd.maxDim { params.maxDim = max(320, min(2560, md)) }
                if let f = cmd.fps { params.fps = max(1, min(30, f)) }
                if let br = cmd.bitrate { params.bitrate = max(60_000, min(12_000_000, br)) }
                if let t = cmd.tier { params.tier = UInt8(clamping: t) }
                if let jq = cmd.jpegQuality { params.jpegQuality = max(0.25, min(0.95, jq)) }
                if let fmt = cmd.format, (fmt == "hevc" || fmt == "h264" || fmt == "jpeg") {
                    params.format = fmt
                }
                let dChanged = params.maxDim != prevMaxDim
                let fChanged = params.fps != prevFps
                let eChanged =
                    params.bitrate != prevBitrate ||
                    params.tier != prevTier ||
                    params.jpegQuality != prevJpegQuality ||
                    params.format != prevFormat
                reconfigureGeneration &+= 1
                changeDetector.reset()
                forceNextFrame = true
                return (dChanged, fChanged, eChanged, sourceW, sourceH, params, reconfigureGeneration, lastPixelBuffer, paused)
            }

            let (outW, outH) = computeEvenDimensions(srcW: curSrcW, srcH: curSrcH, maxDim: snap.maxDim)
            emitStderrJson([
                "event": "reconfigured",
                "format": snap.format,
                "width": outW,
                "height": outH,
                "fps": snap.fps,
                "bitrate": snap.bitrate,
                "tier": Int(snap.tier)
            ])

            captureQueue.async { [weak self] in
                guard let self = self else { return }
                if snap.format != "jpeg" {
                    self.encoder.updateConfig(codec: snap.format, fps: snap.fps, bitrate: snap.bitrate, tier: snap.tier)
                    self.encoder.requestKeyframe()
                }
                // If resolution didn't change, SCStream may not emit a new sampleBuffer on a static screen,
                // so immediately re-encode the cached buffer at the new bitrate/quality.
                if !dimChanged, !isPaused, (fpsChanged || encoderChanged), let pb = cachedPb {
                    self.encodeNow(pixelBuffer: pb, pts: CMTime(value: Int64(monotonicMs()), timescale: 1000))
                }
            }

            if (dimChanged || fpsChanged), let s = stream {
                let cfg = buildStreamConfig(srcW: curSrcW, srcH: curSrcH, maxDim: snap.maxDim, fps: snap.fps)
                Task {
                    try? await s.updateConfiguration(cfg)
                    self.markKeyframeForced()
                    // Safety net: on some static windows, SCStream.updateConfiguration may not push a new
                    // frame immediately when dimensions change. If no frame arrived within 400ms, restart capture.
                    if dimChanged {
                        try? await Task.sleep(nanoseconds: 400_000_000)
                        let stillWaiting = self.withStateLock { () -> Bool in
                            !self.paused && self.forceNextFrame && self.reconfigureGeneration == gen && !self.isRestarting
                        }
                        if stillWaiting {
                            let canRestart = self.withStateLock { () -> Bool in
                                if self.isRestarting { return false }
                                self.isRestarting = true
                                return true
                            }
                            if canRestart {
                                defer { self.clearRestarting() }
                                try? await self.startCapture()
                            }
                        }
                    }
                }
            }

        case "target":
            let newWinId = parseWindowNumber(cmd.windowId)
            let (shouldRestart, sameTargetCached, isPaused) = withStateLock { () -> (Bool, CVPixelBuffer?, Bool) in
                if newWinId == params.windowId {
                    changeDetector.reset()
                    forceNextFrame = true
                    return (false, lastPixelBuffer, paused)
                }
                params.windowId = newWinId
                if isRestarting { return (false, nil, paused) }
                isRestarting = true
                return (true, nil, paused)
            }
            if !shouldRestart {
                captureQueue.async { [weak self] in
                    guard let self = self else { return }
                    self.encoder.requestKeyframe()
                    if !isPaused, let pb = sameTargetCached {
                        self.encodeNow(pixelBuffer: pb, pts: CMTime(value: Int64(monotonicMs()), timescale: 1000))
                    }
                }
                return
            }

            Task {
                defer { self.clearRestarting() }
                do {
                    try await self.startCapture()
                } catch {
                    emitStderrJson(["event": "target_switch_error", "message": error.localizedDescription])
                }
            }

        default:
            break
        }
    }

    // Schedules ONE crisp-on-stop refinement frame ~300ms after high motion (e.g. scrolling) stops,
    // so text becomes razor-sharp right as the user starts reading — then 0 kbps!
    private func scheduleCrispRefinement() {
        refinementWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            let (shouldRefine, pb) = self.withStateLock { () -> (Bool, CVPixelBuffer?) in
                guard !self.paused, self.pendingRefinement, let buf = self.lastPixelBuffer else {
                    return (false, nil)
                }
                self.pendingRefinement = false
                return (true, buf)
            }
            if shouldRefine, let pb = pb {
                self.encoder.requestKeyframe()
                self.encodeNow(pixelBuffer: pb, pts: CMTime(value: Int64(monotonicMs()), timescale: 1000))
            }
        }
        refinementWorkItem = item
        captureQueue.asyncAfter(deadline: .now() + .milliseconds(320), execute: item)
    }

    // MARK: SCStreamOutput

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, CMSampleBufferIsValid(sampleBuffer) else { return }

        guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let first = attachments.first,
              let rawStatus = first[.status] as? Int,
              let status = SCFrameStatus(rawValue: rawStatus),
              status == .complete else {
            return
        }

        let (isPaused, maxFps, mustForce) = withStateLock {
            (paused, params.fps, forceNextFrame)
        }
        if isPaused { return }

        // Fast-path OS dirty-rect skip for static screens (0 kbps!)
        if let dirtyRects = first[.dirtyRects] as? [Any], dirtyRects.isEmpty, !mustForce {
            return
        }

        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }

        let nowMs = monotonicMs()
        let elapsedMs = lastFrameSentMs > 0 ? (nowMs &- lastFrameSentMs) : UInt32.max

        // Content-aware motion classification (Google Meet "detail" screencast gearshift)
        if !mustForce {
            let motion = changeDetector.inspect(pixelBuffer: pixelBuffer, commit: false)
            switch motion {
            case .identical:
                // Zero real pixel change (spurious OS redraw / overlay hover) -> 0 bytes sent!
                return
            case .micro:
                // Blinking cursor / spinner / clock tick (<0.8% screen): cap at ~3 fps (330ms)
                if elapsedMs < 330 { return }
            case .medium:
                // Typing / small terminal update (<8% screen): cap at min(maxFps, 10 fps)
                let medFps = max(1, min(maxFps, 10))
                let medMinMs = UInt32(max(16, (1000 / medFps) - 6))
                if elapsedMs < medMinMs { return }
            case .high:
                // Active scroll / window switch: burst immediately at full tier fps!
                let hiMinMs = UInt32(max(12, (1000 / max(1, maxFps)) - 6))
                if elapsedMs < hiMinMs { return }
                withStateLock {
                    lastHighMotionMs = nowMs
                    pendingRefinement = true
                }
                scheduleCrispRefinement()
            }
        }

        // Commit luma signature for this actually-encoded frame
        _ = changeDetector.inspect(pixelBuffer: pixelBuffer, commit: true)
        lastFrameSentMs = nowMs

        withStateLock {
            if mustForce { forceNextFrame = false }
            lastPixelBuffer = pixelBuffer
        }

        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        encodeNow(pixelBuffer: pixelBuffer, pts: pts)
    }

    private func encodeNow(pixelBuffer: CVPixelBuffer, pts: CMTime) {
        let (format, tier, fps, jpegQuality) = withStateLock {
            (params.format, params.tier, params.fps, params.jpegQuality)
        }

        let nowMs = monotonicMs()
        if format == "jpeg" {
            let ciImage = CIImage(cvPixelBuffer: pixelBuffer)
            let opts: [CIImageRepresentationOption: Any] = [
                CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): jpegQuality
            ]
            guard let jpegData = ciContext.jpegRepresentation(of: ciImage, colorSpace: colorSpace, options: opts) else {
                return
            }
            jpegSeq &+= 1
            sendPacket(
                flags: FLAG_KEYFRAME | FLAG_JPEG,
                tier: tier,
                width: UInt16(clamping: CVPixelBufferGetWidth(pixelBuffer)),
                height: UInt16(clamping: CVPixelBufferGetHeight(pixelBuffer)),
                fps: UInt16(clamping: fps),
                seq: jpegSeq,
                tsMs: nowMs,
                payload: jpegData
            )
        } else {
            encoder.encode(pixelBuffer: pixelBuffer, pts: pts)
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        emitStderrJson([
            "event": "stream_stopped",
            "message": error.localizedDescription
        ])
        let hadWindow = withStateLock { () -> Bool in
            let had = params.windowId != nil
            if had { params.windowId = nil }
            return had
        }

        if hadWindow {
            Task {
                try? await self.startCapture()
            }
        } else {
            exit(1)
        }
    }
}

// MARK: - CLI Argument Parsing & Main Entry

func parseArgs() -> StreamParams {
    var p = StreamParams()
    let args = CommandLine.arguments
    var i = 1
    while i < args.count {
        let arg = args[i]
        let next = (i + 1 < args.count) ? args[i + 1] : nil
        switch arg {
        case "--format":
            if let v = next { p.format = v; i += 1 }
        case "--window-id":
            if let v = next { p.windowId = parseWindowNumber(v); i += 1 }
        case "--max-dim":
            if let v = next, let n = Int(v) { p.maxDim = max(320, min(2560, n)); i += 1 }
        case "--fps":
            if let v = next, let n = Int(v) { p.fps = max(1, min(30, n)); i += 1 }
        case "--bitrate":
            if let v = next, let n = Int(v) { p.bitrate = max(60_000, min(12_000_000, n)); i += 1 }
        case "--tier":
            if let v = next, let n = Int(v) { p.tier = UInt8(clamping: n); i += 1 }
        case "--jpeg-quality":
            if let v = next, let n = Double(v) { p.jpegQuality = max(0.25, min(0.95, n)); i += 1 }
        default:
            break
        }
        i += 1
    }
    return p
}

signal(SIGPIPE, SIG_IGN)

guard #available(macOS 12.3, *) else {
    emitStderrJson(["event": "error", "code": "unsupported_macos", "message": "macOS 12.3+ required"])
    exit(1)
}

let initialParams = parseArgs()
let streamer = StewardScreenStreamer(params: initialParams)

DispatchQueue.global(qos: .utility).async {
    while let line = readLine(strippingNewline: true) {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { continue }
        if let data = trimmed.data(using: .utf8),
           let cmd = try? JSONDecoder().decode(StdinCommand.self, from: data) {
            streamer.applyCommand(cmd)
        }
    }
    exit(0)
}

Task {
    await streamer.start()
}

RunLoop.main.run()
