import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation
import IOKit
import IOKit.ps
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
    var hidden: Bool? = nil
    var fullscreen: Bool? = nil
    var spaceIndex: Int? = nil
    var activeSpaceIndex: Int? = nil
    let documentPath: String?
}

struct DisplayBoundsOut: Codable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
    let scale: Double
    let isMain: Bool
}

struct ScreenBoundsOut: Codable {
    let width: Double
    let height: Double
    var screens: [DisplayBoundsOut]? = nil
    var screenLocked: Bool? = nil
}

struct AXReadOut: Codable {
    let pid: Int32
    let app: String
    let windowId: String?
    let matchedWindow: Bool
    let focusedTitle: String
    let text: String
    let dialogs: [String]
    let trusted: Bool
    let error: String?
    var truncated: Bool? = nil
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
    let valueReadable: Bool?
    let domId: String
    let identifier: String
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
    let matchedWindow: Bool
    let windowTitle: String
    let windowX: Double
    let windowY: Double
    let windowWidth: Double
    let windowHeight: Double
    let trusted: Bool
    let elements: [UIElementOut]
    let error: String?
    var truncated: Bool? = nil
}

struct ElementFrame: Codable, Equatable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

struct ClickPoint: Codable, Equatable {
    let x: Double
    let y: Double
}

struct StringOrArray: Decodable {
    let values: [String]
    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let single = try? container.decode(String.self) {
            self.values = [single]
        } else if let arr = try? container.decode([String].self) {
            self.values = arr
        } else {
            throw DecodingError.typeMismatch(
                String.self,
                DecodingError.Context(codingPath: decoder.codingPath, debugDescription: "Expected String or [String]")
            )
        }
    }
}

struct ClickSpecRegion: Decodable {
    let minX: Double?
    let maxX: Double?
    let minY: Double?
    let maxY: Double?
}

struct ClickSpec: Decodable {
    let role: StringOrArray?
    let roles: StringOrArray?
    let subrole: StringOrArray?
    let subroles: StringOrArray?
    let title: StringOrArray?
    let titles: StringOrArray?
    let titleContains: StringOrArray?
    let description: StringOrArray?
    let descriptions: StringOrArray?
    let descriptionContains: StringOrArray?
    let help: StringOrArray?
    let helpContains: StringOrArray?
    let label: StringOrArray?
    let labels: StringOrArray?
    let labelContains: StringOrArray?
    let exactLabels: StringOrArray?
    let containsLabels: StringOrArray?
    let excludeLabels: StringOrArray?
    let identifier: StringOrArray?
    let identifiers: StringOrArray?
    let domId: StringOrArray?
    let domIds: StringOrArray?
    let minXRatio: Double?
    let maxXRatio: Double?
    let minYRatio: Double?
    let maxYRatio: Double?
    let region: ClickSpecRegion?
    let preferLast: Bool?
    let index: Int?
    let forceMouseClick: Bool?
    let doubleClick: Bool?
}

struct ElementSnapshot: Codable {
    let treeIndex: Int?
    let role: String
    let subrole: String?
    let title: String?
    let description: String?
    let help: String?
    let value: String?
    let identifier: String?
    let domId: String?
    let enabled: Bool?
    let hidden: Bool?
    let focused: Bool?
    let selected: Bool?
    let frame: ElementFrame?
}

struct ClickElementFixture: Decodable {
    let windowFrame: ElementFrame?
    let elements: [ElementSnapshot]
}

struct ElementCandidateOut: Codable {
    let role: String
    let subrole: String
    let title: String
    let description: String
    let help: String
    let identifier: String
    let domId: String
    let enabled: Bool
    let visible: Bool
    let frame: ElementFrame?
    let usableFrame: Bool
    let clickPoint: ClickPoint?
    let reason: String?
}

struct ClickElementOut: Codable {
    let ok: Bool
    let clicked: Bool
    let method: String
    let role: String
    let label: String
    let x: Double
    let y: Double
    let width: Double
    let height: Double
    let matchCount: Int
    let clickedElement: ElementCandidateOut?
    let reason: String?
    let error: String?
    let candidates: [ElementCandidateOut]?
    var delta: UiDeltaOut? = nil
}

struct FocusChatInputOut: Codable {
    let focused: Bool
    let role: String?
    let label: String?
    let windowId: String?
    let reason: String?
}

struct ClickButtonOut: Codable {
    let clicked: Bool
    let label: String?
    let windowId: String?
    let reason: String?
}

struct PowerStateOut: Codable {
    let lidClosed: Bool
    let thermalState: String
    let powerSource: String
    let batteryPercent: Int?
    let sleepDisabled: Bool
    var screenLocked: Bool? = nil
}

func isScreenLockedNow() -> Bool {
    guard let dict = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
    if let locked = dict["CGSSessionScreenIsLocked"] as? Bool { return locked }
    if let lockedNum = dict["CGSSessionScreenIsLocked"] as? NSNumber { return lockedNum.boolValue }
    return false
}

struct SpaceTopology {
    let activeSpaceIndex: Int?
    let spaceIndexBySpaceId: [UInt64: Int]
    let connId: UInt32
    let copySpacesForWindows: (@convention(c) (UInt32, Int32, CFArray) -> Unmanaged<CFArray>?)?

    func spaceIndex(forWindow wid: CGWindowID) -> Int? {
        guard let fn = copySpacesForWindows, connId != 0, !spaceIndexBySpaceId.isEmpty else { return nil }
        let arr = [NSNumber(value: wid)] as CFArray
        guard let res = fn(connId, 0x7, arr)?.takeRetainedValue() as? [NSNumber] else { return nil }
        for n in res {
            if let idx = spaceIndexBySpaceId[n.uint64Value] {
                return idx
            }
        }
        return nil
    }
}

func querySpaceTopology() -> SpaceTopology? {
    let handle = dlopen(nil, RTLD_NOW)
    defer { if handle != nil { dlclose(handle) } }
    guard let mainSym = dlsym(handle, "CGSMainConnectionID"),
          let spacesSym = dlsym(handle, "CGSCopyManagedDisplaySpaces"),
          let winSpacesSym = dlsym(handle, "CGSCopySpacesForWindows") else {
        return nil
    }
    typealias MainConnFn = @convention(c) () -> UInt32
    typealias CopyDisplaySpacesFn = @convention(c) (UInt32) -> Unmanaged<CFArray>?
    typealias CopySpacesForWinFn = @convention(c) (UInt32, Int32, CFArray) -> Unmanaged<CFArray>?

    let mainConn = unsafeBitCast(mainSym, to: MainConnFn.self)
    let copyDisplaySpaces = unsafeBitCast(spacesSym, to: CopyDisplaySpacesFn.self)
    let copySpacesForWin = unsafeBitCast(winSpacesSym, to: CopySpacesForWinFn.self)
    let connId = mainConn()
    if connId == 0 { return nil }
    guard let displays = copyDisplaySpaces(connId)?.takeRetainedValue() as? [[String: Any]] else {
        return nil
    }
    var indexById: [UInt64: Int] = [:]
    var activeIdx: Int? = nil
    var nextIdx = 1
    for disp in displays {
        let currentSpaceId: UInt64? = {
            if let cur = disp["Current Space"] as? [String: Any] {
                if let n = cur["id64"] as? NSNumber { return n.uint64Value }
                if let n = cur["ManagedSpaceID"] as? NSNumber { return n.uint64Value }
            }
            return nil
        }()
        if let spaces = disp["Spaces"] as? [[String: Any]] {
            for sp in spaces {
                let sid: UInt64? = (sp["id64"] as? NSNumber)?.uint64Value ?? (sp["ManagedSpaceID"] as? NSNumber)?.uint64Value
                if let sid = sid {
                    indexById[sid] = nextIdx
                    if activeIdx == nil && currentSpaceId == sid {
                        activeIdx = nextIdx
                    }
                    nextIdx += 1
                }
            }
        }
    }
    return SpaceTopology(
        activeSpaceIndex: activeIdx,
        spaceIndexBySpaceId: indexById,
        connId: connId,
        copySpacesForWindows: copySpacesForWin
    )
}

func readPowerState() -> PowerStateOut {
    var lidClosed = false
    let rootDomain = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))
    if rootDomain != 0 {
        if let prop = IORegistryEntryCreateCFProperty(
            rootDomain,
            "AppleClamshellState" as CFString,
            kCFAllocatorDefault,
            0
        )?.takeRetainedValue() as? Bool {
            lidClosed = prop
        }
        IOObjectRelease(rootDomain)
    }

    let thermalState: String
    switch ProcessInfo.processInfo.thermalState {
    case .nominal: thermalState = "nominal"
    case .fair: thermalState = "fair"
    case .serious: thermalState = "serious"
    case .critical: thermalState = "critical"
    @unknown default: thermalState = "unknown"
    }

    var powerSource = "unknown"
    var batteryPercent: Int? = nil
    if let snap = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
       let list = IOPSCopyPowerSourcesList(snap)?.takeRetainedValue() as? [CFTypeRef] {
        for item in list {
            guard let desc = IOPSGetPowerSourceDescription(snap, item)?.takeUnretainedValue() as? [String: Any] else {
                continue
            }
            if let state = desc[kIOPSPowerSourceStateKey as String] as? String {
                powerSource = (state == kIOPSACPowerValue) ? "ac" : "battery"
            }
            if let cur = desc[kIOPSCurrentCapacityKey as String] as? Int,
               let maxCap = desc[kIOPSMaxCapacityKey as String] as? Int,
               maxCap > 0 {
                batteryPercent = Int(round(Double(cur) * 100.0 / Double(maxCap)))
            }
        }
    }

    var sleepDisabled = false
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/pmset")
    proc.arguments = ["-g"]
    let pipe = Pipe()
    proc.standardOutput = pipe
    proc.standardError = FileHandle.nullDevice
    if (try? proc.run()) != nil {
        proc.waitUntilExit()
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        if let out = String(data: data, encoding: .utf8) {
            for line in out.split(separator: "\n") {
                let trimmed = line.trimmingCharacters(in: .whitespaces)
                if trimmed.hasPrefix("SleepDisabled") {
                    let parts = trimmed.split(whereSeparator: { $0.isWhitespace })
                    if parts.count >= 2 && parts[1] == "1" {
                        sleepDisabled = true
                    }
                    break
                }
            }
        }
    }

    return PowerStateOut(
        lidClosed: lidClosed,
        thermalState: thermalState,
        powerSource: powerSource,
        batteryPercent: batteryPercent,
        sleepDisabled: sleepDisabled,
        screenLocked: isScreenLockedNow()
    )
}

func jsonOut<T: Encodable>(_ value: T) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    if let data = try? encoder.encode(value), let str = String(data: data, encoding: .utf8) {
        helperEmitStdout(str)
    }
}

func screenBounds() {
    let mainScreen = NSScreen.main
    let frame = mainScreen?.frame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    let allScreens: [DisplayBoundsOut] = NSScreen.screens.map { s in
        DisplayBoundsOut(
            x: Double(s.frame.origin.x),
            y: Double(s.frame.origin.y),
            width: Double(s.frame.width),
            height: Double(s.frame.height),
            scale: Double(s.backingScaleFactor),
            isMain: s == mainScreen
        )
    }
    jsonOut(ScreenBoundsOut(
        width: Double(frame.width),
        height: Double(frame.height),
        screens: allScreens.isEmpty ? nil : allScreens,
        screenLocked: isScreenLockedNow()
    ))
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

func listWindows(appFilter: String? = nil, windowFilter: UInt32? = nil) {
    let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
    var regularAppsByPid: [Int32: NSRunningApplication] = [:]
    var bundleByPid: [Int32: String] = [:]
    for app in NSWorkspace.shared.runningApplications {
        if let bid = app.bundleIdentifier {
            bundleByPid[app.processIdentifier] = bid
        }
        if let filter = appFilter, !(app.localizedName ?? "").localizedCaseInsensitiveContains(filter)
            && !(app.bundleIdentifier ?? "").localizedCaseInsensitiveContains(filter)
            && !filter.localizedCaseInsensitiveContains(app.localizedName ?? "") { continue }
        if app.activationPolicy == .regular {
            regularAppsByPid[app.processIdentifier] = app
        }
    }

    let excludedOwners: Set<String> = [
        "Window Server", "Dock", "Control Center", "StewardBanner",
        "Notification Center", "Spotlight", "SystemUIServer", "Wallpaper"
    ]

    // 1. Identify which windows are visible on the CURRENT active macOS Space/Desktop
    //    and track the single topmost layer-0 window of frontPid in front-to-back z-order
    //    so multi-window apps never report multiple windows as focused:true simultaneously.
    var onScreenIds = Set<UInt32>()
    var topFrontmostWid: UInt32 = 0
    if let onScreenList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
        for item in onScreenList {
            if let layer = item[kCGWindowLayer as String] as? Int, layer == 0,
               let wn = item[kCGWindowNumber as String] as? Int {
                let wid = UInt32(wn)
                onScreenIds.insert(wid)
                if topFrontmostWid == 0,
                   let ownerPid = item[kCGWindowOwnerPID as String] as? Int32,
                   ownerPid == frontPid,
                   let bd = item[kCGWindowBounds as String] as? [String: Any],
                   ((bd["Width"] as? NSNumber)?.doubleValue ?? 0) >= 100,
                   ((bd["Height"] as? NSNumber)?.doubleValue ?? 0) >= 70 {
                    topFrontmostWid = wid
                }
            }
        }
    }

    let spaceTopology = querySpaceTopology()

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

    // A known CG window only needs its owner's AX tree. Avoid waking every other app.
    if let wid = windowFilter {
        guard let owner = cgById[wid]?[kCGWindowOwnerPID as String] as? Int32,
              let app = regularAppsByPid[owner] else {
            jsonOut([WindowInfoOut]())
            return
        }
        regularAppsByPid = [owner: app]
    }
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
                let isHidden = app.isHidden
                let isFullscreen = axBool(axWin, "AXFullScreen")
                let isOnCurrent = hasWid ? (!minimized && !isHidden && onScreenIds.contains(wid)) : (!minimized && !isHidden && pid == frontPid)
                let effectiveFocusedWid = focusedWid != 0 ? focusedWid : topFrontmostWid
                let isFocused = (pid == frontPid) && !minimized && !isHidden && (effectiveFocusedWid != 0 ? (hasWid && wid == effectiveFocusedWid) : (idx == 0 && isOnCurrent))
                let winSpaceIndex = hasWid ? spaceTopology?.spaceIndex(forWindow: wid) : nil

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
                    hidden: isHidden,
                    fullscreen: isFullscreen,
                    spaceIndex: winSpaceIndex,
                    activeSpaceIndex: spaceTopology?.activeSpaceIndex,
                    documentPath: docPath
                ))
            }
        }
    }

    // 4. CGWindowList(.optionAll) sweep — catches any real windows across all Spaces whose app didn't expose them via AX
    var hasFocusedWindow = results.contains(where: { $0.focused })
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
        let isHidden = regularAppsByPid[pid]?.isHidden ?? false
        let isFocused = !hasFocusedWindow && (pid == frontPid) && !isHidden && isOnCurrent && (topFrontmostWid != 0 ? wid == topFrontmostWid : true)
        if isFocused { hasFocusedWindow = true }
        let winSpaceIndex = spaceTopology?.spaceIndex(forWindow: wid)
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
            focused: isFocused,
            onCurrentSpace: isOnCurrent && !isHidden,
            minimized: false,
            hidden: isHidden,
            fullscreen: false,
            spaceIndex: winSpaceIndex,
            activeSpaceIndex: spaceTopology?.activeSpaceIndex,
            documentPath: nil
        ))
    }

    if let wid = windowFilter {
        jsonOut(results.filter { $0.id == "mac-\(wid)" })
    } else {
        jsonOut(results)
    }
}

func axString(_ elem: AXUIElement, _ attr: String, preserveEmpty: Bool = false) -> String? {
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(elem, attr as CFString, &value)
    if err == .success, let s = value as? String, preserveEmpty || !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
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
          let pv = posRef, let sv = sizeRef,
          CFGetTypeID(pv) == AXValueGetTypeID(),
          CFGetTypeID(sv) == AXValueGetTypeID() else { return nil }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    guard AXValueGetValue(pv as! AXValue, .cgPoint, &pt),
          AXValueGetValue(sv as! AXValue, .cgSize, &sz) else { return nil }
    return (pt, sz)
}

/// Electron / Chromium apps keep their web-DOM Accessibility tree disabled until
/// AXManualAccessibility is enabled on the application AXUIElement.
/// NOTE: Avoid setting AXEnhancedUserInterface so VS Code / Electron don't show
/// "Screen reader usage detected" banners.
func enableManualAccessibility(_ appElem: AXUIElement) {
    AXUIElementSetAttributeValue(appElem, "AXManualAccessibility" as CFString, kCFBooleanTrue)
}

func waitForElectronAXTree(_ rootElem: AXUIElement, pid: Int32? = nil) {
    if isElectronPidWarm(pid) {
        return
    }
    if let p = pid,
       let bid = NSRunningApplication(processIdentifier: p)?.bundleIdentifier,
       bid.hasPrefix("com.apple.") && bid != "com.apple.Safari" {
        markElectronPidWarm(pid)
        return
    }
    let profile = currentActionSpeedProfile()
    // On first enable, Electron/Chromium takes ~120-350ms to populate its AXWebArea tree
    for _ in 0..<profile.axWarmMaxPolls {
        let kids = axChildren(rootElem)
        var total = kids.count
        for k in kids.prefix(6) {
            let grand = axChildren(k)
            total += grand.count
            for g in grand.prefix(4) {
                total += axChildren(g).count
            }
        }
        if total >= 8 {
            markElectronPidWarm(pid)
            return
        }
        usleep(profile.axWarmPollUs)
    }
    // Mark warm after initial poll budget so small dialogs/windows never re-sleep on every click
    markElectronPidWarm(pid)
}

func normalizeWindowId(_ windowId: String?) -> String? {
    guard let raw = windowId?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
        return nil
    }
    return raw
}

func parseCGWindowId(_ windowId: String?) -> UInt32? {
    guard let s = normalizeWindowId(windowId) else { return nil }
    if s.hasPrefix("mac-") {
        return UInt32(s.dropFirst(4))
    }
    return UInt32(s)
}

func parseSyntheticAXWindowId(_ windowId: String?) -> (pid: Int32, index: Int)? {
    guard let s = normalizeWindowId(windowId), s.hasPrefix("mac-ax-") else { return nil }
    let parts = s.split(separator: "-")
    guard parts.count == 4,
          parts[0] == "mac",
          parts[1] == "ax",
          let parsedPid = Int32(parts[2]),
          let idx = Int(parts[3]),
          idx >= 0 else {
        return nil
    }
    return (parsedPid, idx)
}

func extractCGBounds(_ item: [String: Any]) -> CGRect {
    guard let bd = item[kCGWindowBounds as String] as? [String: Any] else {
        return .zero
    }
    let x = (bd["X"] as? NSNumber)?.doubleValue ?? 0
    let y = (bd["Y"] as? NSNumber)?.doubleValue ?? 0
    let w = (bd["Width"] as? NSNumber)?.doubleValue ?? 0
    let h = (bd["Height"] as? NSNumber)?.doubleValue ?? 0
    return CGRect(x: x, y: y, width: w, height: h)
}

func activeDisplayBounds() -> [CGRect] {
    var count: UInt32 = 0
    guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else {
        return [CGDisplayBounds(CGMainDisplayID())]
    }
    var displays = [CGDirectDisplayID](repeating: 0, count: Int(count))
    guard CGGetActiveDisplayList(count, &displays, &count) == .success else {
        return [CGDisplayBounds(CGMainDisplayID())]
    }
    return displays.prefix(Int(count)).map { CGDisplayBounds($0) }
}

func isRectVisibleOnAnyDisplay(_ rect: CGRect) -> Bool {
    guard rect.width >= 1 && rect.height >= 1 else { return false }
    for db in activeDisplayBounds() {
        let inter = rect.intersection(db)
        if !inter.isNull && inter.width >= 1 && inter.height >= 1 {
            return true
        }
    }
    return false
}

func isRectCenterOnAnyDisplay(_ rect: CGRect, margin: CGFloat = 40) -> Bool {
    guard rect.width > 0 && rect.height > 0 else { return true }
    let center = CGPoint(x: rect.midX, y: rect.midY)
    for db in activeDisplayBounds() {
        if db.insetBy(dx: -margin, dy: -margin).contains(center) {
            return true
        }
    }
    return false
}

func currentOnScreenWindowMap() -> [UInt32: [String: Any]] {
    var onScreen: [UInt32: [String: Any]] = [:]
    if let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
        for item in list {
            guard let layer = item[kCGWindowLayer as String] as? Int, layer == 0,
                  let wn = item[kCGWindowNumber as String] as? Int else {
                continue
            }
            if let alpha = (item[kCGWindowAlpha as String] as? NSNumber)?.doubleValue, alpha <= 0.01 {
                continue
            }
            if let isOnscreen = (item[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue, !isOnscreen {
                continue
            }
            let bounds = extractCGBounds(item)
            guard isRectVisibleOnAnyDisplay(bounds) else {
                continue
            }
            onScreen[UInt32(wn)] = item
        }
    }
    return onScreen
}

func currentOnScreenWindowIds() -> Set<UInt32> {
    return Set(currentOnScreenWindowMap().keys)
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

func countOnScreenWindows(forPid pid: Int32) -> Int {
    var count = 0
    for item in currentOnScreenWindowMap().values {
        if let ownerPid = item[kCGWindowOwnerPID as String] as? Int32, ownerPid == pid {
            count += 1
        }
    }
    return count
}

enum AXWindowLookup {
    case matched(AXUIElement)
    case notMatched(reason: String)
}

func collectAXCandidateWindows(_ appElem: AXUIElement) -> (windows: [AXUIElement], focused: AXUIElement?, main: AXUIElement?, allCandidates: [AXUIElement]) {
    var winsRef: CFTypeRef?
    let hasWins = AXUIElementCopyAttributeValue(appElem, kAXWindowsAttribute as CFString, &winsRef) == .success
    let axWins = (hasWins ? (winsRef as? [AXUIElement]) : nil) ?? []

    var candidates: [AXUIElement] = axWins
    func appendUnique(_ elem: AXUIElement) {
        if !candidates.contains(where: { CFEqual($0, elem) }) {
            candidates.append(elem)
        }
    }

    var focusedWin: AXUIElement? = nil
    var focusedWindowRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(appElem, kAXFocusedWindowAttribute as CFString, &focusedWindowRef) == .success,
       let fw = focusedWindowRef {
        let elem = (fw as! AXUIElement)
        focusedWin = elem
        appendUnique(elem)
    }

    var mainWin: AXUIElement? = nil
    var mainWindowRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(appElem, kAXMainWindowAttribute as CFString, &mainWindowRef) == .success,
       let mw = mainWindowRef {
        let elem = (mw as! AXUIElement)
        mainWin = elem
        appendUnique(elem)
    }

    for child in axChildren(appElem) {
        if axString(child, kAXRoleAttribute) == "AXWindow" {
            appendUnique(child)
        }
    }

    return (axWins, focusedWin, mainWin, candidates)
}

/// Strictly resolves an AXWindow for `(pid, windowId)`.
/// When `windowId` is explicitly specified, NEVER falls back to another window of the same PID
/// (e.g. kAXFocusedWindowAttribute or axWins.first); returns `.notMatched(reason:)` instead.
func resolveAXWindow(pid: Int32, windowId: String?) -> AXWindowLookup {
    let appElem = AXUIElementCreateApplication(pid)
    let collected = collectAXCandidateWindows(appElem)

    guard let cleanWinId = normalizeWindowId(windowId) else {
        if let fw = collected.focused { return .matched(fw) }
        if let mw = collected.main { return .matched(mw) }
        if let first = collected.windows.first { return .matched(first) }
        return .notMatched(reason: "window_not_found")
    }

    if let targetWid = parseCGWindowId(cleanWinId) {
        let cg = cgWindowInfo(for: targetWid)
        if let cg = cg,
           let ownerPid = cg[kCGWindowOwnerPID as String] as? Int32,
           ownerPid != pid {
            return .notMatched(reason: "window_pid_mismatch")
        }

        for w in collected.allCandidates {
            var wid: CGWindowID = 0
            if _AXUIElementGetWindow(w, &wid) == .success && wid == targetWid {
                return .matched(w)
            }
        }

        if cg != nil {
            if !currentOnScreenWindowIds().contains(targetWid) {
                return .notMatched(reason: "window_on_other_space")
            }
            return .notMatched(reason: "window_not_accessible")
        }
        return .notMatched(reason: "window_not_found")
    }

    if let syn = parseSyntheticAXWindowId(cleanWinId) {
        if syn.pid != pid {
            return .notMatched(reason: "window_pid_mismatch")
        }
        if syn.index >= 0 && syn.index < collected.windows.count {
            return .matched(collected.windows[syn.index])
        }
        return .notMatched(reason: "window_not_found")
    }

    return .notMatched(reason: "invalid_window_id")
}

func findAXWindow(pid: Int32, windowId: String?) -> AXUIElement? {
    switch resolveAXWindow(pid: pid, windowId: windowId) {
    case .matched(let win):
        return win
    case .notMatched:
        return nil
    }
}

@discardableResult
func readAX(pid: Int32, windowId: String? = nil) -> Int32 {
    let trusted = AXIsProcessTrusted()
    let appName = NSRunningApplication(processIdentifier: pid)?.localizedName ?? "Unknown"
    let cleanWinId = normalizeWindowId(windowId)
    if !trusted {
        jsonOut(AXReadOut(
            pid: pid,
            app: appName,
            windowId: cleanWinId,
            matchedWindow: false,
            focusedTitle: "",
            text: "",
            dialogs: [],
            trusted: false,
            error: nil
        ))
        return 0
    }

    let appElem = AXUIElementCreateApplication(pid)
    enableManualAccessibility(appElem)

    let rootElem: AXUIElement
    let matchedWindow: Bool
    switch resolveAXWindow(pid: pid, windowId: cleanWinId) {
    case .matched(let win):
        rootElem = win
        matchedWindow = true
    case .notMatched(let reason):
        if cleanWinId != nil {
            jsonOut(AXReadOut(
                pid: pid,
                app: appName,
                windowId: cleanWinId,
                matchedWindow: false,
                focusedTitle: "",
                text: "",
                dialogs: [],
                trusted: true,
                error: reason
            ))
            return 4
        }
        rootElem = appElem
        matchedWindow = false
    }

    waitForElectronAXTree(rootElem, pid: pid)
    let focusedTitle = axString(rootElem, kAXTitleAttribute) ?? ""

    var chunks: [String] = []
    var dialogs: [String] = []
    var visited = 0
    var hitLimit = false
    let maxNodes = 8000

    func walk(_ elem: AXUIElement, depth: Int) {
        if depth > 42 || visited > maxNodes {
            if visited > maxNodes { hitLimit = true }
            return
        }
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
        windowId: cleanWinId,
        matchedWindow: matchedWindow,
        focusedTitle: focusedTitle,
        text: joined,
        dialogs: Array(Set(dialogs)),
        trusted: true,
        error: nil,
        truncated: hitLimit || deduped.count > 160
    ))
    return 0
}

@discardableResult
func inspectUI(pid: Int32, windowId: String? = nil, includeText: Bool = false) -> Int32 {
    let trusted = AXIsProcessTrusted()
    let appName = NSRunningApplication(processIdentifier: pid)?.localizedName ?? "Unknown"
    let cleanWinId = normalizeWindowId(windowId)
    if !trusted {
        jsonOut(InspectUIOut(
            pid: pid, app: appName, windowId: cleanWinId, matchedWindow: false, windowTitle: "",
            windowX: 0, windowY: 0, windowWidth: 0, windowHeight: 0,
            trusted: false, elements: [], error: nil
        ))
        return 0
    }

    let appElem = AXUIElementCreateApplication(pid)
    enableManualAccessibility(appElem)

    let rootElem: AXUIElement
    let matchedWindow: Bool
    switch resolveAXWindow(pid: pid, windowId: cleanWinId) {
    case .matched(let win):
        rootElem = win
        matchedWindow = true
    case .notMatched(let reason):
        if cleanWinId != nil {
            jsonOut(InspectUIOut(
                pid: pid, app: appName, windowId: cleanWinId, matchedWindow: false, windowTitle: "",
                windowX: 0, windowY: 0, windowWidth: 0, windowHeight: 0,
                trusted: true, elements: [], error: reason
            ))
            return 4
        }
        rootElem = appElem
        matchedWindow = false
    }

    waitForElectronAXTree(rootElem, pid: pid)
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
    var hitLimit = false
    let maxNodes = 12000
    let maxElements = 900

    func walk(_ elem: AXUIElement, depth: Int) {
        if depth > 48 || visited > maxNodes || elements.count >= maxElements {
            if visited > maxNodes || elements.count >= maxElements { hitLimit = true }
            return
        }
        visited += 1

        let role = axString(elem, kAXRoleAttribute) ?? ""
        let subrole = axString(elem, kAXSubroleAttribute) ?? ""
        let title = axString(elem, kAXTitleAttribute) ?? ""
        let desc = axString(elem, kAXDescriptionAttribute) ?? ""
        let help = axString(elem, kAXHelpAttribute) ?? ""
        let editable = role == "AXTextField" || role == "AXTextArea"
        let fieldValue = axString(elem, kAXValueAttribute, preserveEmpty: editable)
        let value = fieldValue ?? ""
        let domId = axString(elem, "AXDOMIdentifier") ?? ""
        let identifier = axString(elem, kAXIdentifierAttribute) ?? ""

        let isTextRole = textRoles.contains(role)
        let isInteractive = interactiveRoles.contains(role)
        let hasMeaningfulLabel = !title.isEmpty || !desc.isEmpty || !help.isEmpty || !domId.isEmpty || !identifier.isEmpty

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
            let enabled = axBoolDefaultTrue(elem, kAXEnabledAttribute)
            let focused = axBool(elem, kAXFocusedAttribute)
            let selected = axBool(elem, kAXSelectedAttribute)
            elements.append(UIElementOut(
                role: role,
                subrole: subrole,
                title: String(title.prefix(160)),
                description: String(desc.prefix(160)),
                help: String(help.prefix(160)),
                value: String(value.prefix(200)),
                valueReadable: editable ? (fieldValue != nil && value.count <= 200) : nil,
                domId: String(domId.prefix(80)),
                identifier: String(identifier.prefix(120)),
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
        windowId: cleanWinId,
        matchedWindow: matchedWindow,
        windowTitle: winTitle,
        windowX: Double(winPt.x),
        windowY: Double(winPt.y),
        windowWidth: Double(winSz.width),
        windowHeight: Double(winSz.height),
        trusted: true,
        elements: elements,
        error: nil,
        truncated: hitLimit
    ))
    return 0
}

private let allowedClickSpecKeys: Set<String> = [
    "role", "roles", "subrole", "subroles",
    "title", "titles", "titleContains",
    "description", "descriptions", "descriptionContains",
    "help", "helpContains",
    "label", "labels", "labelContains",
    "exactLabels", "containsLabels", "excludeLabels",
    "identifier", "identifiers", "domId", "domIds",
    "minXRatio", "maxXRatio", "minYRatio", "maxYRatio", "region",
    "preferLast", "index", "forceMouseClick", "doubleClick"
]

private let allowedRegionKeys: Set<String> = ["minX", "maxX", "minY", "maxY"]

func normalizeMatchText(_ raw: String) -> String {
    return raw
        .components(separatedBy: .whitespacesAndNewlines)
        .filter { !$0.isEmpty }
        .joined(separator: " ")
        .lowercased()
}

func primaryElementLabel(title: String, description: String, help: String, value: String, identifier: String, domId: String) -> String {
    for s in [title, description, help, value, identifier, domId] {
        let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
    }
    return ""
}

struct NormalizedClickSpec {
    let roles: Set<String>
    let subroles: Set<String>
    let titles: [String]
    let titleContains: [String]
    let descriptions: [String]
    let descriptionContains: [String]
    let helps: [String]
    let helpContains: [String]
    let exactLabels: [String]
    let containsLabels: [String]
    let excludeLabels: [String]
    let identifiers: Set<String>
    let minXRatio: Double?
    let maxXRatio: Double?
    let minYRatio: Double?
    let maxYRatio: Double?
    let preferLast: Bool
    let index: Int?
    let forceMouseClick: Bool
    let doubleClick: Bool

    var hasRegionFilter: Bool {
        minXRatio != nil || maxXRatio != nil || minYRatio != nil || maxYRatio != nil
    }

    var needsValueField: Bool {
        !exactLabels.isEmpty || !containsLabels.isEmpty || !excludeLabels.isEmpty
    }

    var allTextNeedles: [String] {
        titles + titleContains + descriptions + descriptionContains + helps + helpContains + exactLabels + containsLabels + Array(identifiers)
    }

    var hasPositiveCriteria: Bool {
        !roles.isEmpty || !subroles.isEmpty || !titles.isEmpty || !titleContains.isEmpty ||
        !descriptions.isEmpty || !descriptionContains.isEmpty || !helps.isEmpty || !helpContains.isEmpty ||
        !exactLabels.isEmpty || !containsLabels.isEmpty || !identifiers.isEmpty
    }
}

enum SpecParseResult {
    case valid(NormalizedClickSpec)
    case invalid(reason: String, error: String)
}

func parseAndValidateClickSpec(_ specJson: String) -> SpecParseResult {
    guard let data = specJson.data(using: .utf8) else {
        return .invalid(reason: "invalid_spec_json", error: "Spec is not valid UTF-8 JSON.")
    }
    guard let rawObj = try? JSONSerialization.jsonObject(with: data, options: []),
          let dict = rawObj as? [String: Any] else {
        return .invalid(reason: "invalid_spec_json", error: "Spec must be a JSON object.")
    }

    let unknownKeys = dict.keys.filter { !allowedClickSpecKeys.contains($0) }.sorted()
    if !unknownKeys.isEmpty {
        return .invalid(
            reason: "unsupported_spec_keys",
            error: "Unsupported spec key(s): \(unknownKeys.joined(separator: ", ")). Supported keys: role, roles, subrole, title, titleContains, description, descriptionContains, help, helpContains, label, labelContains, exactLabels, containsLabels, excludeLabels, identifier, domId, domIds, minXRatio, maxXRatio, minYRatio, maxYRatio, region, index, preferLast, forceMouseClick, doubleClick."
        )
    }

    if let regionObj = dict["region"] {
        guard let regionDict = regionObj as? [String: Any] else {
            return .invalid(reason: "invalid_spec_json", error: "'region' must be a JSON object with minX/maxX/minY/maxY.")
        }
        let unknownRegionKeys = regionDict.keys.filter { !allowedRegionKeys.contains($0) }.sorted()
        if !unknownRegionKeys.isEmpty {
            return .invalid(
                reason: "unsupported_spec_keys",
                error: "Unsupported region key(s): \(unknownRegionKeys.joined(separator: ", "))."
            )
        }
    }

    let spec: ClickSpec
    do {
        spec = try JSONDecoder().decode(ClickSpec.self, from: data)
    } catch {
        return .invalid(reason: "invalid_spec_json", error: "Failed to decode click spec JSON: \(error.localizedDescription)")
    }

    func collectLowerTrimmed(_ a: StringOrArray?, _ b: StringOrArray? = nil, _ c: StringOrArray? = nil, _ d: StringOrArray? = nil) -> [String] {
        let all = (a?.values ?? []) + (b?.values ?? []) + (c?.values ?? []) + (d?.values ?? [])
        return all.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty }
    }

    func collectNormalized(_ a: StringOrArray?, _ b: StringOrArray? = nil, _ c: StringOrArray? = nil) -> [String] {
        let all = (a?.values ?? []) + (b?.values ?? []) + (c?.values ?? [])
        return all.map { normalizeMatchText($0) }.filter { !$0.isEmpty }
    }

    // Reject explicitly provided but empty filter values so a typo like {"title": ""} never degrades into match-all
    let explicitFilterChecks: [(String, StringOrArray?)] = [
        ("role", spec.role), ("roles", spec.roles),
        ("subrole", spec.subrole), ("subroles", spec.subroles),
        ("title", spec.title), ("titles", spec.titles), ("titleContains", spec.titleContains),
        ("description", spec.description), ("descriptions", spec.descriptions), ("descriptionContains", spec.descriptionContains),
        ("help", spec.help), ("helpContains", spec.helpContains),
        ("label", spec.label), ("labels", spec.labels), ("labelContains", spec.labelContains),
        ("exactLabels", spec.exactLabels), ("containsLabels", spec.containsLabels),
        ("identifier", spec.identifier), ("identifiers", spec.identifiers),
        ("domId", spec.domId), ("domIds", spec.domIds)
    ]
    for (fieldName, val) in explicitFilterChecks {
        if let v = val {
            let nonEmpty = v.values.map { normalizeMatchText($0) }.filter { !$0.isEmpty }
            if nonEmpty.isEmpty {
                return .invalid(
                    reason: "empty_spec_criterion",
                    error: "Spec field '\(fieldName)' was provided with no non-empty value. Refused to click."
                )
            }
        }
    }

    let normalized = NormalizedClickSpec(
        roles: Set(collectLowerTrimmed(spec.role, spec.roles)),
        subroles: Set(collectLowerTrimmed(spec.subrole, spec.subroles)),
        titles: collectNormalized(spec.title, spec.titles),
        titleContains: collectNormalized(spec.titleContains),
        descriptions: collectNormalized(spec.description, spec.descriptions),
        descriptionContains: collectNormalized(spec.descriptionContains),
        helps: collectNormalized(spec.help),
        helpContains: collectNormalized(spec.helpContains),
        exactLabels: collectNormalized(spec.label, spec.labels, spec.exactLabels),
        containsLabels: collectNormalized(spec.labelContains, spec.containsLabels),
        excludeLabels: collectNormalized(spec.excludeLabels),
        identifiers: Set(collectLowerTrimmed(spec.identifier, spec.identifiers, spec.domId, spec.domIds)),
        minXRatio: spec.minXRatio ?? spec.region?.minX,
        maxXRatio: spec.maxXRatio ?? spec.region?.maxX,
        minYRatio: spec.minYRatio ?? spec.region?.minY,
        maxYRatio: spec.maxYRatio ?? spec.region?.maxY,
        preferLast: spec.preferLast == true,
        index: spec.index,
        forceMouseClick: spec.forceMouseClick == true,
        doubleClick: spec.doubleClick == true
    )

    guard normalized.hasPositiveCriteria else {
        return .invalid(
            reason: "empty_spec",
            error: "Click spec must include at least one matching criterion (role, title, titleContains, description, help, label, exactLabels, containsLabels, or identifier). Refused to click."
        )
    }

    return .valid(normalized)
}

func evaluateUsableFrame(
    frame: ElementFrame?,
    hidden: Bool,
    windowFrame: ElementFrame?,
    requireOnDisplay: Bool
) -> (usable: Bool, visible: Bool, clickPoint: ClickPoint?, reason: String?) {
    if hidden {
        return (false, false, nil, "element_hidden")
    }
    guard let f = frame else {
        return (false, false, nil, "missing_frame")
    }
    guard f.x.isFinite && f.y.isFinite && f.width.isFinite && f.height.isFinite else {
        return (false, false, nil, "invalid_frame")
    }
    guard f.width >= 4.0 && f.height >= 4.0 else {
        return (false, false, nil, "empty_or_tiny_frame")
    }
    let cx = f.x + f.width * 0.5
    let cy = f.y + f.height * 0.5
    let pt = ClickPoint(x: cx, y: cy)

    if let wf = windowFrame, wf.width > 1.0 && wf.height > 1.0 {
        let margin = 16.0
        let inWin =
            cx >= wf.x - margin &&
            cx <= wf.x + wf.width + margin &&
            cy >= wf.y - margin &&
            cy <= wf.y + wf.height + margin
        if !inWin {
            return (false, false, nil, "outside_window_bounds")
        }
    }

    if requireOnDisplay {
        let rect = CGRect(x: f.x, y: f.y, width: f.width, height: f.height)
        if !isRectVisibleOnAnyDisplay(rect) {
            return (false, false, nil, "off_display")
        }
    }

    return (true, true, pt, nil)
}

func elementMatchesSpecAttributes(_ elem: ElementSnapshot, spec: NormalizedClickSpec) -> (matched: Bool, quality: Int) {
    let roleLower = elem.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if roleLower == "axapplication" { return (false, 0) }
    if roleLower == "axwindow" && !spec.roles.contains("axwindow") { return (false, 0) }

    if !spec.roles.isEmpty && !spec.roles.contains(roleLower) {
        return (false, 0)
    }

    let subroleLower = (elem.subrole ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if !spec.subroles.isEmpty && !spec.subroles.contains(subroleLower) {
        return (false, 0)
    }

    let titleNorm = normalizeMatchText(elem.title ?? "")
    let descNorm = normalizeMatchText(elem.description ?? "")
    let helpNorm = normalizeMatchText(elem.help ?? "")
    let valNorm = normalizeMatchText(elem.value ?? "")
    let idNorm = (elem.identifier ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let domIdNorm = (elem.domId ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

    let excludeFields = [titleNorm, descNorm, helpNorm, valNorm, idNorm, domIdNorm].filter { !$0.isEmpty }
    if !spec.excludeLabels.isEmpty &&
        excludeFields.contains(where: { f in spec.excludeLabels.contains(where: { f.contains($0) }) }) {
        return (false, 0)
    }

    let idFields = [idNorm, domIdNorm].filter { !$0.isEmpty }
    let nameFields = [titleNorm, descNorm, helpNorm].filter { !$0.isEmpty }
    let descFields = [descNorm, helpNorm].filter { !$0.isEmpty }
    let helpFields = [helpNorm].filter { !$0.isEmpty }
    let labelFields = [titleNorm, descNorm, helpNorm, valNorm].filter { !$0.isEmpty }

    var quality = 0

    if !spec.identifiers.isEmpty {
        guard idFields.contains(where: { spec.identifiers.contains($0) }) else { return (false, 0) }
        quality += 40
    }

    if !spec.titles.isEmpty {
        guard nameFields.contains(where: { spec.titles.contains($0) }) else { return (false, 0) }
        if spec.titles.contains(titleNorm) || spec.titles.contains(descNorm) {
            quality += 30
        } else {
            quality += 20
        }
    }

    if !spec.titleContains.isEmpty {
        guard nameFields.contains(where: { f in spec.titleContains.contains(where: { f.contains($0) }) }) else {
            return (false, 0)
        }
        if spec.titleContains.contains(titleNorm) || spec.titleContains.contains(descNorm) {
            quality += 28
        } else if spec.titleContains.contains(where: { titleNorm.contains($0) || descNorm.contains($0) }) {
            quality += 18
        } else {
            quality += 10
        }
    }

    if !spec.descriptions.isEmpty {
        guard descFields.contains(where: { spec.descriptions.contains($0) }) else { return (false, 0) }
        quality += spec.descriptions.contains(descNorm) ? 30 : 20
    }

    if !spec.descriptionContains.isEmpty {
        guard descFields.contains(where: { f in spec.descriptionContains.contains(where: { f.contains($0) }) }) else {
            return (false, 0)
        }
        quality += spec.descriptionContains.contains(descNorm) ? 28 : 16
    }

    if !spec.helps.isEmpty {
        guard helpFields.contains(where: { spec.helps.contains($0) }) else { return (false, 0) }
        quality += 24
    }

    if !spec.helpContains.isEmpty {
        guard helpFields.contains(where: { f in spec.helpContains.contains(where: { f.contains($0) }) }) else {
            return (false, 0)
        }
        quality += 14
    }

    if !spec.exactLabels.isEmpty {
        guard labelFields.contains(where: { spec.exactLabels.contains($0) }) else { return (false, 0) }
        if spec.exactLabels.contains(titleNorm) || spec.exactLabels.contains(descNorm) {
            quality += 30
        } else if spec.exactLabels.contains(helpNorm) {
            quality += 20
        } else {
            quality += 12
        }
    }

    if !spec.containsLabels.isEmpty {
        guard labelFields.contains(where: { f in spec.containsLabels.contains(where: { f.contains($0) }) }) else {
            return (false, 0)
        }
        if spec.containsLabels.contains(titleNorm) || spec.containsLabels.contains(descNorm) {
            quality += 28
        } else if spec.containsLabels.contains(where: { titleNorm.contains($0) || descNorm.contains($0) }) {
            quality += 18
        } else {
            quality += 10
        }
    }

    // Prefer tighter/shorter accessible names when substring matching ties
    let primaryLen = primaryElementLabel(
        title: elem.title ?? "",
        description: elem.description ?? "",
        help: elem.help ?? "",
        value: elem.value ?? "",
        identifier: elem.identifier ?? "",
        domId: elem.domId ?? ""
    ).count
    if primaryLen > 0 {
        quality += max(0, 20 - min(20, primaryLen / 4))
    }

    return (true, quality)
}

func scoreClosestCandidate(_ elem: ElementSnapshot, spec: NormalizedClickSpec, usableFrame: Bool) -> Int {
    let roleLower = elem.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if roleLower == "axapplication" { return -1 }
    if roleLower == "axwindow" && !spec.roles.contains("axwindow") { return -1 }

    let titleNorm = normalizeMatchText(elem.title ?? "")
    let descNorm = normalizeMatchText(elem.description ?? "")
    let helpNorm = normalizeMatchText(elem.help ?? "")
    let valNorm = normalizeMatchText(elem.value ?? "")
    let idNorm = (elem.identifier ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let domIdNorm = (elem.domId ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let fields = [titleNorm, descNorm, helpNorm, valNorm, idNorm, domIdNorm].filter { !$0.isEmpty }
    let hasLabel = !fields.isEmpty

    var score = 0
    if !spec.roles.isEmpty {
        if spec.roles.contains(roleLower) {
            score += 35
        }
    } else if ["axbutton", "axlink", "axcheckbox", "axmenuitem", "axtab", "axradiobutton", "axtextarea", "axtextfield"].contains(roleLower) {
        score += 5
    }

    let needles = spec.allTextNeedles
    if !needles.isEmpty && hasLabel {
        var bestTextScore = 0
        for needle in needles {
            let needleTokens = Set(needle.split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init).filter { $0.count >= 2 })
            for field in fields {
                var fieldScore = 0
                if field == needle {
                    fieldScore = 100
                } else if field.contains(needle) || needle.contains(field) {
                    fieldScore = 60
                } else if !needleTokens.isEmpty {
                    let fieldTokens = Set(field.split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init).filter { $0.count >= 2 })
                    let overlap = needleTokens.intersection(fieldTokens).count
                    if overlap > 0 {
                        fieldScore = min(55, overlap * 25)
                    }
                }
                if fieldScore > bestTextScore {
                    bestTextScore = fieldScore
                }
            }
        }
        score += bestTextScore
    }

    if hasLabel { score += 8 }
    if usableFrame { score += 5 }
    if elem.enabled ?? true { score += 3 }
    return score
}

func makeCandidateOut(
    _ elem: ElementSnapshot,
    frameEval: (usable: Bool, visible: Bool, clickPoint: ClickPoint?, reason: String?)
) -> ElementCandidateOut {
    return ElementCandidateOut(
        role: elem.role,
        subrole: elem.subrole ?? "",
        title: String((elem.title ?? "").prefix(160)),
        description: String((elem.description ?? "").prefix(160)),
        help: String((elem.help ?? "").prefix(160)),
        identifier: String((elem.identifier ?? "").prefix(120)),
        domId: String((elem.domId ?? "").prefix(80)),
        enabled: elem.enabled ?? true,
        visible: frameEval.visible,
        frame: elem.frame,
        usableFrame: frameEval.usable,
        clickPoint: frameEval.clickPoint,
        reason: frameEval.reason
    )
}

struct ResolvedClickMatch {
    let ok: Bool
    let chosenIndexInInput: Int?
    let chosenCandidate: ElementCandidateOut?
    let chosenLabel: String
    let matchCount: Int
    let reason: String?
    let error: String?
    let candidates: [ElementCandidateOut]
}

func resolveClickElementMatch(
    spec: NormalizedClickSpec,
    elements: [ElementSnapshot],
    windowFrame: ElementFrame?,
    requireOnDisplay: Bool,
    totalInspectedCount: Int? = nil
) -> ResolvedClickMatch {
    struct EvaluatedMatch {
        let inputIdx: Int
        let treeIndex: Int
        let elem: ElementSnapshot
        let candidate: ElementCandidateOut
        let quality: Int
    }

    let safeW = max(1.0, windowFrame?.width ?? 1.0)
    let safeH = max(1.0, windowFrame?.height ?? 1.0)
    let winX = windowFrame?.x ?? 0.0
    let winY = windowFrame?.y ?? 0.0
    let hasWindowBounds = (windowFrame?.width ?? 0) > 1.0 && (windowFrame?.height ?? 0) > 1.0

    var usableMatches: [EvaluatedMatch] = []
    var unusableMatches: [EvaluatedMatch] = []

    for (idx, elem) in elements.enumerated() {
        let (matched, quality) = elementMatchesSpecAttributes(elem, spec: spec)
        if !matched { continue }

        let frameEval = evaluateUsableFrame(
            frame: elem.frame,
            hidden: elem.hidden ?? false,
            windowFrame: windowFrame,
            requireOnDisplay: requireOnDisplay
        )

        if frameEval.usable, let cp = frameEval.clickPoint {
            if spec.hasRegionFilter && hasWindowBounds {
                let cxRatio = (cp.x - winX) / safeW
                let cyRatio = (cp.y - winY) / safeH
                let inRegion =
                    (spec.minXRatio == nil || cxRatio >= spec.minXRatio!) &&
                    (spec.maxXRatio == nil || cxRatio <= spec.maxXRatio!) &&
                    (spec.minYRatio == nil || cyRatio >= spec.minYRatio!) &&
                    (spec.maxYRatio == nil || cyRatio <= spec.maxYRatio!)
                if !inRegion { continue }
            }
            usableMatches.append(EvaluatedMatch(
                inputIdx: idx,
                treeIndex: elem.treeIndex ?? idx,
                elem: elem,
                candidate: makeCandidateOut(elem, frameEval: frameEval),
                quality: quality
            ))
        } else {
            unusableMatches.append(EvaluatedMatch(
                inputIdx: idx,
                treeIndex: elem.treeIndex ?? idx,
                elem: elem,
                candidate: makeCandidateOut(elem, frameEval: frameEval),
                quality: quality
            ))
        }
    }

    func collectClosestCandidates(excludingIndices: Set<Int>, limit: Int) -> [ElementCandidateOut] {
        var scored: [(score: Int, usable: Bool, enabled: Bool, hasLabel: Bool, treeIndex: Int, out: ElementCandidateOut)] = []
        for (idx, elem) in elements.enumerated() {
            if excludingIndices.contains(idx) { continue }
            let frameEval = evaluateUsableFrame(
                frame: elem.frame,
                hidden: elem.hidden ?? false,
                windowFrame: windowFrame,
                requireOnDisplay: requireOnDisplay
            )
            let s = scoreClosestCandidate(elem, spec: spec, usableFrame: frameEval.usable)
            if s < 0 { continue }
            let label = primaryElementLabel(
                title: elem.title ?? "",
                description: elem.description ?? "",
                help: elem.help ?? "",
                value: elem.value ?? "",
                identifier: elem.identifier ?? "",
                domId: elem.domId ?? ""
            )
            scored.append((
                score: s,
                usable: frameEval.usable,
                enabled: elem.enabled ?? true,
                hasLabel: !label.isEmpty,
                treeIndex: elem.treeIndex ?? idx,
                out: makeCandidateOut(elem, frameEval: frameEval)
            ))
        }
        scored.sort { a, b in
            if a.score != b.score { return a.score > b.score }
            if a.usable != b.usable { return a.usable && !b.usable }
            if a.enabled != b.enabled { return a.enabled && !b.enabled }
            if a.hasLabel != b.hasLabel { return a.hasLabel && !b.hasLabel }
            return a.treeIndex < b.treeIndex
        }
        return Array(scored.prefix(limit).map { $0.out })
    }

    if usableMatches.isEmpty {
        if !unusableMatches.isEmpty {
            let matchedIndices = Set(unusableMatches.map { $0.inputIdx })
            let reasons = Array(Set(unusableMatches.compactMap { $0.candidate.reason })).sorted()
            var cands = Array(unusableMatches.prefix(4).map { $0.candidate })
            if cands.count < 8 {
                cands.append(contentsOf: collectClosestCandidates(excludingIndices: matchedIndices, limit: 8 - cands.count))
            }
            let reasonSummary = reasons.isEmpty ? "no_usable_frame" : reasons.joined(separator: ", ")
            return ResolvedClickMatch(
                ok: false,
                chosenIndexInInput: nil,
                chosenCandidate: nil,
                chosenLabel: "",
                matchCount: unusableMatches.count,
                reason: "match_without_usable_frame",
                error: "Matched \(unusableMatches.count) element(s) for spec, but none had a usable clickable frame (\(reasonSummary)). Refused to click.",
                candidates: cands
            )
        }
        let closest = collectClosestCandidates(excludingIndices: [], limit: 8)
        let inspectedCount = totalInspectedCount ?? elements.count
        return ResolvedClickMatch(
            ok: false,
            chosenIndexInInput: nil,
            chosenCandidate: nil,
            chosenLabel: "",
            matchCount: 0,
            reason: "no_matching_element",
            error: "No element matched spec (inspected \(inspectedCount) element(s)). Refused to click. Check candidates for closest available elements.",
            candidates: closest
        )
    }

    // Deterministic ranking: visible first, enabled first, higher match quality first, then tree order
    let ranked = usableMatches.sorted { a, b in
        if a.candidate.visible != b.candidate.visible { return a.candidate.visible && !b.candidate.visible }
        if a.candidate.enabled != b.candidate.enabled { return a.candidate.enabled && !b.candidate.enabled }
        if a.quality != b.quality { return a.quality > b.quality }
        return a.treeIndex < b.treeIndex
    }

    let chosen: EvaluatedMatch
    if let requestedIdx = spec.index {
        guard requestedIdx >= 0 && requestedIdx < ranked.count else {
            return ResolvedClickMatch(
                ok: false,
                chosenIndexInInput: nil,
                chosenCandidate: nil,
                chosenLabel: "",
                matchCount: ranked.count,
                reason: "index_out_of_range",
                error: "Requested match index \(requestedIdx) is out of range (found \(ranked.count) matching element(s)). Refused to click.",
                candidates: Array(ranked.prefix(8).map { $0.candidate })
            )
        }
        chosen = ranked[requestedIdx]
    } else if spec.preferLast {
        let topVisible = ranked[0].candidate.visible
        let topEnabled = ranked[0].candidate.enabled
        let topTier = ranked.filter { $0.candidate.visible == topVisible && $0.candidate.enabled == topEnabled }
        chosen = topTier.max(by: { $0.treeIndex < $1.treeIndex }) ?? ranked[ranked.count - 1]
    } else if ranked.count > 1 && ranked[0].candidate.visible == ranked[1].candidate.visible &&
                ranked[0].candidate.enabled == ranked[1].candidate.enabled && ranked[0].quality == ranked[1].quality {
        return ResolvedClickMatch(
            ok: false, chosenIndexInInput: nil, chosenCandidate: nil, chosenLabel: "",
            matchCount: ranked.count, reason: "ambiguous_element",
            error: "Multiple equally suitable controls. Supply a more specific label, identifier or index.",
            candidates: Array(ranked.prefix(8).map { $0.candidate })
        )
    } else {
        chosen = ranked[0]
    }

    let chosenLabel = primaryElementLabel(
        title: chosen.elem.title ?? "",
        description: chosen.elem.description ?? "",
        help: chosen.elem.help ?? "",
        value: chosen.elem.value ?? "",
        identifier: chosen.elem.identifier ?? "",
        domId: chosen.elem.domId ?? ""
    )

    return ResolvedClickMatch(
        ok: true,
        chosenIndexInInput: chosen.inputIdx,
        chosenCandidate: chosen.candidate,
        chosenLabel: chosenLabel,
        matchCount: ranked.count,
        reason: nil,
        error: nil,
        candidates: []
    )
}

func makeClickFailureOut(
    method: String = "none",
    reason: String,
    error: String,
    matchCount: Int = 0,
    clickedElement: ElementCandidateOut? = nil,
    candidates: [ElementCandidateOut]? = nil
) -> ClickElementOut {
    let cp = clickedElement?.clickPoint
    let f = clickedElement?.frame
    let lbl = clickedElement.map {
        primaryElementLabel(
            title: $0.title,
            description: $0.description,
            help: $0.help,
            value: "",
            identifier: $0.identifier,
            domId: $0.domId
        )
    } ?? ""
    return ClickElementOut(
        ok: false,
        clicked: false,
        method: method,
        role: clickedElement?.role ?? "",
        label: lbl,
        x: cp?.x ?? 0,
        y: cp?.y ?? 0,
        width: f?.width ?? 0,
        height: f?.height ?? 0,
        matchCount: matchCount,
        clickedElement: clickedElement,
        reason: reason,
        error: error,
        candidates: candidates
    )
}

@discardableResult
func matchClickElementFixture(specJson: String, fixtureJson: String) -> Int32 {
    let spec: NormalizedClickSpec
    switch parseAndValidateClickSpec(specJson) {
    case .valid(let parsed):
        spec = parsed
    case .invalid(let reason, let error):
        jsonOut(makeClickFailureOut(reason: reason, error: error, candidates: []))
        return 1
    }

    guard let data = fixtureJson.data(using: .utf8),
          let fixture = try? JSONDecoder().decode(ClickElementFixture.self, from: data) else {
        jsonOut(makeClickFailureOut(reason: "invalid_fixture_json", error: "Fixture must be valid JSON matching ClickElementFixture.", candidates: []))
        return 1
    }

    let resolution = resolveClickElementMatch(
        spec: spec,
        elements: fixture.elements,
        windowFrame: fixture.windowFrame,
        requireOnDisplay: false
    )

    guard resolution.ok, let chosen = resolution.chosenCandidate, let cp = chosen.clickPoint, let f = chosen.frame else {
        jsonOut(makeClickFailureOut(
            reason: resolution.reason ?? "no_matching_element",
            error: resolution.error ?? "No matching element found.",
            matchCount: resolution.matchCount,
            candidates: resolution.candidates
        ))
        return 1
    }

    jsonOut(ClickElementOut(
        ok: true,
        clicked: false,
        method: "dry_run_match",
        role: chosen.role,
        label: resolution.chosenLabel,
        x: cp.x,
        y: cp.y,
        width: f.width,
        height: f.height,
        matchCount: resolution.matchCount,
        clickedElement: chosen,
        reason: nil,
        error: nil,
        candidates: nil
    ))
    return 0
}

@discardableResult
func clickElement(pid: Int32, windowId: String?, specJson: String) -> Int32 {
    let spec: NormalizedClickSpec
    switch parseAndValidateClickSpec(specJson) {
    case .valid(let parsed):
        spec = parsed
    case .invalid(let reason, let error):
        jsonOut(makeClickFailureOut(reason: reason, error: error, candidates: []))
        return 1
    }

    if spec.forceMouseClick || spec.doubleClick {
        return skipPointerAction("click", windowId: windowId)
    }
    guard AXIsProcessTrusted() else {
        let msg = "Accessibility permission is required for 'click-element'. Grant Accessibility access to Steward in System Settings -> Privacy & Security -> Accessibility."
        fputs("\(msg)\n", stderr)
        jsonOut(makeClickFailureOut(
            reason: "not_trusted",
            error: msg,
            candidates: []
        ))
        return 2
    }

    let cleanWinId = normalizeWindowId(windowId)
    let appElem = AXUIElementCreateApplication(pid)
    enableManualAccessibility(appElem)

    let rootElem: AXUIElement
    switch resolveAXWindow(pid: pid, windowId: cleanWinId) {
    case .matched(let win):
        rootElem = win
    case .notMatched(let reason):
        if cleanWinId != nil {
            jsonOut(makeClickFailureOut(
                reason: reason,
                error: "Could not resolve target window '\(cleanWinId!)' for pid \(pid) (\(reason)). Refused to click.",
                candidates: []
            ))
            return 4
        }
        rootElem = appElem
    }
    waitForElectronAXTree(rootElem, pid: pid)

    let windowFrame: ElementFrame?
    if let (winPt, winSz) = axPointAndSize(rootElem), winSz.width > 1 && winSz.height > 1 {
        windowFrame = ElementFrame(x: Double(winPt.x), y: Double(winPt.y), width: Double(winSz.width), height: Double(winSz.height))
    } else {
        windowFrame = nil
    }

    struct RawVisitedNode {
        let elem: AXUIElement
        let treeIndex: Int
        let role: String
        let subrole: String
        let title: String
        let description: String
        let help: String
        let value: String
        let identifier: String
        let domId: String
        let matchedAttrs: Bool
        let preScore: Int
    }

    var matchedNodes: [RawVisitedNode] = []
    var nearMissNodes: [RawVisitedNode] = []
    var visited = 0
    let maxNodes = 15000

    func walk(_ elem: AXUIElement, depth: Int) {
        if depth > 52 || visited >= maxNodes { return }
        let idx = visited
        visited += 1

        let role = axString(elem, kAXRoleAttribute) ?? ""
        let roleLower = role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        let skipAsCandidate = (roleLower == "axapplication") || (roleLower == "axwindow" && !spec.roles.contains("axwindow"))
        if !skipAsCandidate && !role.isEmpty {
            let title = axString(elem, kAXTitleAttribute) ?? ""
            let desc = axString(elem, kAXDescriptionAttribute) ?? ""
            let help = axString(elem, kAXHelpAttribute) ?? ""
            let identifier = axString(elem, kAXIdentifierAttribute) ?? ""
            let domId = axString(elem, "AXDOMIdentifier") ?? ""
            let needVal = spec.needsValueField || (title.isEmpty && desc.isEmpty && help.isEmpty)
            let val = needVal ? (axString(elem, kAXValueAttribute) ?? "") : ""
            let subrole = spec.subroles.isEmpty ? "" : (axString(elem, kAXSubroleAttribute) ?? "")

            let lightSnap = ElementSnapshot(
                treeIndex: idx,
                role: role,
                subrole: subrole,
                title: title,
                description: desc,
                help: help,
                value: val,
                identifier: identifier,
                domId: domId,
                enabled: true,
                hidden: false,
                focused: false,
                selected: false,
                frame: nil
            )
            let (isMatch, _) = elementMatchesSpecAttributes(lightSnap, spec: spec)
            if isMatch {
                matchedNodes.append(RawVisitedNode(
                    elem: elem,
                    treeIndex: idx,
                    role: role,
                    subrole: subrole.isEmpty ? (axString(elem, kAXSubroleAttribute) ?? "") : subrole,
                    title: title,
                    description: desc,
                    help: help,
                    value: val,
                    identifier: identifier,
                    domId: domId,
                    matchedAttrs: true,
                    preScore: 1000
                ))
            } else {
                let pre = scoreClosestCandidate(lightSnap, spec: spec, usableFrame: false)
                if pre > 0 {
                    nearMissNodes.append(RawVisitedNode(
                        elem: elem,
                        treeIndex: idx,
                        role: role,
                        subrole: subrole,
                        title: title,
                        description: desc,
                        help: help,
                        value: val,
                        identifier: identifier,
                        domId: domId,
                        matchedAttrs: false,
                        preScore: pre
                    ))
                }
            }
        }

        for child in axChildren(elem) {
            walk(child, depth: depth + 1)
        }
    }

    walk(rootElem, depth: 0)

    func hydrateSnapshot(_ node: RawVisitedNode) -> ElementSnapshot {
        let frame: ElementFrame?
        if let (pt, sz) = axPointAndSize(node.elem) {
            frame = ElementFrame(x: Double(pt.x), y: Double(pt.y), width: Double(sz.width), height: Double(sz.height))
        } else {
            frame = nil
        }
        let subrole = node.subrole.isEmpty ? (axString(node.elem, kAXSubroleAttribute) ?? "") : node.subrole
        let enabled = axBoolDefaultTrue(node.elem, kAXEnabledAttribute)
        let hidden = axBool(node.elem, "AXHidden")
        let focused = axBool(node.elem, kAXFocusedAttribute)
        let selected = axBool(node.elem, kAXSelectedAttribute)
        return ElementSnapshot(
            treeIndex: node.treeIndex,
            role: node.role,
            subrole: subrole,
            title: node.title,
            description: node.description,
            help: node.help,
            value: node.value,
            identifier: node.identifier,
            domId: node.domId,
            enabled: enabled,
            hidden: hidden,
            focused: focused,
            selected: selected,
            frame: frame
        )
    }

    // Hydrate all matched nodes first; only hydrate top near-miss nodes if we need closest candidates on failure
    var hydratedNodes: [(elem: AXUIElement, snap: ElementSnapshot)] = matchedNodes.map { ($0.elem, hydrateSnapshot($0)) }
    var resolution = resolveClickElementMatch(
        spec: spec,
        elements: hydratedNodes.map { $0.snap },
        windowFrame: windowFrame,
        requireOnDisplay: true,
        totalInspectedCount: visited
    )

    if !resolution.ok {
        // Hydrate top near-miss candidates so the failure response includes real closest elements & frames
        let topNearMisses = nearMissNodes
            .sorted { a, b in
                if a.preScore != b.preScore { return a.preScore > b.preScore }
                return a.treeIndex < b.treeIndex
            }
            .prefix(24)
        for nm in topNearMisses {
            hydratedNodes.append((nm.elem, hydrateSnapshot(nm)))
        }
        resolution = resolveClickElementMatch(
            spec: spec,
            elements: hydratedNodes.map { $0.snap },
            windowFrame: windowFrame,
            requireOnDisplay: true,
            totalInspectedCount: visited
        )
    }

    guard resolution.ok,
          let chosenInputIdx = resolution.chosenIndexInInput,
          chosenInputIdx >= 0 && chosenInputIdx < hydratedNodes.count,
          let chosenCand = resolution.chosenCandidate,
          let clickPt = chosenCand.clickPoint,
          let chosenFrame = chosenCand.frame else {
        jsonOut(makeClickFailureOut(
            reason: resolution.reason ?? "no_matching_element",
            error: resolution.error ?? "No matching element found. Refused to click.",
            matchCount: resolution.matchCount,
            candidates: resolution.candidates
        ))
        return 1
    }

    let chosenElem = hydratedNodes[chosenInputIdx].elem
    let cx = clickPt.x
    let cy = clickPt.y
    guard chosenCand.enabled else { return refusedActivation("disabled", "The matched control is disabled.") }
    let beforeProbe = captureWindowDeltaProbe(pid: pid, windowId: cleanWinId, rootElem: rootElem)
    let focus = ["AXTextArea", "AXTextField", "AXComboBox"].contains(chosenCand.role)
    let code = activateControl(chosenElem, pid: pid, windowId: cleanWinId, kind: focus ? "focus" : "click",
                               point: CGPoint(x: cx, y: cy)) {
        guard let frame = elementFrame(chosenElem),
              frame == CGRect(x: chosenFrame.x, y: chosenFrame.y, width: chosenFrame.width, height: chosenFrame.height),
              let fresh = readClickIdentity(chosenElem), elementMatchesSpecAttributes(fresh, spec: spec).0,
              fresh.role == chosenCand.role, fresh.title ?? "" == chosenCand.title,
              fresh.description ?? "" == chosenCand.description, fresh.identifier ?? "" == chosenCand.identifier,
              case .matched(let current) = resolveAXWindow(pid: pid, windowId: cleanWinId),
              CFEqual(current, rootElem), elementWindowId(chosenElem) == elementWindowId(rootElem) else { return false }
        return !focus || checkFocusState(pid: pid, windowId: cleanWinId).verified
    }
    guard code == 0 else { return code }
    // A delayed or invisible effect still counts as a dispatch. Never repeat it.
    let delta = waitForWindowDelta(before: beforeProbe, pid: pid, windowId: cleanWinId, rootElem: rootElem)
    jsonOut(ClickElementOut(
        ok: true, clicked: true, method: focus ? "ax_focus" : "ax_press",
        role: chosenCand.role, label: resolution.chosenLabel, x: cx, y: cy,
        width: chosenFrame.width, height: chosenFrame.height, matchCount: resolution.matchCount,
        clickedElement: chosenCand, reason: nil, error: nil, candidates: nil, delta: delta
    ))
    return 0
}

private func readClickIdentity(_ element: AXUIElement) -> ElementSnapshot? {
    guard let role = axString(element, kAXRoleAttribute) else { return nil }
    return ElementSnapshot(treeIndex: nil, role: role, subrole: axString(element, kAXSubroleAttribute),
                           title: axString(element, kAXTitleAttribute), description: axString(element, kAXDescriptionAttribute),
                           help: axString(element, kAXHelpAttribute), value: axString(element, kAXValueAttribute),
                           identifier: axString(element, kAXIdentifierAttribute), domId: axString(element, "AXDOMIdentifier"),
                           enabled: true, hidden: false, focused: nil, selected: nil, frame: nil)
}

/// Locates the lowest/primary editable text composer (AXTextArea / AXTextField) inside the app's
/// specific window and verifies focus through AX readback so relay typing
/// lands directly in the chat input even if focus had drifted elsewhere.
@discardableResult
func focusChatInput(pid: Int32, windowId: String? = nil) -> Int32 {
    let cleanWinId = normalizeWindowId(windowId)
    guard AXIsProcessTrusted() else {
        jsonOut(FocusChatInputOut(focused: false, role: nil, label: nil, windowId: cleanWinId, reason: "not_trusted"))
        return 4
    }
    let appElem = AXUIElementCreateApplication(pid)
    enableManualAccessibility(appElem)

    let rootElem: AXUIElement
    switch resolveAXWindow(pid: pid, windowId: cleanWinId) {
    case .matched(let win):
        rootElem = win
    case .notMatched(let reason):
        if cleanWinId != nil {
            jsonOut(FocusChatInputOut(focused: false, role: nil, label: nil, windowId: cleanWinId, reason: reason))
            return 4
        }
        rootElem = appElem
    }
    waitForElectronAXTree(rootElem, pid: pid)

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
            // Skip find/search inputs, command palettes, and disabled inputs
            let looksLikeSearch = combined.contains("search") || combined.contains("find") || combined.contains("filter") || combined.contains("quick open") || combined.contains("command palette")
            let isEnabled = axBoolDefaultTrue(elem, kAXEnabledAttribute)
            var settable = DarwinBoolean(false)
            AXUIElementIsAttributeSettable(elem, kAXValueAttribute as CFString, &settable)
            if !looksLikeSearch, isEnabled, (settable.boolValue || role == "AXTextArea"), let (pt, sz) = axPointAndSize(elem), sz.width >= 100 && sz.height >= 18 {
                let isCodeEditor = combined.contains("editor content") || combined.contains("code editor") || combined.contains("monaco") || combined.contains("main editor")
                let chatBonus: Double = (combined.contains("chat") || combined.contains("ask") || combined.contains("message") || combined.contains("prompt") || combined.contains("follow") || combined.contains("composer")) ? 800 : 0
                let editorPenalty: Double = isCodeEditor ? -2000 : 0
                let score = Double(pt.y) * 0.5 + Double(sz.width) * 0.15 + (role == "AXTextArea" ? 250 : 0) + chatBonus + editorPenalty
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
        let code = activateControl(target, pid: pid, windowId: cleanWinId, kind: "focus", point: bestCenter) {
            guard let frame = elementFrame(target),
                  CGPoint(x: frame.midX, y: frame.midY) == bestCenter,
                  elementWindowId(target) == elementWindowId(rootElem) else { return false }
            return checkFocusState(pid: pid, windowId: cleanWinId).verified
        }
        guard code == 0 else { return code }
        jsonOut(FocusChatInputOut(focused: true, role: bestRole, label: bestLabel, windowId: cleanWinId, reason: nil))
    } else {
        jsonOut(FocusChatInputOut(focused: false, role: nil, label: nil, windowId: cleanWinId, reason: "no_editable_input_found"))
        return 4
    }
    return 0
}

/// Finds an AXButton matching any comma-separated label inside a target app's specific window/dialog and presses it.
@discardableResult
func clickButton(pid: Int32, labelsCsv: String, windowId: String? = nil) -> Int32 {
    let cleanWinId = normalizeWindowId(windowId)
    guard AXIsProcessTrusted() else {
        jsonOut(ClickButtonOut(clicked: false, label: nil, windowId: cleanWinId, reason: "not_trusted"))
        return 2
    }
    let wanted = labelsCsv.lowercased().split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
    let appElem = AXUIElementCreateApplication(pid)
    enableManualAccessibility(appElem)
    usleep(80_000)
    let rootElem: AXUIElement
    switch resolveAXWindow(pid: pid, windowId: cleanWinId) {
    case .matched(let win):
        rootElem = win
    case .notMatched(let reason):
        if cleanWinId != nil {
            jsonOut(ClickButtonOut(clicked: false, label: nil, windowId: cleanWinId, reason: reason))
            return 4
        }
        rootElem = appElem
    }
    var visited = 0
    var matches: [(AXUIElement, String)] = []
    func matchedLabel(_ element: AXUIElement) -> String? {
        guard axString(element, kAXRoleAttribute) == "AXButton",
              axBoolDefaultTrue(element, kAXEnabledAttribute), !axBool(element, "AXHidden") else { return nil }
        return [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute]
            .compactMap { axString(element, $0)?.lowercased() }
            .first { !$0.isEmpty && wanted.contains($0) }
    }

    func walk(_ elem: AXUIElement, depth: Int) {
        if matches.count > 1 || depth > 22 || visited > 2000 { return }
        visited += 1
        if let label = matchedLabel(elem) { matches.append((elem, label)) }
        for child in axChildren(elem) { walk(child, depth: depth + 1) }
    }

    walk(rootElem, depth: 0)
    guard matches.count == 1, let (element, label) = matches.first, visited <= 2000 else {
        let reason = matches.isEmpty ? "no_matching_button" : "ambiguous_button"
        jsonOut(ClickButtonOut(clicked: false, label: nil, windowId: cleanWinId, reason: reason))
        return 4
    }
    let frame = elementFrame(element)
    let point = frame.map { CGPoint(x: $0.midX, y: $0.midY) }
    let code = activateControl(element, pid: pid, windowId: cleanWinId, point: point) {
        matchedLabel(element) == label && frame == elementFrame(element) && elementWindowId(element) == elementWindowId(rootElem)
    }
    guard code == 0 else { return code }
    jsonOut(ClickButtonOut(clicked: true, label: label, windowId: cleanWinId, reason: nil))
    return 0
}

@discardableResult
func runOCR(imagePath: String) -> Int32 {
    let url = URL(fileURLWithPath: imagePath)
    guard let nsImage = NSImage(contentsOf: url),
          let cgImage = nsImage.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        helperEmitStderr("Failed to load image: \(imagePath)")
        return 1
    }

    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true

    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    do {
        try handler.perform([request])
        let observations = request.results ?? []
        let lines = observations.compactMap { $0.topCandidates(1).first?.string }
        helperEmitStdout(lines.joined(separator: "\n"))
        return 0
    } catch {
        helperEmitStderr("OCR error: \(error)")
        return 1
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
    helperEmitStdout(String(format: "%.2f", minIdle))
}

struct TargetWindowSpec {
    let pid: Int32
    let windowId: String?
}

struct InputRefusedOut: Codable {
    let ok: Bool
    let refused: Bool
    let action: String
    let reason: String
    let error: String
    let targetPid: Int32
    let targetWindowId: String?
    let frontmostPid: Int32
    let frontmostApp: String
    let onCurrentSpace: Bool
}

func emitInputRefused(
    action: String,
    reason: String,
    error: String,
    targetPid: Int32,
    targetWindowId: String?,
    frontmostPid: Int32,
    frontmostApp: String,
    onCurrentSpace: Bool
) {
    jsonOut(InputRefusedOut(
        ok: false,
        refused: true,
        action: action,
        reason: reason,
        error: error,
        targetPid: targetPid,
        targetWindowId: targetWindowId,
        frontmostPid: frontmostPid,
        frontmostApp: frontmostApp,
        onCurrentSpace: onCurrentSpace
    ))
    helperEmitStderr(error)
    helperCapture.lastExitCode = 4
}

@discardableResult
func assertTargetFocusedOrFail(
    action: String,
    target: TargetWindowSpec,
    beforeExit: (() -> Void)? = nil
) -> FocusStatusOut? {
    if helperCapture.cursor?.canContinue() == false {
        beforeExit?()
        helperCapture.lastExitCode = refusedActivation("control_unavailable", "Action cancelled before input.")
        return nil
    }
    let status = checkFocusState(pid: target.pid, windowId: target.windowId)
    if !status.verified {
        beforeExit?()
        let reason = status.reason ?? "focus_unverified"
        let frontDesc = status.frontmostApp.isEmpty ? "pid \(status.frontmostPid)" : "\(status.frontmostApp) (pid \(status.frontmostPid))"
        let targetDesc = target.windowId != nil ? "pid \(target.pid) window \(target.windowId!)" : "pid \(target.pid)"
        let errMsg = "Refused \(action): target \(targetDesc) is not frontmost and visible on screen (\(reason); frontmost=\(frontDesc), onCurrentSpace=\(status.onCurrentSpace))"
        emitInputRefused(
            action: action,
            reason: reason,
            error: errMsg,
            targetPid: target.pid,
            targetWindowId: status.targetWindowId ?? target.windowId,
            frontmostPid: status.frontmostPid,
            frontmostApp: status.frontmostApp,
            onCurrentSpace: status.onCurrentSpace
        )
        return nil
    }
    return status
}

struct ExpectedMark {
    var label: String?
    var role: String?
    var bounds: String?
}

struct ParsedInputArgs {
    let expected: ExpectedMark
    let positional: [String]
    let pid: Int32?
    let windowId: String?
    let hasEnter: Bool
}

func parseInputArgs(_ allArgs: [String], startIndex: Int) -> ParsedInputArgs {
    var positional: [String] = []
    var pid: Int32? = nil
    var windowId: String? = nil
    var hasEnter = false
    var stopFlags = false
    var expected = ExpectedMark()
    var i = startIndex
    while i < allArgs.count {
        let a = allArgs[i]
        if stopFlags {
            positional.append(a)
            i += 1
            continue
        }
        if a == "--" {
            stopFlags = true
            i += 1
            continue
        }
        if ["click", "right-click", "safe-click", "safe-right-click"].contains(allArgs[1]),
           ["--expected-role", "--expected-label", "--expected-frame"].contains(a), i + 1 < allArgs.count {
            switch a {
            case "--expected-label": expected.label = allArgs[i + 1]
            case "--expected-role": expected.role = allArgs[i + 1]
            default: expected.bounds = allArgs[i + 1]
            }
            i += 2
            continue
        }
        if a == "--pid" || a == "--target-pid" {
            if i + 1 < allArgs.count {
                pid = Int32(allArgs[i + 1])
                i += 2
                continue
            }
        } else if a.hasPrefix("--pid=") {
            pid = Int32(String(a.dropFirst("--pid=".count)))
            i += 1
            continue
        } else if a.hasPrefix("--target-pid=") {
            pid = Int32(String(a.dropFirst("--target-pid=".count)))
            i += 1
            continue
        } else if a == "--window" || a == "--target-window" {
            if i + 1 < allArgs.count {
                windowId = normalizeWindowId(allArgs[i + 1])
                i += 2
                continue
            }
        } else if a.hasPrefix("--window=") {
            windowId = normalizeWindowId(String(a.dropFirst("--window=".count)))
            i += 1
            continue
        } else if a.hasPrefix("--target-window=") {
            windowId = normalizeWindowId(String(a.dropFirst("--target-window=".count)))
            i += 1
            continue
        } else if a == "--enter" {
            hasEnter = true
            i += 1
            continue
        }
        positional.append(a)
        i += 1
    }
    return ParsedInputArgs(expected: expected, positional: positional, pid: pid, windowId: windowId, hasEnter: hasEnter)
}

func requireTargetWindow(_ parsed: ParsedInputArgs, action: String) -> TargetWindowSpec? {
    guard let pid = parsed.pid, pid > 0, let winId = normalizeWindowId(parsed.windowId) else {
        let frontApp = NSWorkspace.shared.frontmostApplication
        let frontPid = frontApp?.processIdentifier ?? -1
        let frontName = frontApp?.localizedName ?? ""
        emitInputRefused(
            action: action,
            reason: "missing_target_window",
            error: "Refused \(action): --pid <pid> and --window <window-id> are required so input cannot be sent to another app",
            targetPid: parsed.pid ?? -1,
            targetWindowId: parsed.windowId,
            frontmostPid: frontPid,
            frontmostApp: frontName,
            onCurrentSpace: false
        )
        return nil
    }
    return TargetWindowSpec(pid: pid, windowId: winId)
}

// The semantic target determines dispatch. A marker is optional and has no input capability.
private func axHit(_ point: CGPoint) -> AXUIElement? {
    guard point.x.isFinite, point.y.isFinite, activeDisplayBounds().contains(where: { $0.contains(point) }) else { return nil }
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit) == .success else { return nil }
    return hit
}

private func elementWindowId(_ element: AXUIElement) -> CGWindowID? {
    var wid: CGWindowID = 0
    return _AXUIElementGetWindow(element, &wid) == .success && wid != 0 ? wid : nil
}

private func elementFrame(_ element: AXUIElement) -> CGRect? {
    guard let (origin, size) = axPointAndSize(element), size.width > 0, size.height > 0 else { return nil }
    return CGRect(origin: origin, size: size)
}

private func visibleTargetPoint(_ element: AXUIElement, pid: Int32, point: CGPoint?) -> CGPoint? {
    guard let point = point, NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
          let hit = axHit(point), CFEqual(hit, element) else { return nil }
    return point
}

private func isFocusedField(_ element: AXUIElement, pid: Int32) -> Bool {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(AXUIElementCreateApplication(pid), kAXFocusedUIElementAttribute as CFString, &ref) == .success,
          let focused = ref, CFGetTypeID(focused) == AXUIElementGetTypeID() else { return false }
    return CFEqual(focused, element)
}

// Electron can acknowledge AXFocused before its focused element changes.
// Poll only the readback. Never repeat the action or accept another window.
private func waitForFieldFocus(_ element: AXUIElement, pid: Int32, windowId: String?) -> Bool {
    let deadline = ProcessInfo.processInfo.systemUptime + 0.35
    repeat {
        guard checkFocusState(pid: pid, windowId: windowId).verified else { return false }
        if isFocusedField(element, pid: pid) { return true }
        usleep(20_000)
    } while ProcessInfo.processInfo.systemUptime < deadline
    return false
}

func refusedActivation(_ reason: String, _ message: String) -> Int32 {
    jsonOut(makeClickFailureOut(method: "refused", reason: reason, error: message))
    helperEmitStderr(message)
    return 4
}

/// One call to the target, including when the app times out or changes focus.
/// Caller-specific checks run again after the host has acknowledged the start.
func activateControl(_ element: AXUIElement, pid: Int32, windowId: String?, kind: String = "click",
                     action: String = kAXPressAction, point: CGPoint?, verify: () -> Bool) -> Int32 {
    let focus = kind == "focus"
    let method = focus ? "ax_focus" : action == kAXShowMenuAction ? "ax_show_menu" : "ax_press"
    if focus {
        var settable = DarwinBoolean(false)
        if !isFocusedField(element, pid: pid) &&
            (AXUIElementIsAttributeSettable(element, kAXFocusedAttribute as CFString, &settable) != .success || !settable.boolValue) {
            return skipPointerAction(kind, windowId: windowId)
        }
    } else {
        var names: CFArray?
        guard AXUIElementCopyActionNames(element, &names) == .success,
              let actions = names as? [String], actions.contains(action) else {
            return skipPointerAction(kind, windowId: windowId)
        }
    }
    let visible = visibleTargetPoint(element, pid: pid, point: point)
    let visibleWindow = elementWindowId(element).map { "mac-\($0)" } ?? windowId
    let cursor = CursorAction(kind, method, windowId: visibleWindow, point: visible)
    guard cursor.begin() else { return 4 }
    guard axBoolDefaultTrue(element, kAXEnabledAttribute), !axBool(element, "AXHidden"), verify() else {
        cursor.finish("failed", reason: "stale_target")
        return refusedActivation("stale_target", "Target changed before \(kind).")
    }
    guard cursor.canContinue() else {
        cursor.finish("failed", reason: "control_unavailable")
        return refusedActivation("control_unavailable", "Action cancelled before activation.")
    }

    let result: AXError
    if focus {
        result = isFocusedField(element, pid: pid) ? .success :
            AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    } else {
        result = AXUIElementPerformAction(element, action as CFString)
    }
    guard result == .success, !focus || waitForFieldFocus(element, pid: pid, windowId: windowId) else {
        cursor.finish("unverified", reason: "unverified")
        if result == .success {
            return refusedActivation("unverified", "Could not verify focus on the exact field and window. Do not repeat the action.")
        }
        return refusedActivation("unverified", "Could not verify \(kind) (AX \(result.rawValue)). Do not repeat the action.")
    }
    cursor.finish("accepted")
    return 0
}

private func activateAt(_ point: CGPoint, target: TargetWindowSpec, right: Bool, expected: ExpectedMark) -> Int32 {
    guard let status = assertTargetFocusedOrFail(action: right ? "right-click" : "click", target: target) else { return 4 }
    guard CGRect(x: status.x, y: status.y, width: status.width, height: status.height).contains(point),
          let element = axHit(point), let frame = elementFrame(element), frame.contains(point),
          let wid = parseCGWindowId(target.windowId), elementWindowId(element) == wid else {
        return refusedActivation("stale_target", "No current control at this point in the intended window.")
    }
    let role = axString(element, kAXRoleAttribute) ?? ""
    let field = !right && ["AXTextArea", "AXTextField", "AXComboBox"].contains(role)
    let pressable = ["AXButton", "AXLink", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXDisclosureTriangle"]
    guard field || right || pressable.contains(role) else { return skipPointerAction("click", windowId: target.windowId) }
    func stillMatches() -> Bool {
        var owner: pid_t = 0
        guard AXUIElementGetPid(element, &owner) == .success, owner == target.pid,
              elementWindowId(element) == wid, elementFrame(element) == frame,
              axString(element, kAXRoleAttribute) == role,
              checkFocusState(pid: target.pid, windowId: target.windowId).verified,
              let current = axHit(point), CFEqual(current, element) else { return false }
        if let wantedRole = expected.role, role != wantedRole { return false }
        if let bounds = expected.bounds {
            let values = bounds.split(separator: ",").compactMap { Double($0) }
            guard values.count == 4, zip(values, [frame.minX, frame.minY, frame.width, frame.height])
                .allSatisfy({ abs($0 - $1) <= 2 }) else { return false }
        }
        guard let label = expected.label.map(normalizeMatchText) else { return true }
        let attributes = [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute, kAXIdentifierAttribute, "AXDOMIdentifier", kAXValueAttribute]
        return !label.isEmpty && attributes.contains { normalizeMatchText(axString(element, $0) ?? "") == label }
    }
    guard stillMatches() else { return refusedActivation("stale_target", "Target no longer matches the selected mark.") }
    let result = activateControl(element, pid: target.pid, windowId: target.windowId, kind: field ? "focus" : "click",
                                 action: right ? kAXShowMenuAction : kAXPressAction, point: point, verify: stillMatches)
    if result == 0 {
        let method = field ? "ax_focus" : right ? "ax_show_menu" : "ax_press"
        helperEmitStdout(#"{"ok":true,"clicked":true,"method":"\#(method)"}"#)
    }
    return result
}

@discardableResult
func typeUnicode(_ text: String, pressEnter: Bool, target: TargetWindowSpec) -> Bool {
    guard assertTargetFocusedOrFail(action: "type-unicode", target: target) != nil else { return false }
    let src = makeSyntheticEventSource()
    var idx = 0
    for ch in text.utf16 {
        if idx == 0 || idx % 4 == 0 {
            guard assertTargetFocusedOrFail(action: "type-unicode", target: target) != nil else { return false }
        }
        var c = ch
        let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true)
        down?.flags = []
        down?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &c)
        down?.post(tap: .cghidEventTap)
        usleep(8_000)
        let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false)
        up?.flags = []
        up?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &c)
        up?.post(tap: .cghidEventTap)
        usleep(8_000)
        idx += 1
    }
    if pressEnter {
        guard assertTargetFocusedOrFail(action: "type-unicode-enter", target: target) != nil else { return false }
        sendKey(keyCode: 36, flags: [])
    }
    return true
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

func sendHotkey(_ spec: String, target: TargetWindowSpec) {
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
    guard let code = keyMap[keyName] else {
        helperEmitStderr("Unsupported hotkey key: \(keyName)")
        helperCapture.lastExitCode = 1
        return
    }
    guard assertTargetFocusedOrFail(action: "hotkey", target: target) != nil else { return }
    sendKey(keyCode: code, flags: flags)
    helperEmitStdout("{\"sent\":true}")
}

struct PasteMediaOut: Codable {
    let pasted: Bool
    let copied: Bool
    let kind: String
    let path: String
    let error: String?
}

@discardableResult
func typeText(_ text: String, pressEnter: Bool, target: TargetWindowSpec) -> Bool {
    guard assertTargetFocusedOrFail(action: "type", target: target) != nil else { return false }
    let profile = currentActionSpeedProfile()
    let pb = NSPasteboard.general
    let previous = pb.string(forType: .string)
    let restoreClipboard = {
        if let prev = previous {
            pb.clearContents()
            pb.setString(prev, forType: .string)
        }
    }
    pb.clearContents()
    pb.setString(text, forType: .string)
    usleep(profile.pastePreKeyUs)
    guard assertTargetFocusedOrFail(action: "type", target: target, beforeExit: restoreClipboard) != nil else { return false }
    sendKey(keyCode: 9, flags: .maskCommand)
    usleep(profile.pasteBeforeEnterUs)
    if pressEnter {
        guard assertTargetFocusedOrFail(action: "type-enter", target: target, beforeExit: restoreClipboard) != nil else { return false }
        sendKey(keyCode: 36, flags: [])
    }
    usleep(profile.pasteBeforeRestoreUs)
    restoreClipboard()
    helperEmitStdout("{\"typed\":true}")
    return true
}

@discardableResult
func pasteMedia(filePath: String, pressPaste: Bool, target: TargetWindowSpec? = nil) -> Int32 {
    if pressPaste {
        guard let target = target else {
            let frontApp = NSWorkspace.shared.frontmostApplication
            emitInputRefused(
                action: "paste-media",
                reason: "missing_target_window",
                error: "Refused paste-media: --pid <pid> and --window <window-id> are required",
                targetPid: -1,
                targetWindowId: nil,
                frontmostPid: frontApp?.processIdentifier ?? -1,
                frontmostApp: frontApp?.localizedName ?? "",
                onCurrentSpace: false
            )
            return 4
        }
        guard assertTargetFocusedOrFail(action: "paste-media", target: target) != nil else { return 4 }
    }

    let url = URL(fileURLWithPath: filePath)
    guard FileManager.default.fileExists(atPath: url.path) else {
        jsonOut(PasteMediaOut(pasted: false, copied: false, kind: "missing", path: url.path, error: "File does not exist"))
        return 1
    }

    let pb = NSPasteboard.general
    let previous = pressPaste ? pb.string(forType: .string) : nil
    let restoreClipboard = {
        if let prev = previous {
            pb.clearContents()
            pb.setString(prev, forType: .string)
        }
    }

    let ext = url.pathExtension.lowercased()
    let imageExts: Set<String> = ["png", "jpg", "jpeg", "webp", "gif", "bmp", "tif", "tiff", "heic", "heif"]
    var kind = "file"
    var wroteOk = false

    if imageExts.contains(ext), let img = NSImage(contentsOf: url) {
        kind = "image"
        pb.clearContents()
        let item = NSPasteboardItem()
        item.setString(url.absoluteString, forType: .fileURL)
        if ext == "png", let rawPng = try? Data(contentsOf: url) {
            item.setData(rawPng, forType: .png)
        }
        if let tiff = img.tiffRepresentation {
            item.setData(tiff, forType: .tiff)
            if ext != "png",
               let rep = NSBitmapImageRep(data: tiff),
               let pngData = rep.representation(using: .png, properties: [:]) {
                item.setData(pngData, forType: .png)
            }
        }
        wroteOk = pb.writeObjects([item])
    }

    if !wroteOk {
        pb.clearContents()
        wroteOk = pb.writeObjects([url as NSURL])
    }

    guard wroteOk else {
        jsonOut(PasteMediaOut(pasted: false, copied: false, kind: kind, path: url.path, error: "Failed to write media to NSPasteboard"))
        return 1
    }

    if pressPaste, let target = target {
        let profile = currentActionSpeedProfile()
        usleep(profile.pastePreKeyUs)
        guard assertTargetFocusedOrFail(action: "paste-media", target: target, beforeExit: restoreClipboard) != nil else { return 4 }
        sendKey(keyCode: 9, flags: .maskCommand)
        usleep(profile.mediaBeforeRestoreUs)
        restoreClipboard()
    }

    jsonOut(PasteMediaOut(pasted: pressPaste, copied: true, kind: kind, path: url.path, error: nil))
    return 0
}

func checkFocusState(pid: Int32, windowId: String?) -> FocusStatusOut {
    if helperCapture.active { CFRunLoopRunInMode(.defaultMode, 0.001, false) }
    let frontApp = NSWorkspace.shared.frontmostApplication
    let frontPid = frontApp?.processIdentifier ?? -1
    let frontName = frontApp?.localizedName ?? ""
    let onScreenMap = currentOnScreenWindowMap()

    var windowExists = false
    var pidMismatch = false
    var onCurrentSpace = false
    var minimized = false
    var windowTitle = ""
    var x = 0.0, y = 0.0, w = 0.0, h = 0.0

    let cleanWinId = normalizeWindowId(windowId)
    let targetWid = parseCGWindowId(cleanWinId)
    if let wid = targetWid {
        if let cg = cgWindowInfo(for: wid) {
            if let ownerPid = cg[kCGWindowOwnerPID as String] as? Int32, ownerPid != pid {
                pidMismatch = true
            } else {
                windowExists = true
                let liveEntry = onScreenMap[wid]
                // Strictly require CGWindowList .optionOnScreenOnly + active-display intersection;
                // never trust Accessibility alone because AX can report a full-screen window on another
                // Space as kAXFocusedWindowAttribute before (or without) the Space switch actually happening.
                onCurrentSpace = (liveEntry != nil)
                let src = liveEntry ?? cg
                windowTitle = (src[kCGWindowName as String] as? String) ?? ""
                let bounds = extractCGBounds(src)
                x = Double(bounds.origin.x)
                y = Double(bounds.origin.y)
                w = Double(bounds.size.width)
                h = Double(bounds.size.height)
            }
        }
    } else if let syn = parseSyntheticAXWindowId(cleanWinId) {
        if syn.pid != pid {
            pidMismatch = true
        }
    } else if cleanWinId == nil && NSRunningApplication(processIdentifier: pid) != nil {
        windowExists = true
        onCurrentSpace = countOnScreenWindows(forPid: pid) > 0
    }

    var focusedWindowMatches = (frontPid == pid) && !pidMismatch
    if AXIsProcessTrusted() && !pidMismatch {
        let appElem = AXUIElementCreateApplication(pid)
        if case .matched(let axWin) = resolveAXWindow(pid: pid, windowId: cleanWinId) {
            windowExists = true
            minimized = axBool(axWin, kAXMinimizedAttribute)
            if let t = axString(axWin, kAXTitleAttribute), !t.isEmpty {
                windowTitle = t
            }
            if (w <= 0 || h <= 0), let (pt, sz) = axPointAndSize(axWin) {
                x = Double(pt.x); y = Double(pt.y); w = Double(sz.width); h = Double(sz.height)
            }
            if targetWid == nil {
                var axWid: CGWindowID = 0
                if _AXUIElementGetWindow(axWin, &axWid) == .success && axWid != 0 {
                    onCurrentSpace = (onScreenMap[axWid] != nil)
                } else {
                    onCurrentSpace = !minimized && countOnScreenWindows(forPid: pid) > 0
                }
            }
        }
        if frontPid == pid, let targetWid = targetWid {
            var focusedWinRef: CFTypeRef?
            var confirmedViaFocusedAttr = false
            if AXUIElementCopyAttributeValue(appElem, kAXFocusedWindowAttribute as CFString, &focusedWinRef) == .success,
               let fw = focusedWinRef {
                var fwid: CGWindowID = 0
                if _AXUIElementGetWindow(fw as! AXUIElement, &fwid) == .success && fwid != 0 {
                    confirmedViaFocusedAttr = true
                    focusedWindowMatches = (fwid == targetWid)
                }
            }
            if !confirmedViaFocusedAttr && countOnScreenWindows(forPid: pid) > 1 {
                focusedWindowMatches = false
            }
        }
    }

    let isFocused = !pidMismatch && windowExists && (frontPid == pid) && focusedWindowMatches && !minimized && onCurrentSpace
    let reason: String?
    if isFocused {
        reason = nil
    } else if pidMismatch {
        reason = "window_pid_mismatch"
    } else if !windowExists {
        reason = "window_not_found"
    } else if frontPid != pid {
        reason = "frontmost_is_\(frontName.isEmpty ? String(frontPid) : frontName)"
    } else if minimized {
        reason = "window_minimized"
    } else if !onCurrentSpace {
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
        targetWindowId: cleanWinId,
        windowExists: windowExists,
        onCurrentSpace: onCurrentSpace,
        minimized: minimized,
        windowTitle: windowTitle,
        x: x,
        y: y,
        width: w,
        height: h,
        reason: reason
    )
}

func axBoolDefaultTrue(_ elem: AXUIElement, _ attr: String) -> Bool {
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(elem, attr as CFString, &value)
    if err == .success, let n = value as? NSNumber {
        return n.boolValue
    }
    return true
}

struct WindowMenuItemDescriptor: Codable {
    let index: Int
    let title: String
    let enabled: Bool
    let hasSubmenu: Bool
    let markChar: String
    let isSeparator: Bool
}

struct WindowMenuMatchCandidate: Codable {
    let index: Int
    let title: String
    let score: Int
    let markChar: String
}

private let windowMenuBarTitles: Set<String> = [
    "window", "windows", "fenster", "fenêtre", "ventana", "finestra",
    "ウインドウ", "ウィンドウ", "窗口", "視窗", "윈도우", "janela",
    "venster", "окно", "okno", "fönster", "vindue", "vindu", "ikkuna", "pencere"
]

private let standardWindowMenuCommands: Set<String> = [
    "minimize", "minimize all", "zoom", "zoom all", "fill", "center",
    "bring all to front", "arrange in front", "merge all windows",
    "move tab to new window", "show previous tab", "show next tab", "show all tabs",
    "close", "close window", "close tab", "cycle through windows",
    "switch window...", "switch window…", "new window", "remove window from set",
    "tile window to left of screen", "tile window to right of screen",
    "replace tiled window", "enter full screen", "exit full screen",
    "move & resize", "full screen tile"
]

private let windowMarkChars: Set<String> = ["✓", "✔", "♦", "◆", "•", "–", "-"]

func normalizeMenuTitle(_ raw: String) -> String {
    let nfc = raw.precomposedStringWithCanonicalMapping
    let collapsed = nfc.split(whereSeparator: { $0.isWhitespace || $0.isNewline }).joined(separator: " ")
    return collapsed.trimmingCharacters(in: .whitespacesAndNewlines)
}

func stripAppNameSuffix(_ title: String, appName: String) -> String {
    let normApp = normalizeMenuTitle(appName)
    guard !normApp.isEmpty else { return title }
    let lowerTitle = title.lowercased()
    let lowerApp = normApp.lowercased()
    for sep in [" — ", " – ", " - "] {
        let suffix = sep + lowerApp
        if lowerTitle.hasSuffix(suffix) && title.count > suffix.count {
            let cutIdx = title.index(title.endIndex, offsetBy: -suffix.count)
            return String(title[..<cutIdx]).trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }
    return title
}

func matchesWithEllipsis(_ patternRaw: String, _ fullRaw: String) -> Bool {
    let pattern = patternRaw.replacingOccurrences(of: "...", with: "…")
    guard pattern.contains("…"), pattern != "…" else { return false }
    guard let firstRange = pattern.range(of: "…"),
          let lastRange = pattern.range(of: "…", options: .backwards) else {
        return false
    }
    let prefix = String(pattern[..<firstRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
    let suffix = String(pattern[lastRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
    let matchedLen = prefix.count + suffix.count
    let minRequired = min(6, max(4, fullRaw.count - 2))
    guard matchedLen >= max(4, minRequired), fullRaw.count >= matchedLen else {
        return false
    }
    let fullLower = fullRaw.lowercased()
    let prefixOk = prefix.isEmpty || fullLower.hasPrefix(prefix.lowercased())
    let suffixOk = suffix.isEmpty || fullLower.hasSuffix(suffix.lowercased())
    return prefixOk && suffixOk
}

func windowMenuTitleScore(menuTitle: String, targetTitle: String, appName: String = "") -> Int {
    let m = normalizeMenuTitle(menuTitle)
    let t = normalizeMenuTitle(targetTitle)
    guard !m.isEmpty && !t.isEmpty else { return 0 }

    if m == t { return 100 }

    let mLower = m.lowercased()
    let tLower = t.lowercased()
    if mLower == tLower { return 95 }

    let mStripped = stripAppNameSuffix(m, appName: appName)
    let tStripped = stripAppNameSuffix(t, appName: appName)
    if !mStripped.isEmpty && !tStripped.isEmpty && mStripped.lowercased() == tStripped.lowercased() {
        return 88
    }

    if matchesWithEllipsis(m, t) || matchesWithEllipsis(t, m) ||
       matchesWithEllipsis(mStripped, tStripped) || matchesWithEllipsis(tStripped, mStripped) {
        return 80
    }

    let boundaryDelims = [" — ", " – ", " - ", " (", " · ", " | ", " ["]
    let pairs: [(String, String)] = [
        (mLower, tLower),
        (mStripped.lowercased(), tStripped.lowercased())
    ]
    for (a, b) in pairs {
        if a.count >= 4 && b.hasPrefix(a) {
            let rest = String(b.dropFirst(a.count))
            if boundaryDelims.contains(where: { rest.hasPrefix($0) }) {
                return 72
            }
        }
        if b.count >= 4 && a.hasPrefix(b) {
            let rest = String(a.dropFirst(b.count))
            if boundaryDelims.contains(where: { rest.hasPrefix($0) }) {
                return 72
            }
        }
    }

    return 0
}

func rankWindowMenuCandidates(
    items: [WindowMenuItemDescriptor],
    targetTitle: String,
    appName: String = ""
) -> [WindowMenuMatchCandidate] {
    let normTarget = normalizeMenuTitle(targetTitle)
    guard !normTarget.isEmpty else { return [] }

    // Partition menu items into separator-delimited sections so we can reliably identify
    // the AppKit/Electron window-list section (even if Continuity adds a trailing section).
    var sections: [[Int]] = []
    var current: [Int] = []
    for (pos, item) in items.enumerated() {
        if item.isSeparator || normalizeMenuTitle(item.title).isEmpty {
            if !current.isEmpty {
                sections.append(current)
                current = []
            }
        } else {
            current.append(pos)
        }
    }
    if !current.isEmpty {
        sections.append(current)
    }

    var windowSectionPositions = Set<Int>()
    for sec in sections {
        let hasWindowMark = sec.contains { pos in
            let mc = items[pos].markChar.trimmingCharacters(in: .whitespacesAndNewlines)
            return !mc.isEmpty && windowMarkChars.contains(mc)
        }
        if hasWindowMark {
            for pos in sec { windowSectionPositions.insert(pos) }
        }
    }
    // If no section had a checkmark/diamond (e.g., app doesn't mark active windows),
    // treat the last non-empty section that isn't purely standard commands as the window list.
    if windowSectionPositions.isEmpty, let lastSec = sections.last {
        let allStandardCommands = lastSec.allSatisfy { pos in
            let it = items[pos]
            return it.hasSubmenu || standardWindowMenuCommands.contains(normalizeMenuTitle(it.title).lowercased())
        }
        if !allStandardCommands {
            for pos in lastSec { windowSectionPositions.insert(pos) }
        }
    }

    var candidates: [WindowMenuMatchCandidate] = []
    for (pos, item) in items.enumerated() {
        if item.isSeparator || !item.enabled || item.hasSubmenu { continue }
        let normTitle = normalizeMenuTitle(item.title)
        if normTitle.isEmpty { continue }

        let baseScore = windowMenuTitleScore(menuTitle: item.title, targetTitle: targetTitle, appName: appName)
        if baseScore == 0 { continue }

        let inWindowSection = windowSectionPositions.contains(pos)
        // Guard against clicking standard top-of-menu commands (e.g. "Zoom" command vs a window titled "Zoom")
        if standardWindowMenuCommands.contains(normTitle.lowercased()) && !inWindowSection {
            continue
        }

        var score = baseScore
        if inWindowSection {
            score += 20
        }
        let trimmedMark = item.markChar.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedMark != "✓" && trimmedMark != "✔" {
            score += 5
        }

        candidates.append(WindowMenuMatchCandidate(
            index: item.index,
            title: item.title,
            score: score,
            markChar: trimmedMark
        ))
    }

    candidates.sort { a, b in
        if a.score != b.score { return a.score > b.score }
        return a.index < b.index
    }
    return candidates
}

func readWindowMenuItems(_ windowMenu: AXUIElement) -> [(element: AXUIElement, desc: WindowMenuItemDescriptor)] {
    let children = axChildren(windowMenu)
    var out: [(element: AXUIElement, desc: WindowMenuItemDescriptor)] = []
    out.reserveCapacity(children.count)
    for (idx, child) in children.enumerated() {
        let title = axString(child, kAXTitleAttribute) ?? ""
        let subrole = axString(child, kAXSubroleAttribute) ?? ""
        let isSep = title.isEmpty || subrole == "AXMenuItemSeparator"
        let hasSubmenu = !isSep && axChildren(child).contains(where: { axString($0, kAXRoleAttribute) == "AXMenu" })
        let enabled = !isSep && axBoolDefaultTrue(child, kAXEnabledAttribute)
        let markChar = isSep ? "" : (axString(child, kAXMenuItemMarkCharAttribute) ?? "")
        out.append((
            element: child,
            desc: WindowMenuItemDescriptor(
                index: idx,
                title: title,
                enabled: enabled,
                hasSubmenu: hasSubmenu,
                markChar: markChar,
                isSeparator: isSep
            )
        ))
    }
    return out
}

func firstAXSubmenu(_ barItem: AXUIElement) -> AXUIElement? {
    return axChildren(barItem).first(where: { axString($0, kAXRoleAttribute) == "AXMenu" })
}

func findWindowMenuBarItem(
    _ appElem: AXUIElement,
    targetTitle: String,
    appName: String
) -> (menuBarItem: AXUIElement, menu: AXUIElement?)? {
    var mbRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(appElem, kAXMenuBarAttribute as CFString, &mbRef) == .success,
          let mb = mbRef else {
        return nil
    }
    let menuBar = mb as! AXUIElement
    let barItems = axChildren(menuBar)

    // 1. Direct lookup by "Window" (and localized equivalents); submenu may populate lazily on open
    for barItem in barItems {
        let title = normalizeMenuTitle(axString(barItem, kAXTitleAttribute) ?? "").lowercased()
        if windowMenuBarTitles.contains(title) {
            return (barItem, firstAXSubmenu(barItem))
        }
    }

    // 2. Fallback: inspect top-level menus (skipping Apple menu and app menu) for one containing
    //    either a match for targetTitle or standard AppKit window-menu markers.
    for (idx, barItem) in barItems.enumerated() {
        if idx < 2 { continue }
        guard let menu = firstAXSubmenu(barItem) else { continue }
        let items = readWindowMenuItems(menu)
        let descs = items.map { $0.desc }
        if !rankWindowMenuCandidates(items: descs, targetTitle: targetTitle, appName: appName).isEmpty {
            return (barItem, menu)
        }
        let looksLikeWindowMenu = descs.contains { d in
            let t = normalizeMenuTitle(d.title).lowercased()
            return t == "bring all to front" || t == "minimize" || d.markChar == "✓" || d.markChar == "✔"
        }
        if looksLikeWindowMenu {
            return (barItem, menu)
        }
    }

    return nil
}

@discardableResult
func switchToWindowViaWindowMenu(
    pid: Int32,
    windowId: String?,
    targetWid: UInt32,
    targetTitle: String,
    appName: String,
    forceOpenMenu: Bool = false
) -> Bool {
    guard AXIsProcessTrusted() else { return false }
    let normTarget = normalizeMenuTitle(targetTitle)
    guard !normTarget.isEmpty else { return false }

    let appElem = AXUIElementCreateApplication(pid)
    guard let (menuBarItem, initialMenu) = findWindowMenuBarItem(appElem, targetTitle: targetTitle, appName: appName) else {
        return false
    }

    func closeMenu(_ menu: AXUIElement?) {
        if let m = menu {
            AXUIElementSetMessagingTimeout(m, 0.35)
            AXUIElementPerformAction(m, kAXCancelAction as CFString)
        }
        AXUIElementSetMessagingTimeout(menuBarItem, 0.35)
        AXUIElementPerformAction(menuBarItem, kAXCancelAction as CFString)
    }

    func attemptPress(openMenuFirst: Bool) -> Bool {
        if openMenuFirst {
            // Bound IPC timeout because opening an AppKit menu tracking loop can otherwise block AXPress for ~6s
            AXUIElementSetMessagingTimeout(menuBarItem, 0.35)
            AXUIElementPerformAction(menuBarItem, kAXPressAction as CFString)
            usleep(90_000)
        }

        guard let windowMenu = firstAXSubmenu(menuBarItem) ?? initialMenu else {
            if openMenuFirst { closeMenu(nil) }
            return false
        }

        let liveItems = readWindowMenuItems(windowMenu)
        let ranked = rankWindowMenuCandidates(
            items: liveItems.map { $0.desc },
            targetTitle: targetTitle,
            appName: appName
        )
        if ranked.isEmpty {
            if openMenuFirst { closeMenu(windowMenu) }
            return false
        }

        for (attemptIdx, candidate) in ranked.prefix(3).enumerated() {
            if attemptIdx > 0 && openMenuFirst {
                AXUIElementSetMessagingTimeout(menuBarItem, 0.35)
                AXUIElementPerformAction(menuBarItem, kAXPressAction as CFString)
                usleep(90_000)
            }

            let activeMenu = firstAXSubmenu(menuBarItem) ?? windowMenu
            let itemsNow = attemptIdx == 0 ? liveItems : readWindowMenuItems(activeMenu)
            guard let targetItem = itemsNow.first(where: { $0.desc.index == candidate.index })?.element else {
                continue
            }

            AXUIElementSetMessagingTimeout(targetItem, 1.0)
            let err = AXUIElementPerformAction(targetItem, kAXPressAction as CFString)
            if err != .success {
                if openMenuFirst { closeMenu(activeMenu) }
                continue
            }

            // Wait for macOS Space-switch animation and AX window visibility (fast 30ms polls)
            for _ in 0..<32 {
                usleep(30_000)
                let onScreen = currentOnScreenWindowIds().contains(targetWid)
                let axReachable = (findAXWindow(pid: pid, windowId: windowId) != nil)
                if onScreen || axReachable {
                    raiseTargetAXWindow(pid: pid, windowId: windowId)
                    let st = checkFocusState(pid: pid, windowId: windowId)
                    if st.verified || st.onCurrentSpace {
                        return true
                    }
                }
            }
        }

        if openMenuFirst { closeMenu(windowMenu) }
        return false
    }

    if !forceOpenMenu {
        if attemptPress(openMenuFirst: false) {
            return true
        }
    }
    return attemptPress(openMenuFirst: true)
}

@discardableResult
func raiseTargetAXWindow(pid: Int32, windowId: String?) -> Bool {
    guard AXIsProcessTrusted() else { return false }
    let appElem = AXUIElementCreateApplication(pid)
    if let axWin = findAXWindow(pid: pid, windowId: windowId) {
        AXUIElementSetAttributeValue(appElem, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        if axBool(axWin, kAXMinimizedAttribute) {
            AXUIElementSetAttributeValue(axWin, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
            usleep(120_000)
        }
        AXUIElementSetAttributeValue(axWin, kAXMainAttribute as CFString, kCFBooleanTrue)
        AXUIElementSetAttributeValue(axWin, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        AXUIElementPerformAction(axWin, kAXRaiseAction as CFString)
        return true
    }
    if normalizeWindowId(windowId) == nil {
        AXUIElementSetAttributeValue(appElem, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    }
    return false
}

@discardableResult
func focusPid(_ pid: Int32, windowId: String? = nil, bundleId: String? = nil, printResult: Bool = true) -> FocusStatusOut {
    let cleanWinId = normalizeWindowId(windowId)
    let targetWid = parseCGWindowId(cleanWinId)

    // 0. Fast-path if already verified frontmost on current Space, or fail fast on invalid target
    var state = checkFocusState(pid: pid, windowId: cleanWinId)
    let startedOnCurrentSpace = state.onCurrentSpace
    if state.verified {
        if printResult { jsonOut(state) }
        return state
    }
    if state.reason == "window_pid_mismatch" || (cleanWinId != nil && !state.windowExists) {
        if printResult { jsonOut(state) }
        return state
    }

    // 1. Unminimize and raise target window first if already reachable in AX (same Space / minimized)
    _ = raiseTargetAXWindow(pid: pid, windowId: cleanWinId)

    // 2. Activate application via NSRunningApplication (activating across Spaces).
    if let app = NSRunningApplication(processIdentifier: pid) {
        if app.isHidden {
            app.unhide()
        }
        app.activate(options: cleanWinId != nil ? [] : [.activateAllWindows])
    }
    if AXIsProcessTrusted() {
        let appElem = AXUIElementCreateApplication(pid)
        AXUIElementSetAttributeValue(appElem, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    }

    // With another window of this app on the current Space, activation alone
    // can leave us on that sibling. Try the Window menu as soon as it's active.
    let hasSiblingHere = !startedOnCurrentSpace && targetWid != nil && countOnScreenWindows(forPid: pid) > 0
    for tick in 0..<10 {
        usleep(14_000)
        if tick == 0 || tick == 3 {
            _ = raiseTargetAXWindow(pid: pid, windowId: cleanWinId)
        }
        state = checkFocusState(pid: pid, windowId: cleanWinId)
        if state.verified || (hasSiblingHere && state.frontmostPid == pid && !state.onCurrentSpace) {
            break
        }
    }

    // 3. If app still is not frontmost (common when activating a background app on another/full-screen
    //    Space), trigger activation via LaunchServices / `open -b`.
    if !state.verified && state.frontmostPid != pid {
        let resolvedBundleId = (bundleId?.isEmpty == false ? bundleId : nil) ?? NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
        if let bid = resolvedBundleId {
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            proc.arguments = ["-b", bid]
            try? proc.run()
            proc.waitUntilExit()
        }
        for tick in 0..<12 {
            usleep(16_000)
            if tick == 0 || tick == 4 {
                _ = raiseTargetAXWindow(pid: pid, windowId: cleanWinId)
            }
            state = checkFocusState(pid: pid, windowId: cleanWinId)
            if state.verified {
                break
            }
        }
    }

    // 4. Cross-Space fallback via AXMenuBar -> Window -> <target window title>:
    //    macOS Accessibility (kAXWindowsAttribute) only lists windows on the active Space.
    //    When the target window is on another Desktop/Space (especially when the app also has a
    //    sibling window on the current Space, so activating the app stays on the current Space),
    //    pressing its entry in the app's Window menu makes macOS jump to that Space, after which
    //    AX can reach, raise, and verify the window.
    if !state.verified,
       let wid = targetWid,
       state.windowExists,
       !state.onCurrentSpace,
       AXIsProcessTrusted() {
        // If the app has no windows on the current Space, macOS may already be sliding to its Space
        // from steps 2/3 — wait briefly before using the Window menu.
        if countOnScreenWindows(forPid: pid) == 0 {
            for _ in 0..<4 {
                usleep(90_000)
                state = checkFocusState(pid: pid, windowId: cleanWinId)
                if state.onCurrentSpace || state.verified {
                    break
                }
            }
            if state.onCurrentSpace && !state.verified {
                _ = raiseTargetAXWindow(pid: pid, windowId: cleanWinId)
                state = checkFocusState(pid: pid, windowId: cleanWinId)
            }
        }

        if !state.verified && !state.onCurrentSpace {
            let cgTitle = (cgWindowInfo(for: wid)?[kCGWindowName as String] as? String) ?? state.windowTitle
            let appName = NSRunningApplication(processIdentifier: pid)?.localizedName ?? ""
            _ = switchToWindowViaWindowMenu(
                pid: pid,
                windowId: cleanWinId,
                targetWid: wid,
                targetTitle: cgTitle,
                appName: appName
            )
            state = checkFocusState(pid: pid, windowId: cleanWinId)
        }
    }

    // 5. Poll up to ~2.5s for macOS Space-switch animation to complete and target window to genuinely
    //    appear onScreen in CGWindowList (checkFocusState strictly requires CGWindowList on-screen).
    if !state.verified {
        var retriedWindowMenu = false
        for tick in 0..<25 {
            state = checkFocusState(pid: pid, windowId: cleanWinId)
            if state.verified {
                break
            }
            if findAXWindow(pid: pid, windowId: cleanWinId) != nil {
                _ = raiseTargetAXWindow(pid: pid, windowId: cleanWinId)
            } else if !retriedWindowMenu,
                      tick == 6,
                      let wid = targetWid,
                      state.windowExists,
                      !state.onCurrentSpace,
                      state.frontmostPid == pid,
                      AXIsProcessTrusted() {
                retriedWindowMenu = true
                let cgTitle = (cgWindowInfo(for: wid)?[kCGWindowName as String] as? String) ?? state.windowTitle
                let appName = NSRunningApplication(processIdentifier: pid)?.localizedName ?? ""
                _ = switchToWindowViaWindowMenu(
                    pid: pid,
                    windowId: cleanWinId,
                    targetWid: wid,
                    targetTitle: cgTitle,
                    appName: appName,
                    forceOpenMenu: true
                )
            }
            usleep(100_000)
        }
    }

    // 6. Wait for macOS Space-slide animation to settle ONLY when we actually switched Spaces!
    if state.verified && !startedOnCurrentSpace {
        var prevX = state.x
        var prevY = state.y
        var stableTicks = 0
        for _ in 0..<24 {
            usleep(28_000)
            let next = checkFocusState(pid: pid, windowId: cleanWinId)
            let rect = CGRect(x: next.x, y: next.y, width: next.width, height: next.height)
            let onDisplay = isRectCenterOnAnyDisplay(rect)
            let moved = abs(next.x - prevX) > 2.0 || abs(next.y - prevY) > 2.0
            prevX = next.x
            prevY = next.y
            state = next
            if next.verified && onDisplay && !moved {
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

func checkAccessibilityAllowed(_ action: String) -> Bool {
    if !AXIsProcessTrusted() {
        helperEmitStderr("Accessibility permission is required for '\(action)'. Grant Accessibility access to Steward in System Settings → Privacy & Security → Accessibility.")
        helperCapture.lastExitCode = 2
        return false
    }
    return true
}

// Legacy daemons reject these versioned verbs instead of routing them to the mouse.
let pointerCommands: Set<String> = ["move", "drag", "scroll", "click", "right-click", "click-element",
                                    "focus-chat-input", "click-button", "menu-click"]

func dispatchHelperCommand(_ args: [String]) -> Int32 {
    helperCapture.cursor = nil
    defer { helperCapture.cursor = nil }
    let code = runHelperCommand(args)
    // A preflight refusal has no action start. Replace the previous tip with a
    // non-spatial failure, without forwarding any labels or application data.
    if code != 0, helperCapture.cursor == nil, args.count >= 2 {
        let cmd = args[1].hasPrefix("safe-") ? String(args[1].dropFirst(5)) : args[1]
        let kinds = ["move": "move", "scroll": "scroll", "drag": "drag", "click": "click", "right-click": "click",
                     "click-element": "click", "click-button": "click", "menu-click": "menu", "focus-chat-input": "focus",
                     "focus": "focus", "hotkey": "shortcut", "type": "type", "type-unicode": "type", "paste-media": "type"]
        if let kind = kinds[cmd] {
            CursorAction(kind, "preflight").finish("failed", reason: code == 2 ? "not_trusted" : "action_refused")
        }
    }
    return code
}

private func runHelperCommand(_ args: [String]) -> Int32 {
    if args.count < 2 {
        helperEmitStderr("Usage: steward-helper <serve|ping|list-windows|screen-bounds|read-ax <pid>|inspect-ui <pid>|click-element <pid> <win-id> <spec>|perceive [pid] [win-id] [out.jpg]|capture-frame <out.jpg> [win-id] [max-dim]|menu-search <pid> <query>|menu-click <pid> <query>|focus-chat-input <pid>|ocr <path>|idle-time|click <x> <y> [double] --pid <pid> --window <win-id>|type <text> [--enter] --pid <pid> --window <win-id>|hotkey <combo> --pid <pid> --window <win-id>|focus <pid>>")
        return 1
    }

    let cmd = args[1].hasPrefix("safe-") && pointerCommands.contains(String(args[1].dropFirst(5))) ?
        String(args[1].dropFirst(5)) : args[1]
    switch cmd {
    case "ping":
        helperEmitStdout("{\"ok\":true,\"pid\":\(getpid()),\"speed\":\"\(currentActionSpeedProfile().mode)\"}")
        return 0
    case "serve":
        var sockPath = defaultHelperSocketPath()
        var idx = 2
        while idx < args.count {
            if args[idx] == "--socket", idx + 1 < args.count {
                sockPath = args[idx + 1]
                idx += 2
            } else {
                idx += 1
            }
        }
        return runHelperDaemonServer(socketPath: sockPath)
    case "capture-frame":
        guard args.count >= 3 else { return 1 }
        let outPath = args[2]
        let winIdArg = args.count >= 4 && !args[3].isEmpty ? args[3] : nil
        let maxDim = args.count >= 5 ? (Int(args[4]) ?? 1280) : 1280
        return runCaptureFrame(outputPath: outPath, windowId: winIdArg, maxDim: maxDim)
    case "perceive":
        let pidArg: Int32? = args.count >= 3 && !args[2].isEmpty ? Int32(args[2]) : nil
        let winIdArg: String? = args.count >= 4 && !args[3].isEmpty ? args[3] : nil
        let home = ProcessInfo.processInfo.environment["STEWARD_HOME"] ?? (NSHomeDirectory() + "/.steward")
        let defaultOut = home + "/screenshots/perceive_latest.jpg"
        let outPath = args.count >= 5 && !args[4].isEmpty ? args[4] : defaultOut
        return runPerceive(pidArg: pidArg, windowIdArg: winIdArg, outputPath: outPath)
    case "menu-search":
        guard args.count >= 3, let pid = Int32(args[2]) else { return 1 }
        let query = args.count >= 4 ? args[3] : ""
        return runMenuCommand(pid: pid, query: query, performClick: false)
    case "menu-click":
        guard args.count >= 4, let pid = Int32(args[2]) else { return 1 }
        touchSyntheticActivityMarker()
        let code = runMenuCommand(pid: pid, query: args[3], performClick: true)
        touchSyntheticActivityMarker()
        return code
    case "list-windows":
        let filter = args.count >= 4 ? args[3] : nil
        listWindows(appFilter: args.count >= 4 && args[2] == "--app" ? filter : nil,
                    windowFilter: args.count >= 4 && args[2] == "--window" ? parseCGWindowId(filter) : nil)
        return 0
    case "screen-bounds":
        screenBounds()
        return 0
    case "read-ax":
        guard args.count >= 3, let pid = Int32(args[2]) else { return 1 }
        let winIdArg = args.count >= 4 && !args[3].isEmpty ? args[3] : nil
        return readAX(pid: pid, windowId: winIdArg)
    case "inspect-ui":
        guard args.count >= 3, let pid = Int32(args[2]) else { return 1 }
        let winIdArg = args.count >= 4 && !args[3].isEmpty && args[3] != "--all" ? args[3] : nil
        let includeText = args.contains("--all")
        return inspectUI(pid: pid, windowId: winIdArg, includeText: includeText)
    case "click-element":
        guard args.count >= 5, let pid = Int32(args[2]) else {
            jsonOut(makeClickFailureOut(
                reason: "invalid_arguments",
                error: "Usage: click-element <pid> <window-id> <spec-json>",
                candidates: []
            ))
            return 1
        }
        let winIdArg = args[3].isEmpty ? nil : args[3]
        touchSyntheticActivityMarker()
        let code = clickElement(pid: pid, windowId: winIdArg, specJson: args[4])
        touchSyntheticActivityMarker()
        return code
    case "match-click-element":
        guard args.count >= 4 else {
            jsonOut(makeClickFailureOut(
                reason: "invalid_arguments",
                error: "Usage: match-click-element <spec-json> <fixture-json>",
                candidates: []
            ))
            return 1
        }
        return matchClickElementFixture(specJson: args[2], fixtureJson: args[3])
    case "verify-focus":
        guard args.count >= 3, let pid = Int32(args[2]) else { return 1 }
        let winIdArg = args.count >= 4 && !args[3].isEmpty ? args[3] : nil
        jsonOut(checkFocusState(pid: pid, windowId: winIdArg))
        return 0
    case "focus-chat-input":
        guard args.count >= 3, let pid = Int32(args[2]) else { return 1 }
        let winIdArg = args.count >= 4 && !args[3].isEmpty ? args[3] : nil
        touchSyntheticActivityMarker()
        let code = focusChatInput(pid: pid, windowId: winIdArg)
        touchSyntheticActivityMarker()
        return code
    case "click-button":
        guard args.count >= 4, let pid = Int32(args[2]) else { return 1 }
        let winIdArg = args.count >= 5 && !args[4].isEmpty ? args[4] : nil
        touchSyntheticActivityMarker()
        let code = clickButton(pid: pid, labelsCsv: args[3], windowId: winIdArg)
        touchSyntheticActivityMarker()
        return code
    case "ocr":
        guard args.count >= 3 else { return 1 }
        return runOCR(imagePath: args[2])
    case "idle-time":
        idleTime()
        return 0
    case "move", "drag", "scroll", "click", "right-click":
        let parsed = parseInputArgs(args, startIndex: 2)
        guard let target = requireTargetWindow(parsed, action: cmd) else { return 4 }
        if cmd != "click" && cmd != "right-click" {
            // A wheel delta is specified in pixels. AX page scrolling is not equivalent.
            return skipPointerAction(cmd, windowId: target.windowId)
        }
        guard parsed.positional.count >= 2, let x = Double(parsed.positional[0]), let y = Double(parsed.positional[1]),
              x.isFinite, y.isFinite else { return 1 }
        if parsed.positional.count > 2 { return skipPointerAction("click", windowId: target.windowId) }
        guard checkAccessibilityAllowed(cmd) else { return 2 }
        return activateAt(CGPoint(x: x, y: y), target: target, right: cmd == "right-click", expected: parsed.expected)
    case "type":
        let parsed = parseInputArgs(args, startIndex: 2)
        guard parsed.positional.count >= 1 else { return 1 }
        guard let target = requireTargetWindow(parsed, action: "type") else { return 4 }
        guard checkAccessibilityAllowed("type") else { return 2 }
        return withCursorStatus("type", method: "keyboard", windowId: target.windowId) {
            touchSyntheticActivityMarker()
            let ok = typeText(parsed.positional[0], pressEnter: parsed.hasEnter, target: target)
            touchSyntheticActivityMarker()
            return ok ? 0 : 4
        }
    case "type-unicode":
        let parsed = parseInputArgs(args, startIndex: 2)
        guard parsed.positional.count >= 1 else { return 1 }
        guard let target = requireTargetWindow(parsed, action: "type-unicode") else { return 4 }
        guard checkAccessibilityAllowed("type-unicode") else { return 2 }
        return withCursorStatus("type", method: "keyboard", windowId: target.windowId) {
            touchSyntheticActivityMarker()
            let ok = typeUnicode(parsed.positional[0], pressEnter: parsed.hasEnter, target: target)
            touchSyntheticActivityMarker()
            return ok ? 0 : 4
        }
    case "paste-media":
        let parsed = parseInputArgs(args, startIndex: 2)
        guard parsed.positional.count >= 1 else { return 1 }
        guard let target = requireTargetWindow(parsed, action: "paste-media") else { return 4 }
        guard checkAccessibilityAllowed("paste-media") else { return 2 }
        return withCursorStatus("type", method: "keyboard", windowId: target.windowId) {
            touchSyntheticActivityMarker()
            let code = pasteMedia(filePath: parsed.positional[0], pressPaste: true, target: target)
            touchSyntheticActivityMarker()
            return code
        }
    case "copy-media":
        guard args.count >= 3 else { return 1 }
        return pasteMedia(filePath: args[2], pressPaste: false)
    case "hotkey":
        let parsed = parseInputArgs(args, startIndex: 2)
        guard parsed.positional.count >= 1 else { return 1 }
        guard let target = requireTargetWindow(parsed, action: "hotkey") else { return 4 }
        guard checkAccessibilityAllowed("hotkey") else { return 2 }
        return withCursorStatus("shortcut", method: "keyboard", windowId: target.windowId) {
            touchSyntheticActivityMarker()
            sendHotkey(parsed.positional[0], target: target)
            touchSyntheticActivityMarker()
            return helperCapture.lastExitCode
        }
    case "power-state":
        jsonOut(readPowerState())
        return 0
    case "match-window-menu":
        guard args.count >= 4 else { return 1 }
        let targetTitle = args[2]
        let appName = args.count >= 5 ? args[3] : ""
        let jsonStr = args.count >= 5 ? args[4] : args[3]
        guard let data = jsonStr.data(using: .utf8),
              let items = try? JSONDecoder().decode([WindowMenuItemDescriptor].self, from: data) else {
            helperEmitStderr("Invalid JSON for match-window-menu")
            return 1
        }
        jsonOut(rankWindowMenuCandidates(items: items, targetTitle: targetTitle, appName: appName))
        return 0
    case "quit-app":
        let nameArg: String? = args.count >= 3 && !args[2].isEmpty ? args[2] : nil
        let pidArg: Int32? = args.count >= 4 && !args[3].isEmpty ? Int32(args[3]) : (nameArg != nil ? Int32(nameArg!) : nil)
        touchSyntheticActivityMarker()
        let code = runQuitApp(targetName: pidArg != nil && args.count < 4 ? nil : nameArg, pidArg: pidArg,
                              asyncWait: args.count >= 5 && args[4] == "--async-wait")
        touchSyntheticActivityMarker()
        return code
    case "focus":
        guard args.count >= 3, let pid = Int32(args[2]) else { return 1 }
        let winIdArg = args.count >= 4 && !args[3].isEmpty ? args[3] : nil
        let bundleIdArg = args.count >= 5 && !args[4].isEmpty ? args[4] : nil
        return withCursorStatus("focus", method: "window_focus", windowId: winIdArg) {
            touchSyntheticActivityMarker()
            let focusRes = focusPid(pid, windowId: winIdArg, bundleId: bundleIdArg, printResult: true)
            touchSyntheticActivityMarker()
            return focusRes.verified ? 0 : 3
        }
    default:
        helperEmitStderr("Unknown command: \(args[1])")
        return 1
    }
}

@main
struct StewardHelperMain {
    static func main() {
        let rawArgs = CommandLine.arguments
        if let forwardedCode = tryForwardViaUnixSocket(rawArgs) {
            Darwin.exit(forwardedCode)
        }
        let code = dispatchHelperCommand(rawArgs)
        Darwin.exit(code)
    }
}
