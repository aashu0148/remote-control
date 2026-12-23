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
                drawLabelIfPresent(item.label, anchor: NSPoint(x: tip.x + 16, y: max(10, tip.y - 16)), accent: stroke)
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
    }

    func startPolling(interval: TimeInterval = 0.45) {
        pollNow()
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.pollNow()
            }
        }
    }

    func stop() {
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
