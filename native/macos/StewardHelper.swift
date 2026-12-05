import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import Vision

@_silgen_name("_AXUIElementGetWindow")
func _AXUIElementGetWindow(_ element: AXUIElement, _ windowID: UnsafeMutablePointer<CGWindowID>) -> AXError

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
    let onCurrentSpace: Bool
    let minimized: Bool
    let documentPath: String?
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

struct FocusStatusOut: Codable {
    let focused: Bool
    let verified: Bool
    let frontmostPid: Int32
    let frontmostApp: String
    let targetPid: Int32
    let targetWindowId: String?
    let windowExists: Bool
    let onCurrentSpace: Bool
    let minimized: Bool
    let windowTitle: String
    let x: Double
    let y: Double
    let width: Double
    let height: Double
    let reason: String?
}

struct UIElementOut: Codable {
    let role: String
    let subrole: String
    let title: String
    let description: String
    let help: String
    let value: String
    let domId: String
    let x: Double
    let y: Double
    let width: Double
    let height: Double
    let enabled: Bool
    let focused: Bool
    let selected: Bool
}

struct InspectUIOut: Codable {
    let pid: Int32
    let app: String
    let windowId: String?
    let windowTitle: String
    let windowX: Double
    let windowY: Double
    let windowWidth: Double
    let windowHeight: Double
    let trusted: Bool
    let elements: [UIElementOut]
}

struct ClickSpec: Decodable {
    let roles: [String]?
    let exactLabels: [String]?
    let containsLabels: [String]?
    let excludeLabels: [String]?
    let domIds: [String]?
    let minXRatio: Double?
    let maxXRatio: Double?
    let minYRatio: Double?
    let maxYRatio: Double?
    let preferLast: Bool?
    let index: Int?
    let forceMouseClick: Bool?
    let doubleClick: Bool?
}

struct ClickElementOut: Codable {
    let clicked: Bool
    let method: String
    let role: String
    let label: String
    let x: Double
    let y: Double
    let width: Double
    let height: Double
    let reason: String?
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

func normalizeDocumentPath(_ raw: String?) -> String? {
    guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
    if raw.hasPrefix("file://"), let url = URL(string: raw) {
        return url.path
    }
    if raw.hasPrefix("/") {
        return raw
    }
    return nil
}

func axBool(_ elem: AXUIElement, _ attr: String) -> Bool {
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(elem, attr as CFString, &value)
    if err == .success, let n = value as? NSNumber {
        return n.boolValue
    }
    return false
}

func listWindows() {
    let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
    var regularAppsByPid: [Int32: NSRunningApplication] = [:]
    var bundleByPid: [Int32: String] = [:]
    for app in NSWorkspace.shared.runningApplications {
        if let bid = app.bundleIdentifier {
            bundleByPid[app.processIdentifier] = bid
        }
        if app.activationPolicy == .regular {
            regularAppsByPid[app.processIdentifier] = app
        }
    }

    let excludedOwners: Set<String> = [
        "Window Server", "Dock", "Control Center", "StewardBanner",
        "Notification Center", "Spotlight", "SystemUIServer", "Wallpaper"
    ]

    // 1. Identify which windows are visible on the CURRENT active macOS Space/Desktop
    var onScreenIds = Set<UInt32>()
    if let onScreenList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
        for item in onScreenList {
            if let layer = item[kCGWindowLayer as String] as? Int, layer == 0,
               let wn = item[kCGWindowNumber as String] as? Int {
                onScreenIds.insert(UInt32(wn))
            }
        }
    }

    // 2. Fetch ALL layer-0 windows across ALL macOS Spaces/Desktops
    let allOptions: CGWindowListOption = [.optionAll, .excludeDesktopElements]
    let allList = (CGWindowListCopyWindowInfo(allOptions, kCGNullWindowID) as? [[String: Any]]) ?? []
    var cgById: [UInt32: [String: Any]] = [:]
    for item in allList {
        guard let layer = item[kCGWindowLayer as String] as? Int, layer == 0,
              let wn = item[kCGWindowNumber as String] as? Int else { continue }
        cgById[UInt32(wn)] = item
    }

    var results: [WindowInfoOut] = []
    var seenWindowIds = Set<UInt32>()
    var seenSyntheticKeys = Set<String>()

    // 3. Accessibility pass across ALL running regular apps — enumerates every window across ALL Spaces/Desktops
    //    AND extracts kAXDocumentAttribute (exact open folder/file URL for VS Code, Antigravity, Cursor, Terminal, etc.)
    if AXIsProcessTrusted() {
        for (pid, app) in regularAppsByPid {
            let appName = app.localizedName ?? ""
            if appName.isEmpty || excludedOwners.contains(appName) { continue }
            let bundleId = app.bundleIdentifier ?? ""

            let appElem = AXUIElementCreateApplication(pid)
            var focusedWinRef: CFTypeRef?
            var focusedWid: CGWindowID = 0
            if pid == frontPid,
               AXUIElementCopyAttributeValue(appElem, kAXFocusedWindowAttribute as CFString, &focusedWinRef) == .success,
               let fw = focusedWinRef {
                _ = _AXUIElementGetWindow(fw as! AXUIElement, &focusedWid)
            }

            var winsRef: CFTypeRef?
            guard AXUIElementCopyAttributeValue(appElem, kAXWindowsAttribute as CFString, &winsRef) == .success,
                  let axWins = winsRef as? [AXUIElement] else {
                continue
            }

            for (idx, axWin) in axWins.enumerated() {
                let subrole = axString(axWin, kAXSubroleAttribute) ?? ""
                if subrole == "AXSystemDialog" || subrole == "AXFloatingWindow" { continue }

                let title = axString(axWin, kAXTitleAttribute) ?? ""
                let minimized = axBool(axWin, kAXMinimizedAttribute)
                let docPath = normalizeDocumentPath(axString(axWin, kAXDocumentAttribute))

                var wid: CGWindowID = 0
                let widErr = _AXUIElementGetWindow(axWin, &wid)
                let hasWid = (widErr == .success && wid != 0)

                var x = 0.0, y = 0.0, w = 0.0, h = 0.0
                if let (pt, sz) = axPointAndSize(axWin) {
                    x = Double(pt.x); y = Double(pt.y); w = Double(sz.width); h = Double(sz.height)
                } else if hasWid, let cg = cgById[wid], let bd = cg[kCGWindowBounds as String] as? [String: Any] {
                    x = (bd["X"] as? NSNumber)?.doubleValue ?? 0
                    y = (bd["Y"] as? NSNumber)?.doubleValue ?? 0
                    w = (bd["Width"] as? NSNumber)?.doubleValue ?? 0
                    h = (bd["Height"] as? NSNumber)?.doubleValue ?? 0
                }

                // Skip invisible/tiny helper windows unless minimized
                if !minimized && (w < 100 || h < 70) { continue }
                if title.isEmpty && subrole != "AXStandardWindow" && !minimized { continue }

                let idStr: String
                if hasWid {
                    if seenWindowIds.contains(wid) { continue }
                    seenWindowIds.insert(wid)
                    idStr = "mac-\(wid)"
                } else {
                    let key = "\(pid):\(title):\(Int(w))x\(Int(h))"
                    if seenSyntheticKeys.contains(key) { continue }
                    seenSyntheticKeys.insert(key)
                    idStr = "mac-ax-\(pid)-\(idx)"
                }

                let cgTitle = hasWid ? ((cgById[wid]?[kCGWindowName as String] as? String) ?? "") : ""
                let finalTitle = !title.isEmpty ? title : (!cgTitle.isEmpty ? cgTitle : appName)
                let isOnCurrent = hasWid ? (!minimized && onScreenIds.contains(wid)) : (!minimized && pid == frontPid)
                let isFocused = (pid == frontPid) && (focusedWid == 0 ? isOnCurrent : (hasWid && wid == focusedWid))

                results.append(WindowInfoOut(
                    id: idStr,
                    app: appName,
                    bundleId: bundleId,
                    pid: pid,
                    title: finalTitle,
                    x: x,
                    y: y,
                    width: w,
                    height: h,
                    focused: isFocused,
                    onCurrentSpace: isOnCurrent,
                    minimized: minimized,
                    documentPath: docPath
                ))
            }
        }
    }

    // 4. CGWindowList(.optionAll) sweep — catches any real windows across all Spaces whose app didn't expose them via AX
    for item in allList {
        guard let layer = item[kCGWindowLayer as String] as? Int, layer == 0 else { continue }
        guard let ownerName = item[kCGWindowOwnerName as String] as? String else { continue }
        guard let pid = item[kCGWindowOwnerPID as String] as? Int32 else { continue }
        guard let winNumber = item[kCGWindowNumber as String] as? Int else { continue }
        guard let boundsDict = item[kCGWindowBounds as String] as? [String: Any] else { continue }

        let wid = UInt32(winNumber)
        if seenWindowIds.contains(wid) { continue }
        if excludedOwners.contains(ownerName) { continue }
        // Only include windows belonging to regular GUI apps (eliminates background helper/ghost surfaces)
        guard regularAppsByPid[pid] != nil else { continue }

        let x = (boundsDict["X"] as? NSNumber)?.doubleValue ?? 0
        let y = (boundsDict["Y"] as? NSNumber)?.doubleValue ?? 0
        let w = (boundsDict["Width"] as? NSNumber)?.doubleValue ?? 0
        let h = (boundsDict["Height"] as? NSNumber)?.doubleValue ?? 0
        if w < 120 || h < 80 { continue }

        let title = (item[kCGWindowName as String] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let isOnCurrent = onScreenIds.contains(wid)
        // For off-space CG windows without AX confirmation, require a real title so Electron hidden backing buffers aren't listed
        if !isOnCurrent && title.isEmpty { continue }

        seenWindowIds.insert(wid)
        let bundleId = bundleByPid[pid] ?? ""
        results.append(WindowInfoOut(
            id: "mac-\(wid)",
            app: ownerName,
            bundleId: bundleId,
            pid: pid,
            title: title.isEmpty ? ownerName : title,
            x: x,
            y: y,
            width: w,
            height: h,
            focused: pid == frontPid && isOnCurrent,
            onCurrentSpace: isOnCurrent,
            minimized: false,
            documentPath: nil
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

/// Electron / Chromium apps keep their web-DOM Accessibility tree disabled until
/// AXManualAccessibility is enabled on the application AXUIElement.
/// NOTE: Avoid setting AXEnhancedUserInterface so VS Code / Electron don't show
/// "Screen reader usage detected" banners.
func enableManualAccessibility(_ appElem: AXUIElement) {
    AXUIElementSetAttributeValue(appElem, "AXManualAccessibility" as CFString, kCFBooleanTrue)
}

func waitForElectronAXTree(_ rootElem: AXUIElement) {
    // On first enable, Electron/Chromium takes ~200-400ms to populate its AXWebArea tree
    for _ in 0..<6 {
        let kids = axChildren(rootElem)
        var total = kids.count
        for k in kids.prefix(6) {
            total += axChildren(k).count
        }
        if total >= 8 {
            return
        }
        usleep(90_000)
    }
}

func parseCGWindowId(_ windowId: String?) -> UInt32? {
    guard let s = windowId, s.hasPrefix("mac-") else { return nil }
    let suffix = s.dropFirst(4)
    return UInt32(suffix)
}

func currentOnScreenWindowIds() -> Set<UInt32> {
    var onScreen = Set<UInt32>()
    if let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
        for item in list {
            if let layer = item[kCGWindowLayer as String] as? Int, layer == 0,
               let wn = item[kCGWindowNumber as String] as? Int {
                onScreen.insert(UInt32(wn))
            }
        }
    }
    return onScreen
}

func cgWindowInfo(for targetWid: UInt32) -> [String: Any]? {
    guard let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }
    for item in list {
        if let wn = item[kCGWindowNumber as String] as? Int, UInt32(wn) == targetWid {
            return item
        }
    }
    return nil
}

func findAXWindow(pid: Int32, windowId: String?) -> AXUIElement? {
    let appElem = AXUIElementCreateApplication(pid)
    var winsRef: CFTypeRef?
    let hasWins = AXUIElementCopyAttributeValue(appElem, kAXWindowsAttribute as CFString, &winsRef) == .success
    let axWins = (hasWins ? (winsRef as? [AXUIElement]) : nil) ?? []

    if let targetWid = parseCGWindowId(windowId) {
        for w in axWins {
            var wid: CGWindowID = 0
            if _AXUIElementGetWindow(w, &wid) == .success && wid == targetWid {
                return w
            }
        }
    } else if let s = windowId, s.hasPrefix("mac-ax-") {
        let parts = s.split(separator: "-")
        if let idxStr = parts.last, let idx = Int(idxStr), idx >= 0 && idx < axWins.count {
            return axWins[idx]
        }
    }

    var focusedWindowRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(appElem, kAXFocusedWindowAttribute as CFString, &focusedWindowRef) == .success,
       let fw = focusedWindowRef {
        return (fw as! AXUIElement)
    }
    return axWins.first
}

func readAX(pid: Int32, windowId: String? = nil) {
    let trusted = AXIsProcessTrusted()
    let appName = NSRunningApplication(processIdentifier: pid)?.localizedName ?? "Unknown"
    if !trusted {
        jsonOut(AXReadOut(pid: pid, app: appName, focusedTitle: "", text: "", dialogs: [], trusted: false))
        return
    }

    let appElem = AXUIElementCreateApplication(pid)
    enableManualAccessibility(appElem)

    let rootElem: AXUIElement = findAXWindow(pid: pid, windowId: windowId) ?? appElem
    waitForElectronAXTree(rootElem)
    let focusedTitle = axString(rootElem, kAXTitleAttribute) ?? ""

    var chunks: [String] = []
    var dialogs: [String] = []
    var visited = 0
    let maxNodes = 8000

    func walk(_ elem: AXUIElement, depth: Int) {
        if depth > 42 || visited > maxNodes { return }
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

    let joined = deduped.suffix(160).joined(separator: "\n")
    jsonOut(AXReadOut(
        pid: pid,
        app: appName,
        focusedTitle: focusedTitle,
        text: joined,
        dialogs: Array(Set(dialogs)),
        trusted: true
    ))
}

func inspectUI(pid: Int32, windowId: String? = nil, includeText: Bool = false) {
    let trusted = AXIsProcessTrusted()
    let appName = NSRunningApplication(processIdentifier: pid)?.localizedName ?? "Unknown"
    if !trusted {
        jsonOut(InspectUIOut(
            pid: pid, app: appName, windowId: windowId, windowTitle: "",
            windowX: 0, windowY: 0, windowWidth: 0, windowHeight: 0,
            trusted: false, elements: []
        ))
        return
    }

    let appElem = AXUIElementCreateApplication(pid)
    enableManualAccessibility(appElem)

    let rootElem: AXUIElement = findAXWindow(pid: pid, windowId: windowId) ?? appElem
    waitForElectronAXTree(rootElem)
    let winTitle = axString(rootElem, kAXTitleAttribute) ?? appName
    let (winPt, winSz) = axPointAndSize(rootElem) ?? (CGPoint.zero, CGSize.zero)

    let interactiveRoles: Set<String> = [
        "AXButton", "AXTextArea", "AXTextField", "AXComboBox", "AXPopUpButton",
        "AXMenuButton", "AXMenuItem", "AXTab", "AXRadioButton", "AXCheckBox",
        "AXLink", "AXRow", "AXCell", "AXList", "AXOutline", "AXDisclosureTriangle",
        "AXToolbar", "AXGroup", "AXGenericElement"
    ]
    let textRoles: Set<String> = ["AXStaticText", "AXHeading"]

    var elements: [UIElementOut] = []
    var visited = 0
    let maxNodes = 12000
    let maxElements = 900

    func walk(_ elem: AXUIElement, depth: Int) {
        if depth > 48 || visited > maxNodes || elements.count >= maxElements { return }
        visited += 1

        let role = axString(elem, kAXRoleAttribute) ?? ""
        let subrole = axString(elem, kAXSubroleAttribute) ?? ""
        let title = axString(elem, kAXTitleAttribute) ?? ""
        let desc = axString(elem, kAXDescriptionAttribute) ?? ""
        let help = axString(elem, kAXHelpAttribute) ?? ""
        let value = axString(elem, kAXValueAttribute) ?? ""
        let domId = axString(elem, "AXDOMIdentifier") ?? ""

        let isTextRole = textRoles.contains(role)
        let isInteractive = interactiveRoles.contains(role)
        let hasMeaningfulLabel = !title.isEmpty || !desc.isEmpty || !help.isEmpty || !domId.isEmpty

        let shouldInclude: Bool
        if role == "AXTextArea" || role == "AXTextField" || role == "AXComboBox" {
            shouldInclude = true
        } else if role == "AXGroup" || role == "AXGenericElement" || role == "AXToolbar" || role == "AXList" || role == "AXOutline" {
            // Only include container/group elements when explicitly clickable or labeled (e.g. role=button/listitem in Electron)
            var actionsRef: CFArray?
            let hasPress: Bool
            if AXUIElementCopyActionNames(elem, &actionsRef) == .success, let actions = actionsRef as? [String] {
                hasPress = actions.contains(kAXPressAction as String)
            } else {
                hasPress = false
            }
            shouldInclude = (hasPress || subrole == "AXTabButton" || subrole == "AXApplicationDialog") && hasMeaningfulLabel
        } else if isInteractive {
            shouldInclude = hasMeaningfulLabel || role == "AXButton" || role == "AXMenuItem" || role == "AXRow"
        } else if includeText && isTextRole {
            shouldInclude = !value.isEmpty || !title.isEmpty
        } else {
            shouldInclude = false
        }

        if shouldInclude, let (pt, sz) = axPointAndSize(elem), sz.width >= 4 && sz.height >= 4 {
            let enabled = axBool(elem, kAXEnabledAttribute)
            let focused = axBool(elem, kAXFocusedAttribute)
            let selected = axBool(elem, kAXSelectedAttribute)
            elements.append(UIElementOut(
                role: role,
                subrole: subrole,
                title: String(title.prefix(160)),
                description: String(desc.prefix(160)),
                help: String(help.prefix(160)),
                value: String(value.prefix(200)),
                domId: String(domId.prefix(80)),
                x: Double(pt.x),
                y: Double(pt.y),
                width: Double(sz.width),
                height: Double(sz.height),
                enabled: enabled,
                focused: focused,
                selected: selected
            ))
        }

        for child in axChildren(elem) {
            walk(child, depth: depth + 1)
        }
    }

    walk(rootElem, depth: 0)
    jsonOut(InspectUIOut(
        pid: pid,
        app: appName,
        windowId: windowId,
        windowTitle: winTitle,
        windowX: Double(winPt.x),
        windowY: Double(winPt.y),
        windowWidth: Double(winSz.width),
        windowHeight: Double(winSz.height),
        trusted: true,
        elements: elements
    ))
}

func clickElement(pid: Int32, windowId: String?, specJson: String) {
    guard AXIsProcessTrusted() else {
        jsonOut(ClickElementOut(clicked: false, method: "none", role: "", label: "", x: 0, y: 0, width: 0, height: 0, reason: "not_trusted"))
        return
    }
    guard let data = specJson.data(using: .utf8),
          let spec = try? JSONDecoder().decode(ClickSpec.self, from: data) else {
        jsonOut(ClickElementOut(clicked: false, method: "none", role: "", label: "", x: 0, y: 0, width: 0, height: 0, reason: "invalid_spec_json"))
        return
    }

    let appElem = AXUIElementCreateApplication(pid)
    enableManualAccessibility(appElem)

    let rootElem: AXUIElement = findAXWindow(pid: pid, windowId: windowId) ?? appElem
    waitForElectronAXTree(rootElem)
    let (winPt, winSz) = axPointAndSize(rootElem) ?? (CGPoint.zero, CGSize(width: 1440, height: 900))
    let safeW = max(1.0, Double(winSz.width))
    let safeH = max(1.0, Double(winSz.height))

    let wantedRoles = Set((spec.roles ?? []).map { $0.lowercased() })
    let exactLabels = (spec.exactLabels ?? []).map { $0.lowercased().trimmingCharacters(in: .whitespacesAndNewlines) }
    let containsLabels = (spec.containsLabels ?? []).map { $0.lowercased().trimmingCharacters(in: .whitespacesAndNewlines) }
    let excludeLabels = (spec.excludeLabels ?? []).map { $0.lowercased().trimmingCharacters(in: .whitespacesAndNewlines) }
    let domIds = Set((spec.domIds ?? []).map { $0.lowercased() })

    struct Candidate {
        let elem: AXUIElement
        let role: String
        let label: String
        let pt: CGPoint
        let sz: CGSize
    }

    var matches: [Candidate] = []
    var visited = 0
    let maxNodes = 12000

    let stopAtCount: Int? = (spec.preferLast == true) ? nil : ((spec.index ?? 0) + 1)

    func walk(_ elem: AXUIElement, depth: Int) {
        if depth > 48 || visited > maxNodes { return }
        if let limit = stopAtCount, matches.count >= limit { return }
        visited += 1

        let role = axString(elem, kAXRoleAttribute) ?? ""
        if wantedRoles.isEmpty || wantedRoles.contains(role.lowercased()) {
            let title = axString(elem, kAXTitleAttribute) ?? ""
            let desc = axString(elem, kAXDescriptionAttribute) ?? ""
            let help = axString(elem, kAXHelpAttribute) ?? ""
            let val = axString(elem, kAXValueAttribute) ?? ""
            let domId = axString(elem, "AXDOMIdentifier") ?? ""
            let fields = [title, desc, help, val].map { $0.lowercased().trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            let primaryLabel = !title.isEmpty ? title : (!desc.isEmpty ? desc : (!help.isEmpty ? help : val))

            let excluded = !excludeLabels.isEmpty && fields.contains(where: { f in excludeLabels.contains(where: { f.contains($0) }) })
            if !excluded {
                var matched = true
                if !domIds.isEmpty {
                    matched = matched && domIds.contains(domId.lowercased())
                }
                if !exactLabels.isEmpty {
                    matched = matched && fields.contains(where: { exactLabels.contains($0) })
                }
                if !containsLabels.isEmpty {
                    matched = matched && fields.contains(where: { f in containsLabels.contains(where: { f.contains($0) }) })
                }
                if matched, let (pt, sz) = axPointAndSize(elem), sz.width >= 4 && sz.height >= 4 {
                    let cxRatio = (Double(pt.x) + Double(sz.width) * 0.5 - Double(winPt.x)) / safeW
                    let cyRatio = (Double(pt.y) + Double(sz.height) * 0.5 - Double(winPt.y)) / safeH
                    let inRegion =
                        (spec.minXRatio == nil || cxRatio >= spec.minXRatio!) &&
                        (spec.maxXRatio == nil || cxRatio <= spec.maxXRatio!) &&
                        (spec.minYRatio == nil || cyRatio >= spec.minYRatio!) &&
                        (spec.maxYRatio == nil || cyRatio <= spec.maxYRatio!)
                    if inRegion {
                        matches.append(Candidate(elem: elem, role: role, label: primaryLabel, pt: pt, sz: sz))
                    }
                }
            }
        }

        for child in axChildren(elem) {
            walk(child, depth: depth + 1)
        }
    }

    walk(rootElem, depth: 0)

    guard !matches.isEmpty else {
        jsonOut(ClickElementOut(clicked: false, method: "none", role: "", label: "", x: 0, y: 0, width: 0, height: 0, reason: "no_matching_element"))
        return
    }

    let chosen: Candidate
    if let idx = spec.index, idx >= 0 && idx < matches.count {
        chosen = matches[idx]
    } else if spec.preferLast == true {
        chosen = matches[matches.count - 1]
    } else {
        chosen = matches[0]
    }

    let cx = Double(chosen.pt.x + chosen.sz.width * 0.5)
    let cy = Double(chosen.pt.y + chosen.sz.height * 0.5)
    let dbl = spec.doubleClick == true

    if spec.forceMouseClick == true || dbl {
        clickAt(x: cx, y: cy, doubleClick: dbl)
        jsonOut(ClickElementOut(
            clicked: true, method: dbl ? "mouse_double_click" : "mouse_click",
            role: chosen.role, label: chosen.label,
            x: cx, y: cy, width: Double(chosen.sz.width), height: Double(chosen.sz.height),
            reason: nil
        ))
        return
    }

    if AXUIElementPerformAction(chosen.elem, kAXPressAction as CFString) == .success {
        jsonOut(ClickElementOut(
            clicked: true, method: "ax_press",
            role: chosen.role, label: chosen.label,
            x: cx, y: cy, width: Double(chosen.sz.width), height: Double(chosen.sz.height),
            reason: nil
        ))
    } else {
        clickAt(x: cx, y: cy, doubleClick: false)
        jsonOut(ClickElementOut(
            clicked: true, method: "mouse_click_fallback",
            role: chosen.role, label: chosen.label,
            x: cx, y: cy, width: Double(chosen.sz.width), height: Double(chosen.sz.height),
            reason: nil
        ))
    }
}

/// Locates the lowest/primary editable text composer (AXTextArea / AXTextField) inside the app's
/// specific window and focuses it (setting AXFocused + clicking its center if needed) so relay typing
/// lands directly in the chat input even if focus had drifted elsewhere.
func focusChatInput(pid: Int32, windowId: String? = nil) {
    guard AXIsProcessTrusted() else {
        print("{\"focused\":false,\"reason\":\"not_trusted\"}")
        return
    }
    _ = focusPid(pid, windowId: windowId, bundleId: nil, printResult: false)
    usleep(120_000)

    let appElem = AXUIElementCreateApplication(pid)
    enableManualAccessibility(appElem)

    let rootElem: AXUIElement = findAXWindow(pid: pid, windowId: windowId) ?? appElem
    waitForElectronAXTree(rootElem)

    var bestElem: AXUIElement?
    var bestScore: Double = -1
    var bestCenter: CGPoint?
    var bestRole = ""
    var bestLabel = ""
    var visited = 0

    func walk(_ elem: AXUIElement, depth: Int) {
        if depth > 48 || visited > 10000 { return }
        visited += 1
        let role = axString(elem, kAXRoleAttribute) ?? ""
        let subrole = axString(elem, kAXSubroleAttribute) ?? ""
        let desc = (axString(elem, kAXDescriptionAttribute) ?? "").lowercased()
        let title = (axString(elem, kAXTitleAttribute) ?? "").lowercased()
        let help = (axString(elem, kAXHelpAttribute) ?? "").lowercased()
        let combined = "\(title) \(desc) \(help)"
        if (role == "AXTextArea" || role == "AXTextField" || role == "AXComboBox") && subrole != "AXSearchField" {
            // Skip find/search inputs and command palettes
            let looksLikeSearch = combined.contains("search") || combined.contains("find") || combined.contains("filter")
            var settable = DarwinBoolean(false)
            AXUIElementIsAttributeSettable(elem, kAXValueAttribute as CFString, &settable)
            if !looksLikeSearch, (settable.boolValue || role == "AXTextArea"), let (pt, sz) = axPointAndSize(elem), sz.width >= 100 && sz.height >= 18 {
                let chatBonus: Double = (combined.contains("chat") || combined.contains("ask") || combined.contains("message") || combined.contains("prompt") || combined.contains("follow")) ? 450 : 0
                let score = Double(pt.y) + Double(sz.width) * 0.25 + (role == "AXTextArea" ? 250 : 0) + chatBonus
                if score > bestScore {
                    bestScore = score
                    bestElem = elem
                    bestCenter = CGPoint(x: pt.x + sz.width * 0.5, y: pt.y + sz.height * 0.5)
                    bestRole = role
                    bestLabel = title.isEmpty ? desc : title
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
        let safeLabel = bestLabel.replacingOccurrences(of: "\"", with: "'")
        print("{\"focused\":true,\"role\":\"\(bestRole)\",\"label\":\"\(safeLabel)\"}")
    } else {
        print("{\"focused\":false,\"reason\":\"no_editable_input_found\"}")
    }
}

/// Finds an AXButton matching any comma-separated label inside a target app's specific window/dialog and presses it.
func clickButton(pid: Int32, labelsCsv: String, windowId: String? = nil) {
    guard AXIsProcessTrusted() else {
        print("{\"clicked\":false,\"reason\":\"not_trusted\"}")
        return
    }
    let wanted = labelsCsv.lowercased().split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
    let appElem = AXUIElementCreateApplication(pid)
    enableManualAccessibility(appElem)
    usleep(80_000)
    let rootElem: AXUIElement = findAXWindow(pid: pid, windowId: windowId) ?? appElem
    var visited = 0
    var clickedLabel: String?

    func walk(_ elem: AXUIElement, depth: Int) {
        if clickedLabel != nil || depth > 22 || visited > 2000 { return }
        visited += 1
        let role = axString(elem, kAXRoleAttribute) ?? ""
        if role == "AXButton" {
            let candidates = [
                axString(elem, kAXTitleAttribute)?.lowercased() ?? "",
                axString(elem, kAXDescriptionAttribute)?.lowercased() ?? "",
                axString(elem, kAXHelpAttribute)?.lowercased() ?? ""
            ].filter { !$0.isEmpty }
            if let hit = candidates.first(where: { c in wanted.contains(c) }) {
                if AXUIElementPerformAction(elem, kAXPressAction as CFString) == .success {
                    clickedLabel = hit
                    return
                }
                if let (pt, sz) = axPointAndSize(elem) {
                    clickAt(x: Double(pt.x + sz.width / 2), y: Double(pt.y + sz.height / 2), doubleClick: false)
                    clickedLabel = hit
                    return
                }
            }
        }
        for child in axChildren(elem) {
            walk(child, depth: depth + 1)
        }
    }

    walk(rootElem, depth: 0)
    if let lbl = clickedLabel {
        print("{\"clicked\":true,\"label\":\"\(lbl.replacingOccurrences(of: "\"", with: "'"))\"}")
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

private let STEWARD_SYNTHETIC_EVENT_TAG: Int64 = 0x53545744 // "STWD"

func makeSyntheticEventSource() -> CGEventSource? {
    let src = CGEventSource(stateID: .privateState)
    src?.userData = STEWARD_SYNTHETIC_EVENT_TAG
    return src
}

func touchSyntheticActivityMarker() {
    let home = ProcessInfo.processInfo.environment["STEWARD_HOME"] ?? (NSHomeDirectory() + "/.steward")
    let dir = home + "/.synthetic-activity"
    let lastPath = dir + "/last"
    let fm = FileManager.default
    try? fm.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let nowMs = String(Int64(Date().timeIntervalSince1970 * 1000)) + "\n"
    try? nowMs.write(toFile: lastPath, atomically: true, encoding: .utf8)
}

func idleTime() {
    // Query hardware HID state (.hidSystemState) for deliberate physical input only
    // (keyboard press, mouse click, scroll wheel). Excludes .mouseMoved to avoid false
    // positives from Space switches, window focus cursor warps, and optical mouse jitter,
    // and avoids .combinedSessionState so session-level synthetic events are ignored.
    let types: [CGEventType] = [.leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown, .scrollWheel]
    var minIdle = Double.greatestFiniteMagnitude
    for t in types {
        let sec = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: t)
        if sec.isFinite && sec >= 0 && sec < minIdle {
            minIdle = sec
        }
    }
    if minIdle == Double.greatestFiniteMagnitude { minIdle = 9999 }
    print(String(format: "%.2f", minIdle))
}

func moveCursor(x: Double, y: Double) {
    let src = makeSyntheticEventSource()
    let pt = CGPoint(x: x, y: y)
    let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left)
    move?.post(tap: .cghidEventTap)
    usleep(20_000)
}

func clickAt(x: Double, y: Double, doubleClick: Bool, rightClick: Bool = false) {
    let src = makeSyntheticEventSource()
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
    let src = makeSyntheticEventSource()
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
    let src = makeSyntheticEventSource()
    if let x = x, let y = y {
        moveCursor(x: x, y: y)
        usleep(40_000)
    }
    let ev = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 1, wheel1: dy, wheel2: 0, wheel3: 0)
    ev?.post(tap: .cghidEventTap)
    usleep(15_000)
}

func typeUnicode(_ text: String, pressEnter: Bool) {
    let src = makeSyntheticEventSource()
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
    let src = makeSyntheticEventSource()
    let down = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: true)
    down?.flags = flags
    let up = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: false)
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
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
        "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26,
        "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
        "return": 36, "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42,
        ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50,
        "backspace": 51, "escape": 53, "esc": 53, "delete": 117,
        "left": 123, "right": 124, "down": 125, "up": 126,
        "home": 115, "pageup": 116, "end": 119, "pagedown": 121,
        "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
        "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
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

func checkFocusState(pid: Int32, windowId: String?) -> FocusStatusOut {
    let frontApp = NSWorkspace.shared.frontmostApplication
    let frontPid = frontApp?.processIdentifier ?? -1
    let frontName = frontApp?.localizedName ?? ""
    let onScreenIds = currentOnScreenWindowIds()

    var windowExists = false
    var onCurrentSpace = false
    var minimized = false
    var windowTitle = ""
    var x = 0.0, y = 0.0, w = 0.0, h = 0.0

    let targetWid = parseCGWindowId(windowId)
    if let wid = targetWid {
        if let cg = cgWindowInfo(for: wid) {
            windowExists = true
            onCurrentSpace = onScreenIds.contains(wid)
            windowTitle = (cg[kCGWindowName as String] as? String) ?? ""
            if let bd = cg[kCGWindowBounds as String] as? [String: Any] {
                x = (bd["X"] as? NSNumber)?.doubleValue ?? 0
                y = (bd["Y"] as? NSNumber)?.doubleValue ?? 0
                w = (bd["Width"] as? NSNumber)?.doubleValue ?? 0
                h = (bd["Height"] as? NSNumber)?.doubleValue ?? 0
            }
        }
    } else if NSRunningApplication(processIdentifier: pid) != nil {
        windowExists = true
    }

    var focusedWindowMatches = (frontPid == pid)
    var axConfirmedFocusedWindow = false
    if AXIsProcessTrusted() {
        let appElem = AXUIElementCreateApplication(pid)
        if let axWin = findAXWindow(pid: pid, windowId: windowId) {
            windowExists = true
            minimized = axBool(axWin, kAXMinimizedAttribute)
            if let t = axString(axWin, kAXTitleAttribute) {
                windowTitle = t
            }
            if let (pt, sz) = axPointAndSize(axWin) {
                x = Double(pt.x); y = Double(pt.y); w = Double(sz.width); h = Double(sz.height)
            }
            if targetWid == nil {
                onCurrentSpace = !minimized && frontPid == pid
            }
        }
        if frontPid == pid, let targetWid = targetWid {
            var focusedWinRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(appElem, kAXFocusedWindowAttribute as CFString, &focusedWinRef) == .success,
               let fw = focusedWinRef {
                var fwid: CGWindowID = 0
                if _AXUIElementGetWindow(fw as! AXUIElement, &fwid) == .success && fwid != 0 {
                    focusedWindowMatches = (fwid == targetWid)
                    axConfirmedFocusedWindow = (fwid == targetWid)
                }
            }
        }
    }

    // If AX confirms this exact window is the focused window of the frontmost app and not minimized,
    // macOS considers it active on the current Space (even if a fullscreen overlay temporarily shifts CGWindowLayer).
    let effectiveOnCurrentSpace = onCurrentSpace || (axConfirmedFocusedWindow && !minimized)
    let isFocused = (frontPid == pid) && focusedWindowMatches && !minimized && (targetWid == nil ? true : effectiveOnCurrentSpace)
    let reason: String?
    if isFocused {
        reason = nil
    } else if !windowExists {
        reason = "window_not_found"
    } else if frontPid != pid {
        reason = "frontmost_is_\(frontName.isEmpty ? String(frontPid) : frontName)"
    } else if minimized {
        reason = "window_minimized"
    } else if targetWid != nil && !effectiveOnCurrentSpace {
        reason = "window_on_other_space"
    } else if !focusedWindowMatches {
        reason = "different_window_focused_in_app"
    } else {
        reason = "focus_unverified"
    }

    return FocusStatusOut(
        focused: isFocused,
        verified: isFocused,
        frontmostPid: frontPid,
        frontmostApp: frontName,
        targetPid: pid,
        targetWindowId: windowId,
        windowExists: windowExists,
        onCurrentSpace: effectiveOnCurrentSpace,
        minimized: minimized,
        windowTitle: windowTitle,
        x: x,
        y: y,
        width: w,
        height: h,
        reason: reason
    )
}

func raiseTargetAXWindow(pid: Int32, windowId: String?) {
    guard AXIsProcessTrusted() else { return }
    let appElem = AXUIElementCreateApplication(pid)
    AXUIElementSetAttributeValue(appElem, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    if let axWin = findAXWindow(pid: pid, windowId: windowId) {
        if axBool(axWin, kAXMinimizedAttribute) {
            AXUIElementSetAttributeValue(axWin, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
            usleep(120_000)
        }
        AXUIElementSetAttributeValue(axWin, kAXMainAttribute as CFString, kCFBooleanTrue)
        AXUIElementSetAttributeValue(axWin, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        AXUIElementPerformAction(axWin, kAXRaiseAction as CFString)
    }
}

@discardableResult
func focusPid(_ pid: Int32, windowId: String? = nil, bundleId: String? = nil, printResult: Bool = true) -> FocusStatusOut {
    // 1. Unminimize and raise target window first if accessible
    raiseTargetAXWindow(pid: pid, windowId: windowId)

    // 2. Activate application via NSRunningApplication (activating across Spaces)
    if let app = NSRunningApplication(processIdentifier: pid) {
        if app.isHidden {
            app.unhide()
        }
        app.activate(options: [.activateAllWindows])
    }

    // 3. If app has a bundleId or running URL and did not switch immediately (common across Spaces),
    //    re-raise target AXWindow and trigger activation via System Events / open -b
    usleep(140_000)
    raiseTargetAXWindow(pid: pid, windowId: windowId)

    var state = checkFocusState(pid: pid, windowId: windowId)
    if !state.verified {
        // Use LaunchServices / open -b to force macOS Space switch when background activation is ignored
        let resolvedBundleId = (bundleId?.isEmpty == false ? bundleId : nil) ?? NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
        if let bid = resolvedBundleId {
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            proc.arguments = ["-b", bid]
            try? proc.run()
            proc.waitUntilExit()
        }
        usleep(180_000)
        raiseTargetAXWindow(pid: pid, windowId: windowId)
    }

    // 4. Poll up to 2.0s for macOS Space-switch animation to complete and target window to genuinely appear onScreen in CGWindowList
    let targetWid = parseCGWindowId(windowId)
    for _ in 0..<20 {
        state = checkFocusState(pid: pid, windowId: windowId)
        let cgOnScreen = targetWid == nil ? true : currentOnScreenWindowIds().contains(targetWid!)
        if state.verified && cgOnScreen {
            break
        }
        if state.frontmostPid == pid && !cgOnScreen {
            raiseTargetAXWindow(pid: pid, windowId: windowId)
        }
        usleep(100_000)
    }

    // 5. Wait for macOS Space-slide animation to settle (bounds stop sliding and window center is on-screen)
    if state.verified {
        let screenFrame = NSScreen.main?.frame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        var prevX = state.x
        var prevY = state.y
        var stableTicks = 0
        for _ in 0..<14 {
            usleep(80_000)
            let next = checkFocusState(pid: pid, windowId: windowId)
            let cgOnScreen = targetWid == nil ? true : currentOnScreenWindowIds().contains(targetWid!)
            let centerX = next.x + next.width * 0.5
            let onDisplay = next.width <= 0 || (centerX >= Double(screenFrame.minX) - 40 && centerX <= Double(screenFrame.maxX) + 40)
            let moved = abs(next.x - prevX) > 2.0 || abs(next.y - prevY) > 2.0
            prevX = next.x
            prevY = next.y
            state = next
            if next.verified && cgOnScreen && onDisplay && !moved {
                stableTicks += 1
                if stableTicks >= 2 {
                    break
                }
            } else {
                stableTicks = 0
            }
        }
    }

    if printResult {
        jsonOut(state)
    }
    return state
}

func requireAccessibility(_ action: String) {
    if !AXIsProcessTrusted() {
        fputs("Accessibility permission is required for '\(action)'. Grant Accessibility access to Steward in System Settings → Privacy & Security → Accessibility.\n", stderr)
        exit(2)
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
    let winIdArg = args.count >= 4 && !args[3].isEmpty ? args[3] : nil
    readAX(pid: pid, windowId: winIdArg)
case "inspect-ui":
    guard args.count >= 3, let pid = Int32(args[2]) else { exit(1) }
    let winIdArg = args.count >= 4 && !args[3].isEmpty && args[3] != "--all" ? args[3] : nil
    let includeText = args.contains("--all")
    inspectUI(pid: pid, windowId: winIdArg, includeText: includeText)
case "click-element":
    requireAccessibility("click-element")
    guard args.count >= 5, let pid = Int32(args[2]) else { exit(1) }
    let winIdArg = args[3].isEmpty ? nil : args[3]
    touchSyntheticActivityMarker()
    clickElement(pid: pid, windowId: winIdArg, specJson: args[4])
    touchSyntheticActivityMarker()
case "verify-focus":
    guard args.count >= 3, let pid = Int32(args[2]) else { exit(1) }
    let winIdArg = args.count >= 4 && !args[3].isEmpty ? args[3] : nil
    jsonOut(checkFocusState(pid: pid, windowId: winIdArg))
case "focus-chat-input":
    guard args.count >= 3, let pid = Int32(args[2]) else { exit(1) }
    let winIdArg = args.count >= 4 && !args[3].isEmpty ? args[3] : nil
    touchSyntheticActivityMarker()
    focusChatInput(pid: pid, windowId: winIdArg)
    touchSyntheticActivityMarker()
case "click-button":
    guard args.count >= 4, let pid = Int32(args[2]) else { exit(1) }
    let winIdArg = args.count >= 5 && !args[4].isEmpty ? args[4] : nil
    touchSyntheticActivityMarker()
    clickButton(pid: pid, labelsCsv: args[3], windowId: winIdArg)
    touchSyntheticActivityMarker()
case "ocr":
    guard args.count >= 3 else { exit(1) }
    runOCR(imagePath: args[2])
case "idle-time":
    idleTime()
case "move":
    requireAccessibility("move")
    guard args.count >= 4, let x = Double(args[2]), let y = Double(args[3]) else { exit(1) }
    touchSyntheticActivityMarker()
    moveCursor(x: x, y: y)
    touchSyntheticActivityMarker()
case "click":
    requireAccessibility("click")
    guard args.count >= 4, let x = Double(args[2]), let y = Double(args[3]) else { exit(1) }
    let dbl = args.count >= 5 && args[4] == "double"
    touchSyntheticActivityMarker()
    clickAt(x: x, y: y, doubleClick: dbl)
    touchSyntheticActivityMarker()
case "right-click":
    requireAccessibility("right-click")
    guard args.count >= 4, let x = Double(args[2]), let y = Double(args[3]) else { exit(1) }
    touchSyntheticActivityMarker()
    clickAt(x: x, y: y, doubleClick: false, rightClick: true)
    touchSyntheticActivityMarker()
case "drag":
    requireAccessibility("drag")
    guard args.count >= 6,
          let x1 = Double(args[2]), let y1 = Double(args[3]),
          let x2 = Double(args[4]), let y2 = Double(args[5]) else { exit(1) }
    let steps = args.count >= 7 ? (Int(args[6]) ?? 25) : 25
    touchSyntheticActivityMarker()
    dragFromTo(x1: x1, y1: y1, x2: x2, y2: y2, steps: steps)
    touchSyntheticActivityMarker()
case "scroll":
    requireAccessibility("scroll")
    guard args.count >= 3, let dy = Int32(args[2]) else { exit(1) }
    touchSyntheticActivityMarker()
    if args.count >= 5, let x = Double(args[3]), let y = Double(args[4]) {
        scrollWheel(dy: dy, x: x, y: y)
    } else {
        scrollWheel(dy: dy)
    }
    touchSyntheticActivityMarker()
case "type":
    requireAccessibility("type")
    guard args.count >= 3 else { exit(1) }
    let enter = args.contains("--enter")
    touchSyntheticActivityMarker()
    typeText(args[2], pressEnter: enter)
    touchSyntheticActivityMarker()
case "type-unicode":
    requireAccessibility("type-unicode")
    guard args.count >= 3 else { exit(1) }
    let enter = args.contains("--enter")
    touchSyntheticActivityMarker()
    typeUnicode(args[2], pressEnter: enter)
    touchSyntheticActivityMarker()
case "hotkey":
    requireAccessibility("hotkey")
    guard args.count >= 3 else { exit(1) }
    touchSyntheticActivityMarker()
    sendHotkey(args[2])
    touchSyntheticActivityMarker()
case "focus":
    guard args.count >= 3, let pid = Int32(args[2]) else { exit(1) }
    let winIdArg = args.count >= 4 && !args[3].isEmpty ? args[3] : nil
    let bundleIdArg = args.count >= 5 && !args[4].isEmpty ? args[4] : nil
    touchSyntheticActivityMarker()
    let focusRes = focusPid(pid, windowId: winIdArg, bundleId: bundleIdArg, printResult: true)
    touchSyntheticActivityMarker()
    if !focusRes.verified {
        exit(3)
    }
default:
    fputs("Unknown command: \(args[1])\n", stderr)
    exit(1)
}
