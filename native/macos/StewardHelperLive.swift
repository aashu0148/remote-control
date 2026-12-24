import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers
import Vision

// MARK: - Closed-Loop Window Delta Probe (32x24 Luma + AX State Digest)

struct UiDeltaOut: Codable {
    let uiChanged: Bool
    let lumaChangedCells: Int
    let focusChanged: Bool
    let dialogDelta: Int
    let windowCountDelta: Int
    let settleMs: Int
    var retriedWithMouse: Bool? = nil
}

struct WindowDeltaSnapshot {
    let capturedAtMs: Int64
    let windowCount: Int
    let dialogCount: Int
    let focusedSignature: String
    let treeDigest: Int
    let lumaGrid: [UInt8]?
}

private final class CaptureImageBox: @unchecked Sendable {
    var image: CGImage? = nil
    var error: String? = nil
}

func captureSCImageSync(windowId: UInt32?, maxDim: Int = 1280, timeoutSec: Double = 1.8) -> (image: CGImage?, logicalFrame: CGRect, error: String?) {
    guard CGPreflightScreenCaptureAccess() else {
        let fallback = NSScreen.main?.frame ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
        return (nil, fallback, "screen_recording_not_granted")
    }

    let box = CaptureImageBox()
    let frameBox = NSMutableDictionary()
    let sem = DispatchSemaphore(value: 0)

    Task.detached(priority: .userInitiated) {
        defer { sem.signal() }
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            let filter: SCContentFilter
            let logicalRect: CGRect
            let markers = content.windows.filter { $0.title == "Steward Cursor" }
            if let wid = windowId {
                guard let win = content.windows.first(where: { $0.windowID == wid && $0.title != "Steward Cursor" }) else {
                    box.error = "window_not_found"
                    return
                }
                filter = SCContentFilter(desktopIndependentWindow: win)
                logicalRect = win.frame
            } else if let display = content.displays.first {
                filter = SCContentFilter(display: display, excludingWindows: markers)
                logicalRect = display.frame
            } else {
                box.error = "no_active_display"
                return
            }

            frameBox["x"] = Double(logicalRect.origin.x)
            frameBox["y"] = Double(logicalRect.origin.y)
            frameBox["w"] = Double(logicalRect.size.width)
            frameBox["h"] = Double(logicalRect.size.height)

            let scale = NSScreen.main?.backingScaleFactor ?? 2.0
            let rawW = max(64, Int((Double(logicalRect.width) * Double(scale)).rounded()))
            let rawH = max(48, Int((Double(logicalRect.height) * Double(scale)).rounded()))
            let longest = max(rawW, rawH)
            let clampedMax = max(64, min(2560, maxDim))
            let ratio = longest > clampedMax ? Double(clampedMax) / Double(longest) : 1.0
            let outW = max(64, Int((Double(rawW) * ratio).rounded()) & ~1)
            let outH = max(48, Int((Double(rawH) * ratio).rounded()) & ~1)

            let cfg = SCStreamConfiguration()
            cfg.width = outW
            cfg.height = outH
            cfg.showsCursor = false
            cfg.scalesToFit = true

            if #available(macOS 14.0, *) {
                let img = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
                box.image = img
            } else {
                box.error = "macos_14_required"
            }
        } catch {
            box.error = error.localizedDescription
        }
    }

    _ = sem.wait(timeout: .now() + timeoutSec)
    let rect = CGRect(
        x: (frameBox["x"] as? Double) ?? 0,
        y: (frameBox["y"] as? Double) ?? 0,
        width: (frameBox["w"] as? Double) ?? 1440,
        height: (frameBox["h"] as? Double) ?? 900
    )
    return (box.image, rect, box.error)
}

func computeLumaGrid32x24(from cgImage: CGImage) -> [UInt8]? {
    let cols = 32
    let rows = 24
    var pixels = [UInt8](repeating: 0, count: cols * rows)
    let colorSpace = CGColorSpaceCreateDeviceGray()
    guard let ctx = CGContext(
        data: &pixels,
        width: cols,
        height: rows,
        bitsPerComponent: 8,
        bytesPerRow: cols,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.none.rawValue
    ) else {
        return nil
    }
    ctx.interpolationQuality = .low
    ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: cols, height: rows))
    return pixels
}

func sampleQuickAXState(pid: Int32, rootElem: AXUIElement) -> (windowCount: Int, dialogCount: Int, focusedSig: String, treeDigest: Int) {
    let appElem = AXUIElementCreateApplication(pid)
    var winsRef: CFTypeRef?
    let winCount: Int
    if AXUIElementCopyAttributeValue(appElem, kAXWindowsAttribute as CFString, &winsRef) == .success,
       let arr = winsRef as? [AXUIElement] {
        winCount = arr.count
    } else {
        winCount = 0
    }

    var focusedSig = ""
    var focRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(appElem, kAXFocusedUIElementAttribute as CFString, &focRef) == .success,
       let fe = focRef {
        let elem = fe as! AXUIElement
        let r = axString(elem, kAXRoleAttribute) ?? ""
        let t = axString(elem, kAXTitleAttribute) ?? ""
        let v = String((axString(elem, kAXValueAttribute) ?? "").prefix(120))
        let s = axBool(elem, kAXSelectedAttribute) ? "1" : "0"
        focusedSig = "\(r)|\(t)|\(v)|\(s)"
    }

    var dialogs = 0
    var hasher = Hasher()
    var visited = 0
    func walkQuick(_ elem: AXUIElement, depth: Int) {
        if depth > 10 || visited > 180 { return }
        visited += 1
        let role = axString(elem, kAXRoleAttribute) ?? ""
        if role == "AXDialog" || role == "AXSheet" || role == "AXPopover" || role == "AXMenu" {
            dialogs += 1
        }
        hasher.combine(role)
        if let t = axString(elem, kAXTitleAttribute) { hasher.combine(t.prefix(40)) }
        if role == "AXStaticText" || role == "AXHeading" || role == "AXCheckBox" || role == "AXRadioButton" || role == "AXTab" || role == "AXTextField" || role == "AXTextArea" {
            if let v = axString(elem, kAXValueAttribute) { hasher.combine(v.prefix(60)) }
            hasher.combine(axBool(elem, kAXSelectedAttribute))
        }
        for child in axChildren(elem).prefix(16) {
            walkQuick(child, depth: depth + 1)
        }
    }
    walkQuick(rootElem, depth: 0)

    return (winCount, dialogs, focusedSig, hasher.finalize())
}

func captureWindowDeltaProbe(pid: Int32, windowId: String?, rootElem: AXUIElement) -> WindowDeltaSnapshot? {
    guard isUiDeltaVerificationEnabled() else { return nil }
    let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
    let axState = sampleQuickAXState(pid: pid, rootElem: rootElem)
    // AX-first fast probe: only pay ~180 ms ScreenCaptureKit luma pre-capture when the window
    // exposes almost no AX children (e.g., pure canvas/game window).
    var luma: [UInt8]? = nil
    let topKids = axChildren(rootElem).count
    if topKids <= 1, let wid = parseCGWindowId(windowId), CGPreflightScreenCaptureAccess() {
        let cap = captureSCImageSync(windowId: wid, maxDim: 160, timeoutSec: 0.22)
        if let img = cap.image {
            luma = computeLumaGrid32x24(from: img)
        }
    }
    return WindowDeltaSnapshot(
        capturedAtMs: nowMs,
        windowCount: axState.windowCount,
        dialogCount: axState.dialogCount,
        focusedSignature: axState.focusedSig,
        treeDigest: axState.treeDigest,
        lumaGrid: luma
    )
}

func waitForWindowDelta(
    before: WindowDeltaSnapshot?,
    pid: Int32,
    windowId: String?,
    rootElem: AXUIElement,
    retriedWithMouse: Bool = false
) -> UiDeltaOut? {
    guard let before = before else { return nil }
    let startedMs = Int64(Date().timeIntervalSince1970 * 1000)
    let pollWaitUs: [useconds_t] = [10_000, 18_000, 32_000]
    let wid = parseCGWindowId(windowId)
    let canCaptureLuma = (wid != nil && before.lumaGrid != nil && CGPreflightScreenCaptureAccess())

    var lastLumaChanged = 0
    var lastFocusChanged = false
    var lastDialogDelta = 0
    var lastWinDelta = 0

    for waitUs in pollWaitUs {
        usleep(waitUs)
        let axNow = sampleQuickAXState(pid: pid, rootElem: rootElem)
        lastFocusChanged = (axNow.focusedSig != before.focusedSignature)
        lastDialogDelta = axNow.dialogCount - before.dialogCount
        lastWinDelta = axNow.windowCount - before.windowCount
        let axTreeChanged = (axNow.treeDigest != before.treeDigest)

        if lastFocusChanged || lastDialogDelta != 0 || lastWinDelta != 0 || axTreeChanged {
            let elapsed = max(1, Int(Int64(Date().timeIntervalSince1970 * 1000) - startedMs))
            return UiDeltaOut(
                uiChanged: true,
                lumaChangedCells: 0,
                focusChanged: lastFocusChanged,
                dialogDelta: lastDialogDelta,
                windowCountDelta: lastWinDelta,
                settleMs: elapsed,
                retriedWithMouse: retriedWithMouse ? true : nil
            )
        }

        lastLumaChanged = 0
        if canCaptureLuma, let bLuma = before.lumaGrid {
            let cap = captureSCImageSync(windowId: wid, maxDim: 160, timeoutSec: 0.20)
            if let img = cap.image, let aLuma = computeLumaGrid32x24(from: img), aLuma.count == bLuma.count {
                for i in 0..<aLuma.count {
                    let diff = aLuma[i] > bLuma[i] ? (aLuma[i] - bLuma[i]) : (bLuma[i] - aLuma[i])
                    if diff > 4 {
                        lastLumaChanged += 1
                    }
                }
            }
        }

        if lastLumaChanged > 0 {
            let elapsed = max(1, Int(Int64(Date().timeIntervalSince1970 * 1000) - startedMs))
            return UiDeltaOut(
                uiChanged: true,
                lumaChangedCells: lastLumaChanged,
                focusChanged: lastFocusChanged,
                dialogDelta: lastDialogDelta,
                windowCountDelta: lastWinDelta,
                settleMs: elapsed,
                retriedWithMouse: retriedWithMouse ? true : nil
            )
        }
    }

    let totalElapsed = max(1, Int(Int64(Date().timeIntervalSince1970 * 1000) - startedMs))
    return UiDeltaOut(
        uiChanged: false,
        lumaChangedCells: lastLumaChanged,
        focusChanged: lastFocusChanged,
        dialogDelta: lastDialogDelta,
        windowCountDelta: lastWinDelta,
        settleMs: totalElapsed,
        retriedWithMouse: retriedWithMouse ? true : nil
    )
}

// MARK: - Fast Native App Termination (~20 ms vs ~500 ms osascript)

struct QuitAppOut: Codable {
    let ok: Bool
    let closed: Bool
    let app: String
    let pid: Int32
    let terminated: Bool
    let elapsedMs: Int
}

func runQuitApp(targetName: String?, pidArg: Int32?, asyncWait: Bool) -> Int32 {
    let started = Int64(Date().timeIntervalSince1970 * 1000)
    let running = NSWorkspace.shared.runningApplications
    var matched: [NSRunningApplication] = []

    if let p = pidArg {
        if p > 0, let byPid = NSRunningApplication(processIdentifier: p) {
            matched.append(byPid)
        }
    } else if let raw = targetName?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
        let needle = raw.lowercased()
        matched = running.filter { app in
            guard app.activationPolicy == .regular else { return false }
            let name = (app.localizedName ?? "").lowercased()
            let bid = (app.bundleIdentifier ?? "").lowercased()
            let exe = (app.executableURL?.deletingPathExtension().lastPathComponent ?? "").lowercased()
            return name == needle || exe == needle || bid == needle || bid.hasSuffix(".\(needle)")
        }
        if matched.isEmpty {
            matched = running.filter { app in
                guard app.activationPolicy == .regular else { return false }
                let name = (app.localizedName ?? "").lowercased()
                return name.contains(needle)
            }
        }
    }

    guard matched.count <= 1 else {
        helperEmitStderr("Ambiguous app name. Specify a pid to quit.")
        return 1
    }
    guard let target = matched.first else {
        let elapsed = max(1, Int(Int64(Date().timeIntervalSince1970 * 1000) - started))
        jsonOut(QuitAppOut(
            ok: true,
            closed: true,
            app: targetName ?? "",
            pid: pidArg ?? 0,
            terminated: true,
            elapsedMs: elapsed
        ))
        return 0
    }

    let appLabel = target.localizedName ?? targetName ?? "App"
    let targetPid = target.processIdentifier
    if pidArg != nil, let name = targetName, !name.isEmpty,
       name.caseInsensitiveCompare(appLabel) != .orderedSame,
       name.caseInsensitiveCompare(target.bundleIdentifier ?? "") != .orderedSame {
        helperEmitStderr("App name does not match the requested process")
        return 1
    }
    _ = target.terminate()

    // NSRunningApplication can lag process exit or drop a window while the app
    // is still shutting down. Verify the exact process before chaining actions.
    func exited() -> Bool { kill(targetPid, 0) == -1 && errno == ESRCH }
    for _ in 0..<(asyncWait ? 3 : 300) {
        if exited() { break }
        usleep(15_000)
    }

    let gone = exited()
    let elapsed = max(1, Int(Int64(Date().timeIntervalSince1970 * 1000) - started))
    jsonOut(QuitAppOut(
        ok: gone,
        closed: gone,
        app: appLabel,
        pid: targetPid,
        terminated: gone,
        elapsedMs: elapsed
    ))
    if !gone && asyncWait { return 0 }
    if !gone { helperEmitStderr("App is still running after quit request") }
    return gone ? 0 : 3
}

// MARK: - App Menu Bar Discovery & Invocation (Workaround Rung 4)

struct MenuItemHitOut: Codable {
    let path: String
    let title: String
    let shortcut: String
    let enabled: Bool
    let score: Int
}

struct MenuActionOut: Codable {
    let ok: Bool
    let clicked: Bool
    let pid: Int32
    let app: String
    let query: String
    let matchedPath: String?
    let matches: [MenuItemHitOut]
    let error: String?
}

private let forbiddenAppleMenuTitles: Set<String> = [
    "shut down...", "shut down…", "shut down",
    "restart...", "restart…", "restart",
    "log out", "sleep", "lock screen"
]

func collectAppMenuItems(pid: Int32, query: String) -> [(elem: AXUIElement, hit: MenuItemHitOut)] {
    let appElem = AXUIElementCreateApplication(pid)
    var mbRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(appElem, kAXMenuBarAttribute as CFString, &mbRef) == .success,
          let mb = mbRef else {
        return []
    }
    let menuBar = mb as! AXUIElement
    let qLower = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let qTokens = qLower
        .replacingOccurrences(of: ">", with: " ")
        .split(whereSeparator: { $0.isWhitespace })
        .map(String.init)
        .filter { !$0.isEmpty }

    var results: [(elem: AXUIElement, hit: MenuItemHitOut)] = []
    var visited = 0

    func walkMenu(_ menu: AXUIElement, prefix: String, depth: Int) {
        if depth > 5 || visited > 1600 { return }
        for item in axChildren(menu) {
            visited += 1
            let title = normalizeMenuTitle(axString(item, kAXTitleAttribute) ?? "")
            if title.isEmpty { continue }
            if forbiddenAppleMenuTitles.contains(title.lowercased()) { continue }

            let fullPath = prefix.isEmpty ? title : "\(prefix) > \(title)"
            let submenus = axChildren(item).filter { axString($0, kAXRoleAttribute) == "AXMenu" }
            if !submenus.isEmpty {
                for sub in submenus {
                    walkMenu(sub, prefix: fullPath, depth: depth + 1)
                }
                continue
            }

            let enabled = axBoolDefaultTrue(item, kAXEnabledAttribute)
            let cmdChar = axString(item, "AXMenuItemCmdChar") ?? ""
            let shortcut = cmdChar.isEmpty ? "" : "⌘\(cmdChar)"

            let titleLower = title.lowercased()
            let pathLower = fullPath.lowercased()
            var score = 0
            if qLower.isEmpty {
                score = 10
            } else if titleLower == qLower || pathLower == qLower {
                score = 120
            } else if titleLower.hasPrefix(qLower) {
                score = 95
            } else if titleLower.contains(qLower) {
                score = 82
            } else if pathLower.contains(qLower) {
                score = 74
            } else if !qTokens.isEmpty && qTokens.allSatisfy({ pathLower.contains($0) }) {
                score = 65
            }

            if score > 0 {
                if enabled { score += 8 }
                results.append((
                    elem: item,
                    hit: MenuItemHitOut(
                        path: fullPath,
                        title: title,
                        shortcut: shortcut,
                        enabled: enabled,
                        score: score
                    )
                ))
            }
        }
    }

    let barItems = axChildren(menuBar)
    for (idx, barItem) in barItems.enumerated() {
        // Skip index 0 (Apple system menu)
        if idx == 0 { continue }
        let topTitle = normalizeMenuTitle(axString(barItem, kAXTitleAttribute) ?? "")
        if topTitle.isEmpty { continue }
        for sub in axChildren(barItem) where axString(sub, kAXRoleAttribute) == "AXMenu" {
            walkMenu(sub, prefix: topTitle, depth: 1)
        }
    }

    results.sort { a, b in
        if a.hit.score != b.hit.score { return a.hit.score > b.hit.score }
        return a.hit.path < b.hit.path
    }
    return results
}

@discardableResult
func runMenuCommand(pid: Int32, query: String, performClick: Bool) -> Int32 {
    let appName = NSRunningApplication(processIdentifier: pid)?.localizedName ?? "Unknown"
    guard AXIsProcessTrusted() else {
        jsonOut(MenuActionOut(
            ok: false, clicked: false, pid: pid, app: appName, query: query,
            matchedPath: nil, matches: [], error: "not_trusted"
        ))
        return 2
    }

    let matches = collectAppMenuItems(pid: pid, query: query)
    let topHits = Array(matches.prefix(15).map { $0.hit })

    if !performClick {
        jsonOut(MenuActionOut(
            ok: true, clicked: false, pid: pid, app: appName, query: query,
            matchedPath: topHits.first?.path, matches: topHits, error: nil
        ))
        return 0
    }

    guard let best = matches.first(where: { $0.hit.enabled }) else {
        jsonOut(MenuActionOut(
            ok: false, clicked: false, pid: pid, app: appName, query: query,
            matchedPath: nil, matches: topHits,
            error: matches.isEmpty ? "No menu item matched '\(query)'." : "Matched menu item is currently disabled."
        ))
        return 1
    }

    guard !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          matches.filter({ $0.hit.enabled && $0.hit.score == best.hit.score }).count == 1 else {
        return refusedActivation("ambiguous_menu_item", "Choose one specific menu item.")
    }
    AXUIElementSetMessagingTimeout(best.elem, 1.2)
    let code = activateControl(best.elem, pid: pid, windowId: nil, kind: "menu", point: nil) {
        normalizeMenuTitle(axString(best.elem, kAXTitleAttribute) ?? "") == best.hit.title
    }
    guard code == 0 else { return code }
    jsonOut(MenuActionOut(
        ok: true, clicked: true, pid: pid, app: appName, query: query,
        matchedPath: best.hit.path, matches: Array(topHits.prefix(6)), error: nil
    ))
    return 0
}

// MARK: - Fast Frame Capture & Set-of-Mark Perception (Workaround Rung 5)

struct CaptureFrameOut: Codable {
    let ok: Bool
    let imagePath: String
    let width: Int
    let height: Int
    let logicalX: Double
    let logicalY: Double
    let logicalWidth: Double
    let logicalHeight: Double
    let error: String?
}

struct PerceiveMarkOut: Codable {
    let id: Int
    let source: String // "ax" | "ocr"
    let role: String
    let label: String
    let x: Double
    let y: Double
    let bounds: ElementFrame
    let enabled: Bool
}

struct PerceiveOut: Codable {
    let ok: Bool
    let capturedAt: String
    let pid: Int32
    let app: String
    let windowId: String?
    let windowTitle: String
    let imagePath: String
    let imageWidth: Int
    let imageHeight: Int
    let logicalFrame: ElementFrame
    let marks: [PerceiveMarkOut]
    let error: String?
}

func writeCGImageAsJpeg(_ cgImage: CGImage, to path: String, quality: Double = 0.78) -> Bool {
    let url = URL(fileURLWithPath: path)
    try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    guard let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else {
        return false
    }
    let props: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: quality]
    CGImageDestinationAddImage(dest, cgImage, props as CFDictionary)
    return CGImageDestinationFinalize(dest)
}

@discardableResult
func runCaptureFrame(outputPath: String, windowId: String?, maxDim: Int) -> Int32 {
    let wid = parseCGWindowId(windowId)
    let cap = captureSCImageSync(windowId: wid, maxDim: maxDim, timeoutSec: 2.2)
    guard let img = cap.image else {
        jsonOut(CaptureFrameOut(
            ok: false, imagePath: outputPath, width: 0, height: 0,
            logicalX: Double(cap.logicalFrame.origin.x),
            logicalY: Double(cap.logicalFrame.origin.y),
            logicalWidth: Double(cap.logicalFrame.width),
            logicalHeight: Double(cap.logicalFrame.height),
            error: cap.error ?? "capture_failed"
        ))
        return 1
    }
    guard writeCGImageAsJpeg(img, to: outputPath, quality: 0.78) else {
        jsonOut(CaptureFrameOut(
            ok: false, imagePath: outputPath, width: img.width, height: img.height,
            logicalX: Double(cap.logicalFrame.origin.x),
            logicalY: Double(cap.logicalFrame.origin.y),
            logicalWidth: Double(cap.logicalFrame.width),
            logicalHeight: Double(cap.logicalFrame.height),
            error: "jpeg_write_failed"
        ))
        return 1
    }
    jsonOut(CaptureFrameOut(
        ok: true,
        imagePath: outputPath,
        width: img.width,
        height: img.height,
        logicalX: Double(cap.logicalFrame.origin.x),
        logicalY: Double(cap.logicalFrame.origin.y),
        logicalWidth: Double(cap.logicalFrame.width),
        logicalHeight: Double(cap.logicalFrame.height),
        error: nil
    ))
    return 0
}

private func rectIoU(_ a: CGRect, _ b: CGRect) -> CGFloat {
    let inter = a.intersection(b)
    if inter.isNull || inter.width <= 0 || inter.height <= 0 { return 0 }
    let interArea = inter.width * inter.height
    let unionArea = a.width * a.height + b.width * b.height - interArea
    return unionArea > 0 ? interArea / unionArea : 0
}

private func renderSetOfMarkImage(baseImage: CGImage, logicalFrame: CGRect, marks: [PerceiveMarkOut]) -> CGImage? {
    let imgW = baseImage.width
    let imgH = baseImage.height
    guard imgW > 16, imgH > 16, logicalFrame.width > 1, logicalFrame.height > 1 else { return baseImage }

    let colorSpace = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: nil,
        width: imgW,
        height: imgH,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
        return baseImage
    }

    let fullRect = CGRect(x: 0, y: 0, width: imgW, height: imgH)
    ctx.draw(baseImage, in: fullRect)

    let scaleX = CGFloat(imgW) / logicalFrame.width
    let scaleY = CGFloat(imgH) / logicalFrame.height

    NSGraphicsContext.saveGraphicsState()
    let nsCtx = NSGraphicsContext(cgContext: ctx, flipped: false)
    NSGraphicsContext.current = nsCtx

    let font = NSFont.monospacedSystemFont(ofSize: max(11, min(16, CGFloat(imgW) / 85.0)), weight: .bold)

    for m in marks {
        let relX = (CGFloat(m.bounds.x) - logicalFrame.origin.x) * scaleX
        // CGContext origin is bottom-left while macOS logical window bounds use top-left screen coordinates
        let topRelY = (CGFloat(m.bounds.y) - logicalFrame.origin.y) * scaleY
        let boxW = max(12, CGFloat(m.bounds.width) * scaleX)
        let boxH = max(12, CGFloat(m.bounds.height) * scaleY)
        let cgY = CGFloat(imgH) - topRelY - boxH

        let boxRect = CGRect(x: relX, y: cgY, width: boxW, height: boxH)
        let isAx = (m.source == "ax")
        let strokeColor = isAx
            ? NSColor(calibratedRed: 0.98, green: 0.72, blue: 0.08, alpha: 0.92)
            : NSColor(calibratedRed: 0.14, green: 0.82, blue: 0.96, alpha: 0.88)

        ctx.setStrokeColor(strokeColor.cgColor)
        ctx.setLineWidth(2.0)
        ctx.stroke(boxRect)

        let tagText = "\(m.id)" as NSString
        let attrs: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: NSColor.black
        ]
        let textSize = tagText.size(withAttributes: attrs)
        let padX: CGFloat = 5
        let padY: CGFloat = 2
        let badgeW = max(18, textSize.width + padX * 2)
        let badgeH = max(16, textSize.height + padY * 2)
        let badgeX = max(2, min(CGFloat(imgW) - badgeW - 2, relX))
        let badgeY = min(CGFloat(imgH) - badgeH - 2, max(2, cgY + boxH - badgeH * 0.65))
        let badgeRect = CGRect(x: badgeX, y: badgeY, width: badgeW, height: badgeH)

        let path = NSBezierPath(roundedRect: badgeRect, xRadius: 4, yRadius: 4)
        strokeColor.setFill()
        path.fill()
        NSColor.black.withAlphaComponent(0.85).setStroke()
        path.lineWidth = 1
        path.stroke()

        tagText.draw(
            at: NSPoint(x: badgeX + (badgeW - textSize.width) * 0.5, y: badgeY + (badgeH - textSize.height) * 0.5),
            withAttributes: attrs
        )
    }

    NSGraphicsContext.restoreGraphicsState()
    return ctx.makeImage() ?? baseImage
}

@discardableResult
func runPerceive(pidArg: Int32?, windowIdArg: String?, outputPath: String) -> Int32 {
    let frontApp = NSWorkspace.shared.frontmostApplication
    let pid = (pidArg ?? 0) > 0 ? pidArg! : (frontApp?.processIdentifier ?? -1)
    let appName = NSRunningApplication(processIdentifier: pid)?.localizedName ?? "Desktop"
    let cleanWinId = normalizeWindowId(windowIdArg)
    let isoNow = ISO8601DateFormatter().string(from: Date())

    var resolvedWid: UInt32? = parseCGWindowId(cleanWinId)
    var winTitle = appName
    var logicalRect = NSScreen.main?.frame ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
    var axRects: [CGRect] = []
    var marks: [PerceiveMarkOut] = []

    if pid > 0 && AXIsProcessTrusted() {
        let appElem = AXUIElementCreateApplication(pid)
        enableManualAccessibility(appElem)
        if case .matched(let axWin) = resolveAXWindow(pid: pid, windowId: cleanWinId) {
            if !isElectronPidWarm(pid) {
                waitForElectronAXTree(axWin)
                markElectronPidWarm(pid)
            }
            winTitle = axString(axWin, kAXTitleAttribute) ?? appName
            if let (pt, sz) = axPointAndSize(axWin), sz.width > 10 && sz.height > 10 {
                logicalRect = CGRect(x: pt.x, y: pt.y, width: sz.width, height: sz.height)
            }
            if resolvedWid == nil {
                var wid: CGWindowID = 0
                if _AXUIElementGetWindow(axWin, &wid) == .success && wid != 0 {
                    resolvedWid = wid
                }
            }

            let targetRoles: Set<String> = [
                "AXButton", "AXTextArea", "AXTextField", "AXComboBox", "AXPopUpButton",
                "AXMenuButton", "AXMenuItem", "AXTab", "AXRadioButton", "AXCheckBox",
                "AXLink", "AXDisclosureTriangle"
            ]
            var visited = 0
            func walkAX(_ elem: AXUIElement, depth: Int) {
                if depth > 42 || visited > 7500 || marks.count >= 48 { return }
                visited += 1
                let role = axString(elem, kAXRoleAttribute) ?? ""
                if targetRoles.contains(role), let (pt, sz) = axPointAndSize(elem), sz.width >= 10 && sz.height >= 10 {
                    let elemRect = CGRect(x: pt.x, y: pt.y, width: sz.width, height: sz.height)
                    let inter = elemRect.intersection(logicalRect)
                    if !inter.isNull && inter.width >= 8 && inter.height >= 8 {
                        let title = axString(elem, kAXTitleAttribute) ?? ""
                        let desc = axString(elem, kAXDescriptionAttribute) ?? ""
                        let help = axString(elem, kAXHelpAttribute) ?? ""
                        let val = (role == "AXTextField" || role == "AXTextArea" || role == "AXComboBox")
                            ? (axString(elem, kAXValueAttribute) ?? "")
                            : ""
                        let domId = axString(elem, "AXDOMIdentifier") ?? ""
                        let label = [title, desc, help, val, domId]
                            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                            .first(where: { !$0.isEmpty }) ?? role
                        let duplicate = axRects.contains(where: { rectIoU($0, inter) > 0.65 })
                        if !duplicate {
                            axRects.append(inter)
                            let nextId = marks.count + 1
                            marks.append(PerceiveMarkOut(
                                id: nextId,
                                source: "ax",
                                role: role,
                                label: String(label.prefix(90)),
                                x: Double(inter.midX.rounded()),
                                y: Double(inter.midY.rounded()),
                                bounds: ElementFrame(
                                    x: Double(inter.origin.x),
                                    y: Double(inter.origin.y),
                                    width: Double(inter.width),
                                    height: Double(inter.height)
                                ),
                                enabled: axBoolDefaultTrue(elem, kAXEnabledAttribute)
                            ))
                        }
                    }
                }
                for child in axChildren(elem) {
                    walkAX(child, depth: depth + 1)
                }
            }
            walkAX(axWin, depth: 0)
        }
    }

    let cap = captureSCImageSync(windowId: resolvedWid, maxDim: 1360, timeoutSec: 2.2)
    if cap.logicalFrame.width > 10 && cap.logicalFrame.height > 10 {
        logicalRect = cap.logicalFrame
    }

    var outWidth = 0
    var outHeight = 0

    if let rawImg = cap.image {
        outWidth = rawImg.width
        outHeight = rawImg.height

        // Supplement AX targets with Apple Vision OCR bounding boxes for custom/canvas/unlabeled controls
        if marks.count < 64 {
            let req = VNRecognizeTextRequest()
            req.recognitionLevel = .fast
            req.usesLanguageCorrection = false
            let handler = VNImageRequestHandler(cgImage: rawImg, options: [:])
            if (try? handler.perform([req])) != nil, let obsList = req.results {
                for obs in obsList {
                    if marks.count >= 68 { break }
                    guard let top = obs.topCandidates(1).first else { continue }
                    let txt = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
                    if txt.count < 2 || txt.count > 64 { continue }
                    let bb = obs.boundingBox // Vision normalized bottom-left [0..1]
                    let lx = logicalRect.origin.x + bb.origin.x * logicalRect.width
                    let ly = logicalRect.origin.y + (1.0 - bb.origin.y - bb.height) * logicalRect.height
                    let lw = bb.width * logicalRect.width
                    let lh = bb.height * logicalRect.height
                    guard lw >= 12 && lh >= 8 else { continue }
                    let ocrRect = CGRect(x: lx, y: ly, width: lw, height: lh)
                    let overlapsAx = axRects.contains(where: { rectIoU($0, ocrRect) > 0.35 || $0.insetBy(dx: -4, dy: -4).contains(CGPoint(x: ocrRect.midX, y: ocrRect.midY)) })
                    if overlapsAx { continue }
                    axRects.append(ocrRect)
                    let nextId = marks.count + 1
                    marks.append(PerceiveMarkOut(
                        id: nextId,
                        source: "ocr",
                        role: "OCRText",
                        label: txt,
                        x: Double(ocrRect.midX.rounded()),
                        y: Double(ocrRect.midY.rounded()),
                        bounds: ElementFrame(
                            x: Double(ocrRect.origin.x),
                            y: Double(ocrRect.origin.y),
                            width: Double(ocrRect.width),
                            height: Double(ocrRect.height)
                        ),
                        enabled: true
                    ))
                }
            }
        }

        let annotated = renderSetOfMarkImage(baseImage: rawImg, logicalFrame: logicalRect, marks: marks) ?? rawImg
        _ = writeCGImageAsJpeg(annotated, to: outputPath, quality: 0.80)
    }

    let resolvedWinIdStr = cleanWinId ?? (resolvedWid != nil ? "mac-\(resolvedWid!)" : nil)
    jsonOut(PerceiveOut(
        ok: cap.image != nil || !marks.isEmpty,
        capturedAt: isoNow,
        pid: pid,
        app: appName,
        windowId: resolvedWinIdStr,
        windowTitle: winTitle,
        imagePath: cap.image != nil ? outputPath : "",
        imageWidth: outWidth,
        imageHeight: outHeight,
        logicalFrame: ElementFrame(
            x: Double(logicalRect.origin.x),
            y: Double(logicalRect.origin.y),
            width: Double(logicalRect.width),
            height: Double(logicalRect.height)
        ),
        marks: marks,
        error: cap.image == nil ? cap.error : nil
    ))
    return (cap.image != nil || !marks.isEmpty) ? 0 : 1
}
