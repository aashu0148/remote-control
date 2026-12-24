import AppKit
import Foundation

struct DesktopOverlayAnnotationDTO: Codable {
    let id: String
    let kind: String // "box" | "circle" | "pointer" | "callout" | "cursor_pulse"
    let x: Double
    let y: Double
    let width: Double?
    let height: Double?
    let label: String?
    let color: String?
}

struct DesktopOverlayResponseDTO: Codable {
    let overlays: [DesktopOverlayAnnotationDTO]
}

final class ScreenAnnotationView: NSView {
    var annotations: [DesktopOverlayAnnotationDTO] = [] {
        didSet {
            needsDisplay = true
        }
    }

    override var isFlipped: Bool {
        // Match macOS CGWindow / Accessibility top-left screen coordinate space directly
        return true
    }

    private func nsColor(for name: String?) -> NSColor {
        switch (name ?? "amber").lowercased() {
        case "cyan":
            return NSColor(calibratedRed: 0.14, green: 0.84, blue: 0.96, alpha: 0.96)
        case "emerald":
            return NSColor(calibratedRed: 0.12, green: 0.86, blue: 0.56, alpha: 0.96)
        case "rose":
            return NSColor(calibratedRed: 0.96, green: 0.28, blue: 0.42, alpha: 0.96)
        default:
            return NSColor(calibratedRed: 0.98, green: 0.72, blue: 0.08, alpha: 0.96)
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        guard !annotations.isEmpty else { return }

        let screenOrigin = NSScreen.main?.frame.origin ?? .zero
        for item in annotations {
            let stroke = nsColor(for: item.color)
            let localX = CGFloat(item.x) - screenOrigin.x
            let localY = CGFloat(item.y) - screenOrigin.y
            let w = CGFloat(item.width ?? 72)
            let h = CGFloat(item.height ?? 44)

            switch item.kind {
            case "box":
                let rect = NSRect(x: localX, y: localY, width: max(18, w), height: max(18, h))
                let path = NSBezierPath(roundedRect: rect, xRadius: 8, yRadius: 8)
                stroke.withAlphaComponent(0.14).setFill()
                path.fill()
                stroke.setStroke()
                path.lineWidth = 3
                path.stroke()
                drawLabelIfPresent(item.label, anchor: NSPoint(x: rect.minX, y: max(8, rect.minY - 32)), accent: stroke)

            case "circle":
                let radius = max(20, max(w, h) * 0.55)
                let rect = NSRect(x: localX - radius, y: localY - radius, width: radius * 2, height: radius * 2)
                let path = NSBezierPath(ovalIn: rect)
                stroke.withAlphaComponent(0.12).setFill()
                path.fill()
                stroke.setStroke()
                path.lineWidth = 3
                path.stroke()
                drawLabelIfPresent(item.label, anchor: NSPoint(x: rect.midX - 60, y: max(8, rect.minY - 32)), accent: stroke)

            case "cursor_pulse":
                let outer = NSRect(x: localX - 20, y: localY - 20, width: 40, height: 40)
                let inner = NSRect(x: localX - 6, y: localY - 6, width: 12, height: 12)
                let outerPath = NSBezierPath(ovalIn: outer)
                stroke.withAlphaComponent(0.75).setStroke()
                outerPath.lineWidth = 2.5
                outerPath.stroke()
                let innerPath = NSBezierPath(ovalIn: inner)
                stroke.setFill()
                innerPath.fill()

            default:
                // "pointer" and "callout"
                let tip = NSPoint(x: localX, y: localY)
                let ring = NSRect(x: tip.x - 12, y: tip.y - 12, width: 24, height: 24)
                let ringPath = NSBezierPath(ovalIn: ring)
                stroke.withAlphaComponent(0.22).setFill()
                ringPath.fill()
                stroke.setStroke()
                ringPath.lineWidth = 2.5
                ringPath.stroke()

                let dot = NSBezierPath(ovalIn: NSRect(x: tip.x - 4, y: tip.y - 4, width: 8, height: 8))
                stroke.setFill()
                dot.fill()
                let guide = ["Steward · Guide", item.label].compactMap { $0 }.joined(separator: " · ")
                drawLabelIfPresent(item.kind == "pointer" ? guide : item.label,
                                   anchor: NSPoint(x: tip.x + 16, y: max(10, tip.y - 16)), accent: stroke)
            }
        }
    }

    private func drawLabelIfPresent(_ rawLabel: String?, anchor: NSPoint, accent: NSColor) {
        guard let label = rawLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty else { return }
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 13, weight: .semibold),
            .foregroundColor: NSColor.white
        ]
        let nsStr = label as NSString
        let textSize = nsStr.size(withAttributes: attrs)
        let padX: CGFloat = 11
        let padY: CGFloat = 6
        let boxW = min(380, textSize.width + padX * 2)
        let boxH = textSize.height + padY * 2
        let clampedX = max(8, min(bounds.width - boxW - 8, anchor.x))
        let clampedY = max(8, min(bounds.height - boxH - 8, anchor.y))
        let pillRect = NSRect(x: clampedX, y: clampedY, width: boxW, height: boxH)

        let bgPath = NSBezierPath(roundedRect: pillRect, xRadius: 10, yRadius: 10)
        NSColor(calibratedWhite: 0.08, alpha: 0.90).setFill()
        bgPath.fill()
        accent.setStroke()
        bgPath.lineWidth = 1.8
        bgPath.stroke()

        nsStr.draw(
            in: NSRect(x: clampedX + padX, y: clampedY + padY, width: boxW - padX * 2, height: textSize.height + 2),
            withAttributes: attrs
        )
    }
}

@MainActor
final class DesktopOverlayController {
    private let window: NSWindow
    private let view: ScreenAnnotationView
    private var timer: Timer?
    private let baseUrlProvider: () -> String
    private let tokenProvider: () -> String
    let cursor = StewardCursorController()
    private var cursorStream: Task<Void, Never>?

    init(baseUrlProvider: @escaping () -> String, tokenProvider: @escaping () -> String) {
        self.baseUrlProvider = baseUrlProvider
        self.tokenProvider = tokenProvider

        let fullFrame = NSScreen.main?.frame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let win = NSWindow(
            contentRect: fullFrame,
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        win.level = .screenSaver
        win.isOpaque = false
        win.backgroundColor = .clear
        win.hasShadow = false
        win.ignoresMouseEvents = true
        win.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]

        let v = ScreenAnnotationView(frame: NSRect(origin: .zero, size: fullFrame.size))
        win.contentView = v
        win.orderOut(nil)

        self.window = win
        self.view = v
        cursor.annotationWindow = win
    }

    func startPolling(interval: TimeInterval = 0.45) {
        if cursorStream == nil {
            cursorStream = Task { [cursor, baseUrlProvider, tokenProvider] in
                await cursor.listen(baseUrl: baseUrlProvider, token: tokenProvider)
            }
        }
        pollNow()
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.pollNow()
            }
        }
    }

    func stop() {
        cursorStream?.cancel()
        cursorStream = nil
        cursor.clear()
        timer?.invalidate()
        timer = nil
        window.orderOut(nil)
    }

    func pollNow() {
        let baseUrl = baseUrlProvider()
        let token = tokenProvider()
        guard let url = URL(string: "\(baseUrl)/internal/overlay") else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 0.8
        if !token.isEmpty {
            req.setValue(token, forHTTPHeaderField: "x-steward-internal-token")
        }
        URLSession.shared.dataTask(with: req) { [weak self] data, _, _ in
            guard let data = data,
                  let decoded = try? JSONDecoder().decode(DesktopOverlayResponseDTO.self, from: data) else { return }
            Task { @MainActor in
                guard let self = self else { return }
                if let mainFrame = NSScreen.main?.frame, self.window.frame != mainFrame {
                    self.window.setFrame(mainFrame, display: false)
                    self.view.frame = NSRect(origin: .zero, size: mainFrame.size)
                }
                self.view.annotations = decoded.overlays
                if decoded.overlays.isEmpty {
                    self.window.orderOut(nil)
                } else {
                    self.window.orderFrontRegardless()
                }
            }
        }.resume()
    }
}

// A single, short-lived action surface, independent of the user-authored annotations.
struct StewardCursorEvent: Decodable {
    let sessionId: String
    let seq: Int
    let expiresAt: Double
    let actionId, kind: String?
    let phase: String
    let reason, windowId, direction: String?
    let x, y: Double?

    var status: String {
        switch phase {
        case "skipped":
            let why = reason == "requires_system_pointer" ? "needs your mouse" :
                (reason ?? "unsupported").replacingOccurrences(of: "_", with: " ")
            return "Steward · Skipped · \(why)"
        case "unverified": return "Steward · Unverified"
        case "failed": return "Steward · Failed"
        default:
            let verb = ["click": "Press", "focus": "Focus", "scroll": "Scroll", "type": "Typing",
                        "shortcut": "Shortcut", "menu": "Menu", "guide": "Guide"][kind ?? ""] ?? "Action"
            return "Steward · \(verb)"
        }
    }
}

private final class CursorPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

private final class CursorView: NSView {
    override var isFlipped: Bool { true }
    private let cyan = NSColor(srgbRed: 0.15, green: 0.89, blue: 1, alpha: 1)
    private let ink = NSColor(srgbRed: 0.025, green: 0.08, blue: 0.15, alpha: 1)
    private var label: NSAttributedString = NSAttributedString()
    private var tip: NSPoint?
    private var scrollDirection: String?
    private var pulse: Timer?
    private var radius: CGFloat = 0

    func reset() {
        pulse?.invalidate()
        pulse = nil
        radius = 0
        tip = nil
        scrollDirection = nil
    }

    func show(_ event: StewardCursorEvent, at tip: NSPoint?) {
        reset()
        self.tip = tip
        let title = tip == nil || event.kind == "guide" ? event.status : "Steward"
        if event.kind == "scroll" { scrollDirection = event.direction }
        label = NSAttributedString(string: title, attributes: [
            .font: NSFont.systemFont(ofSize: 13, weight: .semibold), .foregroundColor: NSColor.white
        ])
        needsDisplay = true
        guard tip != nil, event.phase == "accepted", event.kind != "guide" else { return }
        radius = 10
        guard !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return }
        let start = ProcessInfo.processInfo.systemUptime
        pulse = Timer.scheduledTimer(withTimeInterval: 1.0 / 30, repeats: true) { [weak self] timer in
            MainActor.assumeIsolated {
                let t = (ProcessInfo.processInfo.systemUptime - start) / 0.32
                self?.radius = t >= 1 ? 0 : 6 + 17 * t
                self?.needsDisplay = true
                if t >= 1 || self == nil { timer.invalidate() }
            }
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.clear.setFill()
        dirtyRect.fill(using: .copy)
        let size = label.size()
        let width = min(bounds.width - 4, ceil(size.width) + (scrollDirection == nil ? 22 : 41))
        var tag = NSRect(x: (bounds.width - width) / 2, y: 2, width: width, height: 27)
        if let p = tip {
            let dx: CGFloat = p.x > bounds.midX ? -1 : 1
            let dy: CGFloat = p.y > bounds.midY ? -1 : 1
            func offset(_ x: CGFloat, _ y: CGFloat) -> NSPoint {
                NSPoint(x: p.x + x * dx, y: p.y + y * dy)
            }
            if radius > 0 {
                let ring = NSBezierPath(ovalIn: NSRect(x: p.x - radius, y: p.y - radius,
                                                       width: 2 * radius, height: 2 * radius))
                ink.setStroke()
                ring.lineWidth = 4
                ring.stroke()
                cyan.setStroke()
                ring.lineWidth = 2
                ring.stroke()
            }
            let kite = NSBezierPath()
            kite.move(to: p)
            kite.line(to: offset(23, 8))
            kite.line(to: offset(20, 20))
            kite.line(to: offset(8, 23))
            kite.close()
            kite.lineJoinStyle = .round
            NSColor.white.setStroke()
            kite.lineWidth = 5
            kite.stroke()
            ink.setStroke()
            kite.lineWidth = 3
            kite.stroke()
            cyan.setFill()
            kite.fill()
            tag.origin = offset(dx > 0 ? 21 : width + 21, dy > 0 ? 18 : tag.height + 18)
        }
        let pill = NSBezierPath(roundedRect: tag, xRadius: 10, yRadius: 10)
        ink.setFill()
        pill.fill()
        cyan.setStroke()
        pill.lineWidth = 1.5
        pill.stroke()
        if let direction = scrollDirection {
            let arrow = NSBezierPath()
            let sign: CGFloat = direction == "up" ? -1 : 1
            for y in [tag.midY - 3, tag.midY + 3] {
                arrow.move(to: NSPoint(x: tag.maxX - 21, y: y - 2 * sign))
                arrow.line(to: NSPoint(x: tag.maxX - 16, y: y + 2 * sign))
                arrow.line(to: NSPoint(x: tag.maxX - 11, y: y - 2 * sign))
            }
            arrow.lineCapStyle = .round
            arrow.lineJoinStyle = .round
            arrow.lineWidth = 2
            arrow.stroke()
        }
        label.draw(in: NSRect(x: tag.minX + 11, y: tag.midY - size.height / 2,
                              width: width - 22, height: ceil(size.height)))
    }
}

@MainActor
final class StewardCursorController {
    private let panel: CursorPanel
    private let view = CursorView()
    private var sessionId: String?
    private var lastSequence = -1
    private var expiry: Timer?
    private var visibility: Timer?
    private var invalidatedAction: String?
    private var showingAction: String?
    weak var annotationWindow: NSWindow?
    private(set) var status: String?
    var onStatusChange: (() -> Void)?

    init() {
        panel = CursorPanel(contentRect: .zero, styleMask: [.nonactivatingPanel, .borderless],
                            backing: .buffered, defer: false)
        panel.title = "Steward Cursor"
        panel.level = .screenSaver
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.hidesOnDeactivate = false
        panel.sharingType = .none
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        panel.contentView = view
        NotificationCenter.default.addObserver(self, selector: #selector(screenChanged(_:)),
            name: NSApplication.didChangeScreenParametersNotification, object: nil)
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(screenChanged(_:)),
            name: NSWorkspace.activeSpaceDidChangeNotification, object: nil)
    }

    func listen(baseUrl: () -> String, token: () -> String) async {
        while !Task.isCancelled {
            let auth = token()
            if !auth.isEmpty, let url = URL(string: "\(baseUrl())/internal/cursor"),
               ["localhost", "127.0.0.1", "[::1]"].contains(url.host) {
                var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 5)
                request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                request.setValue(auth, forHTTPHeaderField: "x-steward-internal-token")
                do {
                    let (bytes, response) = try await URLSession.shared.bytes(for: request)
                    if (response as? HTTPURLResponse)?.statusCode == 200 {
                        sessionId = nil
                        lastSequence = -1
                        for try await line in bytes.lines {
                            guard !Task.isCancelled else { return }
                            guard line.hasPrefix("data:"),
                                  let event = try? JSONDecoder().decode(StewardCursorEvent.self,
                                                                        from: Data(line.dropFirst(5).utf8)) else { continue }
                            receive(event)
                        }
                    }
                } catch { /* The host can restart independently. Reconnect without replay. */ }
            }
            if Task.isCancelled { return }
            clear()
            try? await Task.sleep(nanoseconds: 1_000_000_000)
        }
    }

    @objc private func screenChanged(_ notification: Notification) {
        invalidateTarget()
    }

    private func invalidateTarget() {
        invalidatedAction = showingAction
        clear()
    }

    func clear() {
        expiry?.invalidate()
        visibility?.invalidate()
        view.reset()
        panel.orderOut(nil)
        showingAction = nil
        if status != nil {
            status = nil
            onStatusChange?()
        }
    }

    // Quartz uses the upper left of the primary display. AppKit uses its lower left.
    // Test in Quartz space first so a boundary point belongs to exactly one display.
    static func layout(point: CGPoint, screen: CGRect, primaryTop: CGFloat) -> (frame: CGRect, tip: CGPoint)? {
        let bounds = CGRect(x: screen.minX, y: primaryTop - screen.maxY, width: screen.width, height: screen.height)
        guard bounds.contains(point) else { return nil }
        let x = min(max(point.x - 160, bounds.minX), bounds.maxX - 320)
        let y = min(max(point.y - 55, bounds.minY), bounds.maxY - 110)
        return (CGRect(x: x, y: primaryTop - y - 110, width: 320, height: 110),
                CGPoint(x: point.x - x, y: point.y - y))
    }

    private func visibleBounds(_ id: String, at point: CGPoint) -> CGRect? {
        guard let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                     kCGNullWindowID) as? [[String: Any]] else { return nil }
        for row in rows {
            guard let number = row[kCGWindowNumber as String] as? Int, number != panel.windowNumber,
                  number != annotationWindow?.windowNumber,
                  let rect = row[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: rect), bounds.contains(point),
                  (row[kCGWindowAlpha as String] as? Double ?? 1) > 0 else { continue }
            // Reject obscured targets, targets on another Space and background applications.
            guard id == "mac-\(number)" || id == String(number),
                  let owner = row[kCGWindowOwnerPID as String] as? Int32,
                  owner == NSWorkspace.shared.frontmostApplication?.processIdentifier else { return nil }
            return bounds
        }
        return nil
    }

    func receive(_ event: StewardCursorEvent) {
        guard sessionId == nil || sessionId == event.sessionId, event.seq > lastSequence else { return }
        sessionId = event.sessionId
        lastSequence = event.seq
        let remaining = event.expiresAt / 1000 - Date().timeIntervalSince1970
        guard event.phase != "clear", remaining > 0, let action = event.actionId else { clear(); return }
        guard action != invalidatedAction else { return }
        expiry?.invalidate()
        let deadline = Timer(timeInterval: min(remaining, 2), repeats: false) { [weak self] _ in
            MainActor.assumeIsolated { self?.clear() }
        }
        RunLoop.main.add(deadline, forMode: .common)
        expiry = deadline
        if event.phase == "heartbeat", action == showingAction { return }
        showingAction = action
        visibility?.invalidate()
        status = event.status
        onStatusChange?()
        let screens = NSScreen.screens
        guard let primary = screens.first else { clear(); return }
        if ["start", "heartbeat", "accepted"].contains(event.phase),
           let x = event.x, let y = event.y, let id = event.windowId {
            let point = CGPoint(x: x, y: y)
            if let geometry = screens.compactMap({ Self.layout(point: point, screen: $0.frame,
                                                               primaryTop: primary.frame.maxY) }).first,
               let bounds = visibleBounds(id, at: point) {
                panel.setFrame(geometry.frame, display: false)
                view.show(event, at: geometry.tip)
                panel.orderFrontRegardless()
                visibility = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
                    MainActor.assumeIsolated {
                        if self?.visibleBounds(id, at: point) != bounds { self?.invalidateTarget() }
                    }
                }
                return
            }
        }
        let area = (NSScreen.main ?? primary).visibleFrame
        panel.setFrame(CGRect(x: area.midX - 200, y: area.maxY - 84, width: 400, height: 31), display: false)
        view.show(event, at: nil)
        panel.orderFrontRegardless()
    }
}
