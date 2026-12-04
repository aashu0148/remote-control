import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import Vision

struct WindowInfoOut: Codable {
    let id: String
    let app: String
    let bundleId: String
    let pid: Int32
    let title: String
    let x: Double
    let y: Double
    let width: Double
    let height: Double
    let focused: Bool
}

struct ScreenBoundsOut: Codable {
    let width: Double
    let height: Double
}

struct AXReadOut: Codable {
    let pid: Int32
    let app: String
    let focusedTitle: String
    let text: String
    let dialogs: [String]
    let trusted: Bool
}

func jsonOut<T: Encodable>(_ value: T) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    if let data = try? encoder.encode(value), let str = String(data: data, encoding: .utf8) {
        print(str)
    }
}

func screenBounds() {
    let frame = NSScreen.main?.frame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    jsonOut(ScreenBoundsOut(width: Double(frame.width), height: Double(frame.height)))
}

func listWindows() {
    let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
    var bundleByPid: [Int32: String] = [:]
    for app in NSWorkspace.shared.runningApplications {
        if let bid = app.bundleIdentifier {
            bundleByPid[app.processIdentifier] = bid
        }
    }

    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
        jsonOut([WindowInfoOut]())
        return
    }

    var results: [WindowInfoOut] = []
    for item in list {
        guard let layer = item[kCGWindowLayer as String] as? Int, layer == 0 else { continue }
        guard let ownerName = item[kCGWindowOwnerName as String] as? String else { continue }
        guard let pid = item[kCGWindowOwnerPID as String] as? Int32 else { continue }
        guard let winNumber = item[kCGWindowNumber as String] as? Int else { continue }
        guard let boundsDict = item[kCGWindowBounds as String] as? [String: Any] else { continue }

        let x = (boundsDict["X"] as? NSNumber)?.doubleValue ?? 0
        let y = (boundsDict["Y"] as? NSNumber)?.doubleValue ?? 0
        let w = (boundsDict["Width"] as? NSNumber)?.doubleValue ?? 0
        let h = (boundsDict["Height"] as? NSNumber)?.doubleValue ?? 0
        if w < 80 || h < 60 { continue }
        if ownerName == "Window Server" || ownerName == "Dock" || ownerName == "Control Center" || ownerName == "StewardBanner" {
            continue
        }

        let title = (item[kCGWindowName as String] as? String) ?? ""
        let bundleId = bundleByPid[pid] ?? ""
        results.append(WindowInfoOut(
            id: "mac-\(winNumber)",
            app: ownerName,
            bundleId: bundleId,
            pid: pid,
            title: title.isEmpty ? ownerName : title,
            x: x,
            y: y,
            width: w,
            height: h,
            focused: pid == frontPid
        ))
    }

    jsonOut(results)
}

func axString(_ elem: AXUIElement, _ attr: String) -> String? {
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(elem, attr as CFString, &value)
    if err == .success, let s = value as? String, !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        return s
    }
    return nil
}

func axChildren(_ elem: AXUIElement) -> [AXUIElement] {
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(elem, kAXChildrenAttribute as CFString, &value)
    if err == .success, let arr = value as? [AXUIElement] {
        return arr
    }
    return []
}

func axPointAndSize(_ elem: AXUIElement) -> (CGPoint, CGSize)? {
    var posRef: CFTypeRef?
    var sizeRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(elem, kAXPositionAttribute as CFString, &posRef) == .success,
          AXUIElementCopyAttributeValue(elem, kAXSizeAttribute as CFString, &sizeRef) == .success,
          let pv = posRef, let sv = sizeRef else { return nil }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    AXValueGetValue(pv as! AXValue, .cgPoint, &pt)
    AXValueGetValue(sv as! AXValue, .cgSize, &sz)
    return (pt, sz)
}

func readAX(pid: Int32) {
    let trusted = AXIsProcessTrusted()
    let appName = NSRunningApplication(processIdentifier: pid)?.localizedName ?? "Unknown"
    if !trusted {
        jsonOut(AXReadOut(pid: pid, app: appName, focusedTitle: "", text: "", dialogs: [], trusted: false))
        return
    }

    let appElem = AXUIElementCreateApplication(pid)
    var focusedWindowRef: CFTypeRef?
    var rootElem: AXUIElement = appElem
    var focusedTitle = ""
    if AXUIElementCopyAttributeValue(appElem, kAXFocusedWindowAttribute as CFString, &focusedWindowRef) == .success,
       let fw = focusedWindowRef {
        rootElem = (fw as! AXUIElement)
        focusedTitle = axString(rootElem, kAXTitleAttribute) ?? ""
    }

    var chunks: [String] = []
    var dialogs: [String] = []
    var visited = 0
    let maxNodes = 900

    func walk(_ elem: AXUIElement, depth: Int) {
        if depth > 18 || visited > maxNodes { return }
        visited += 1

        let role = axString(elem, kAXRoleAttribute) ?? ""
        if role == "AXSheet" || role == "AXDialog" {
            if let t = axString(elem, kAXTitleAttribute) ?? axString(elem, kAXDescriptionAttribute) {
                dialogs.append(t)
            }
        }

        if role == "AXStaticText" || role == "AXTextArea" || role == "AXTextField" || role == "AXWebArea" || role == "AXHeading" {
            if let val = axString(elem, kAXValueAttribute) {
                chunks.append(val)
            } else if let title = axString(elem, kAXTitleAttribute), role == "AXHeading" {
                chunks.append("## \(title)")
            }
        }

        for child in axChildren(elem) {
            walk(child, depth: depth + 1)
        }
    }

    walk(rootElem, depth: 0)
    var deduped: [String] = []
    for c in chunks {
        let trimmed = c.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { continue }
        if deduped.last != trimmed {
            deduped.append(trimmed)
        }
    }

    let joined = deduped.suffix(120).joined(separator: "\n")
    jsonOut(AXReadOut(
        pid: pid,
        app: appName,
        focusedTitle: focusedTitle,
        text: joined,
        dialogs: Array(Set(dialogs)),
        trusted: true
    ))
}

/// Locates the lowest/primary editable text composer (AXTextArea / AXTextField) inside the app's
/// focused window and focuses it (setting AXFocused + clicking its center if needed) so relay typing
/// lands directly in the chat input even if focus had drifted elsewhere.
func focusChatInput(pid: Int32) {
    guard AXIsProcessTrusted() else {
        print("{\"focused\":false,\"reason\":\"not_trusted\"}")
        return
    }
    focusPid(pid)
    usleep(120_000)

    let appElem = AXUIElementCreateApplication(pid)
    var focusedWindowRef: CFTypeRef?
    var rootElem: AXUIElement = appElem
    if AXUIElementCopyAttributeValue(appElem, kAXFocusedWindowAttribute as CFString, &focusedWindowRef) == .success,
       let fw = focusedWindowRef {
        rootElem = (fw as! AXUIElement)
    }

    var bestElem: AXUIElement?
    var bestScore: Double = -1
    var bestCenter: CGPoint?
    var visited = 0

    func walk(_ elem: AXUIElement, depth: Int) {
        if depth > 18 || visited > 900 { return }
        visited += 1
        let role = axString(elem, kAXRoleAttribute) ?? ""
        let subrole = axString(elem, kAXSubroleAttribute) ?? ""
        if (role == "AXTextArea" || role == "AXTextField") && subrole != "AXSearchField" {
            var settable = DarwinBoolean(false)
            AXUIElementIsAttributeSettable(elem, kAXValueAttribute as CFString, &settable)
            if settable.boolValue, let (pt, sz) = axPointAndSize(elem), sz.width >= 120 && sz.height >= 20 {
                // Chat inputs sit near the bottom of the window and are reasonably wide
                let score = Double(pt.y) + Double(sz.width) * 0.25 + (role == "AXTextArea" ? 200 : 0)
                if score > bestScore {
                    bestScore = score
                    bestElem = elem
                    bestCenter = CGPoint(x: pt.x + sz.width * 0.5, y: pt.y + sz.height * 0.5)
                }
            }
        }
        for child in axChildren(elem) {
            walk(child, depth: depth + 1)
        }
    }

    walk(rootElem, depth: 0)
    if let target = bestElem {
        AXUIElementSetAttributeValue(target, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        if let c = bestCenter {
            clickAt(x: Double(c.x), y: Double(c.y), doubleClick: false)
        }
        print("{\"focused\":true}")
    } else {
        print("{\"focused\":false,\"reason\":\"no_editable_input_found\"}")
    }
}

/// Finds an AXButton matching any comma-separated label inside a target app's focused window/dialog and presses it.
func clickButton(pid: Int32, labelsCsv: String) {
    guard AXIsProcessTrusted() else {
        print("{\"clicked\":false,\"reason\":\"not_trusted\"}")
        return
    }
    let wanted = labelsCsv.lowercased().split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
    let appElem = AXUIElementCreateApplication(pid)
    var visited = 0
    var clickedLabel: String?

    func walk(_ elem: AXUIElement, depth: Int) {
        if clickedLabel != nil || depth > 16 || visited > 700 { return }
        visited += 1
        let role = axString(elem, kAXRoleAttribute) ?? ""
        if role == "AXButton" {
            let title = (axString(elem, kAXTitleAttribute) ?? axString(elem, kAXDescriptionAttribute) ?? "").lowercased()
            if wanted.contains(title) {
                if AXUIElementPerformAction(elem, kAXPressAction as CFString) == .success {
                    clickedLabel = title
                    return
                }
                if let (pt, sz) = axPointAndSize(elem) {
                    clickAt(x: Double(pt.x + sz.width / 2), y: Double(pt.y + sz.height / 2), doubleClick: false)
                    clickedLabel = title
                    return
                }
            }
        }
        for child in axChildren(elem) {
            walk(child, depth: depth + 1)
        }
    }

    walk(appElem, depth: 0)
    if let lbl = clickedLabel {
        print("{\"clicked\":true,\"label\":\"\(lbl)\"}")
    } else {
        print("{\"clicked\":false}")
    }
}

func runOCR(imagePath: String) {
    let url = URL(fileURLWithPath: imagePath)
    guard let nsImage = NSImage(contentsOf: url),
          let cgImage = nsImage.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        fputs("Failed to load image: \(imagePath)\n", stderr)
        exit(1)
    }

    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true

    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    do {
        try handler.perform([request])
        let observations = request.results ?? []
        let lines = observations.compactMap { $0.topCandidates(1).first?.string }
        print(lines.joined(separator: "\n"))
    } catch {
        fputs("OCR error: \(error)\n", stderr)
        exit(1)
    }
}

func idleTime() {
    let types: [CGEventType] = [.mouseMoved, .leftMouseDown, .rightMouseDown, .keyDown, .scrollWheel]
    var minIdle = Double.greatestFiniteMagnitude
    for t in types {
        let sec = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: t)
        if sec >= 0 && sec < minIdle {
            minIdle = sec
        }
    }
    if minIdle == Double.greatestFiniteMagnitude { minIdle = 0 }
    print(String(format: "%.2f", minIdle))
}

func moveCursor(x: Double, y: Double) {
    let src = CGEventSource(stateID: .hidSystemState)
    let pt = CGPoint(x: x, y: y)
    let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left)
    move?.post(tap: .cghidEventTap)
    usleep(20_000)
}

func clickAt(x: Double, y: Double, doubleClick: Bool, rightClick: Bool = false) {
    let src = CGEventSource(stateID: .hidSystemState)
    let pt = CGPoint(x: x, y: y)
    let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left)
    move?.post(tap: .cghidEventTap)
    usleep(50_000)

    let downType: CGEventType = rightClick ? .rightMouseDown : .leftMouseDown
    let upType: CGEventType = rightClick ? .rightMouseUp : .leftMouseUp
    let btn: CGMouseButton = rightClick ? .right : .left
    let clicks = (doubleClick && !rightClick) ? 2 : 1
    for i in 1...clicks {
        let down = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: pt, mouseButton: btn)
        down?.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        down?.setDoubleValueField(.mouseEventPressure, value: 1.0)
        down?.flags = []
        let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: pt, mouseButton: btn)
        up?.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        up?.flags = []
        down?.post(tap: .cghidEventTap)
        usleep(40_000)
        up?.post(tap: .cghidEventTap)
        usleep(25_000)
    }
}

func dragFromTo(x1: Double, y1: Double, x2: Double, y2: Double, steps: Int = 25) {
    let src = CGEventSource(stateID: .hidSystemState)
    let p1 = CGPoint(x: x1, y: y1)
    let p2 = CGPoint(x: x2, y: y2)
    CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: p1, mouseButton: .left)?.post(tap: .cghidEventTap)
    usleep(80_000)
    CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: p1, mouseButton: .left)?.post(tap: .cghidEventTap)
    usleep(120_000)
    let count = max(2, steps)
    for i in 1...count {
        let t = Double(i) / Double(count)
        let p = CGPoint(x: x1 + (x2 - x1) * t, y: y1 + (y2 - y1) * t)
        CGEvent(mouseEventSource: src, mouseType: .leftMouseDragged, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap)
        usleep(16_000)
    }
    usleep(120_000)
    CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: p2, mouseButton: .left)?.post(tap: .cghidEventTap)
}

func scrollWheel(dy: Int32, x: Double? = nil, y: Double? = nil) {
    let src = CGEventSource(stateID: .hidSystemState)
    if let x = x, let y = y {
        moveCursor(x: x, y: y)
        usleep(40_000)
    }
    let ev = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 1, wheel1: dy, wheel2: 0, wheel3: 0)
    ev?.post(tap: .cghidEventTap)
    usleep(15_000)
}

func typeUnicode(_ text: String, pressEnter: Bool) {
    let src = CGEventSource(stateID: .hidSystemState)
    for ch in text.utf16 {
        var c = ch
        let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true)
        down?.flags = []
        down?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &c)
        down?.post(tap: .cghidEventTap)
        usleep(10_000)
        let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false)
        up?.flags = []
        up?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &c)
        up?.post(tap: .cghidEventTap)
        usleep(10_000)
    }
    if pressEnter {
        sendKey(keyCode: 36, flags: [])
    }
}

func sendKey(keyCode: CGKeyCode, flags: CGEventFlags) {
    let down = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: true)
    down?.flags = flags
    let up = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: false)
    up?.flags = flags
    down?.post(tap: .cghidEventTap)
    usleep(15_000)
    up?.post(tap: .cghidEventTap)
}

func sendHotkey(_ spec: String) {
    let parts = spec.lowercased().split(separator: "+").map(String.init)
    var flags: CGEventFlags = []
    let keyName = parts.last ?? ""
    for p in parts.dropLast() {
        switch p {
        case "cmd", "command", "meta", "super": flags.insert(.maskCommand)
        case "ctrl", "control": flags.insert(.maskControl)
        case "alt", "opt", "option": flags.insert(.maskAlternate)
        case "shift": flags.insert(.maskShift)
        default: break
        }
    }
    let keyMap: [String: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "o": 31, "u": 32,
        "i": 34, "p": 35, "return": 36, "enter": 36, "l": 37, "j": 38, "k": 40, "n": 45, "m": 46,
        "tab": 48, "space": 49, "backspace": 51, "escape": 53, "esc": 53,
    ]
    if let code = keyMap[keyName] {
        sendKey(keyCode: code, flags: flags)
        print("{\"sent\":true}")
    } else {
        fputs("Unsupported hotkey key: \(keyName)\n", stderr)
        exit(1)
    }
}

func typeText(_ text: String, pressEnter: Bool) {
    let pb = NSPasteboard.general
    let previous = pb.string(forType: .string)
    pb.clearContents()
    pb.setString(text, forType: .string)
    usleep(40_000)
    sendKey(keyCode: 9, flags: .maskCommand)
    usleep(80_000)
    if pressEnter {
        sendKey(keyCode: 36, flags: [])
    }
    usleep(120_000)
    if let prev = previous {
        pb.clearContents()
        pb.setString(prev, forType: .string)
    }
}

func focusPid(_ pid: Int32) {
    if let app = NSRunningApplication(processIdentifier: pid) {
        app.activate(options: [.activateAllWindows])
    }
}

let args = CommandLine.arguments
if args.count < 2 {
    fputs("Usage: steward-helper <list-windows|screen-bounds|read-ax <pid>|focus-chat-input <pid>|ocr <path>|idle-time|click <x> <y> [double]|type <text> [--enter]|hotkey <combo>|focus <pid>>\n", stderr)
    exit(1)
}

switch args[1] {
case "list-windows":
    listWindows()
case "screen-bounds":
    screenBounds()
case "read-ax":
    guard args.count >= 3, let pid = Int32(args[2]) else { exit(1) }
    readAX(pid: pid)
case "focus-chat-input":
    guard args.count >= 3, let pid = Int32(args[2]) else { exit(1) }
    focusChatInput(pid: pid)
case "click-button":
    guard args.count >= 4, let pid = Int32(args[2]) else { exit(1) }
    clickButton(pid: pid, labelsCsv: args[3])
case "ocr":
    guard args.count >= 3 else { exit(1) }
    runOCR(imagePath: args[2])
case "idle-time":
    idleTime()
case "move":
    guard args.count >= 4, let x = Double(args[2]), let y = Double(args[3]) else { exit(1) }
    moveCursor(x: x, y: y)
case "click":
    guard args.count >= 4, let x = Double(args[2]), let y = Double(args[3]) else { exit(1) }
    let dbl = args.count >= 5 && args[4] == "double"
    clickAt(x: x, y: y, doubleClick: dbl)
case "right-click":
    guard args.count >= 4, let x = Double(args[2]), let y = Double(args[3]) else { exit(1) }
    clickAt(x: x, y: y, doubleClick: false, rightClick: true)
case "drag":
    guard args.count >= 6,
          let x1 = Double(args[2]), let y1 = Double(args[3]),
          let x2 = Double(args[4]), let y2 = Double(args[5]) else { exit(1) }
    let steps = args.count >= 7 ? (Int(args[6]) ?? 25) : 25
    dragFromTo(x1: x1, y1: y1, x2: x2, y2: y2, steps: steps)
case "scroll":
    guard args.count >= 3, let dy = Int32(args[2]) else { exit(1) }
    if args.count >= 5, let x = Double(args[3]), let y = Double(args[4]) {
        scrollWheel(dy: dy, x: x, y: y)
    } else {
        scrollWheel(dy: dy)
    }
case "type":
    guard args.count >= 3 else { exit(1) }
    let enter = args.contains("--enter")
    typeText(args[2], pressEnter: enter)
case "type-unicode":
    guard args.count >= 3 else { exit(1) }
    let enter = args.contains("--enter")
    typeUnicode(args[2], pressEnter: enter)
case "hotkey":
    guard args.count >= 3 else { exit(1) }
    sendHotkey(args[2])
case "focus":
    guard args.count >= 3, let pid = Int32(args[2]) else { exit(1) }
    focusPid(pid)
default:
    fputs("Unknown command: \(args[1])\n", stderr)
    exit(1)
}
