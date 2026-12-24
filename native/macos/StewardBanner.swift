import AppKit
import Foundation

struct BannerState: Codable {
    let state: String
    let humanActive: Bool
    let effectiveActing: Bool
}

@MainActor
final class BannerController: NSObject, NSApplicationDelegate {
    private var panel: NSPanel!
    private var overlayController: DesktopOverlayController!
    private var statusDot: NSView!
    private var statusLabel: NSTextField!
    private var toggleButton: NSButton!
    private var quitButton: NSButton!
    private var statusItem: NSStatusItem!
    private var currentState: String = "paused"
    private var humanActive: Bool = false
    private let baseUrl: String
    private let bannerToken: String

    override init() {
        let env = ProcessInfo.processInfo.environment
        self.baseUrl = env["STEWARD_LOCAL_URL"] ?? "http://127.0.0.1:8443"
        if let envTok = env["STEWARD_BANNER_TOKEN"], !envTok.isEmpty {
            self.bannerToken = envTok
        } else {
            let home = env["STEWARD_HOME"] ?? (NSHomeDirectory() + "/.steward")
            let tok = (try? String(contentsOfFile: home + "/.internal-token", encoding: .utf8)) ?? ""
            self.bannerToken = tok.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupPanel()
        let url = self.baseUrl
        let tok = self.bannerToken
        overlayController = DesktopOverlayController(baseUrlProvider: { url }, tokenProvider: { tok })
        overlayController.cursor.onStatusChange = { [weak self] in
            self?.statusLabel.toolTip = self?.overlayController.cursor.status
            self?.statusItem.button?.toolTip = self?.overlayController.cursor.status
        }
        overlayController.startPolling()
        setupStatusItem()
        pollState()
        Timer.scheduledTimer(withTimeInterval: 1.5, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.pollState()
            }
        }
    }

    private func setupPanel() {
        let width: CGFloat = 390
        let height: CGFloat = 38
        let screenFrame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
        let originX = screenFrame.midX - width / 2
        let originY = screenFrame.maxY - height - 8

        panel = NSPanel(
            contentRect: NSRect(x: originX, y: originY, width: width, height: height),
            styleMask: [.nonactivatingPanel, .borderless],
            backing: .buffered,
            defer: false
        )
        panel.level = .floating
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle]
        panel.isMovableByWindowBackground = true

        let container = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: width, height: height))
        container.material = .hudWindow
        container.blendingMode = .behindWindow
        container.state = .active
        container.wantsLayer = true
        container.layer?.cornerRadius = 19
        container.layer?.borderWidth = 1
        container.layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor

        statusDot = NSView(frame: NSRect(x: 14, y: 14, width: 10, height: 10))
        statusDot.wantsLayer = true
        statusDot.layer?.cornerRadius = 5
        statusDot.layer?.backgroundColor = NSColor.systemGreen.cgColor

        statusLabel = NSTextField(labelWithString: "Steward has control")
        statusLabel.frame = NSRect(x: 32, y: 9, width: 195, height: 20)
        statusLabel.font = NSFont.systemFont(ofSize: 12.5, weight: .semibold)
        statusLabel.textColor = .white

        toggleButton = NSButton(title: "Pause", target: self, action: #selector(toggleControl))
        toggleButton.frame = NSRect(x: 232, y: 6, width: 74, height: 26)
        toggleButton.bezelStyle = .rounded
        toggleButton.controlSize = .small

        quitButton = NSButton(title: "Quit", target: self, action: #selector(quitHost))
        quitButton.frame = NSRect(x: 312, y: 6, width: 64, height: 26)
        quitButton.bezelStyle = .rounded
        quitButton.controlSize = .small

        container.addSubview(statusDot)
        container.addSubview(statusLabel)
        container.addSubview(toggleButton)
        container.addSubview(quitButton)

        panel.contentView = container
        panel.orderFrontRegardless()
    }

    private func setupStatusItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusItem.button?.title = "● Steward"
        let menu = NSMenu()
        menu.addItem(NSMenuItem(title: "Pause / Resume Steward", action: #selector(toggleControl), keyEquivalent: "p"))
        menu.addItem(NSMenuItem(title: "Clear Screen Annotations", action: #selector(clearAnnotations), keyEquivalent: "k"))
        menu.addItem(NSMenuItem.separator())
        menu.addItem(NSMenuItem(title: "Quit Steward Host (Cut All Access)", action: #selector(quitHost), keyEquivalent: "q"))
        statusItem.menu = menu
    }

    private func updateUI() {
        if currentState == "quit" {
            overlayController.stop()
            NSApp.terminate(nil)
            return
        }
        if currentState == "active" {
            statusDot.layer?.backgroundColor = NSColor.systemGreen.cgColor
            statusLabel.stringValue = "Steward has control"
            toggleButton.title = "Pause"
            statusItem.button?.title = "● Steward"
        } else {
            statusDot.layer?.backgroundColor = NSColor.systemOrange.cgColor
            statusLabel.stringValue = "Steward paused (read-only)"
            toggleButton.title = "Resume"
            statusItem.button?.title = "◌ Steward"
        }
    }

    private func pollState() {
        guard let url = URL(string: "\(baseUrl)/internal/control") else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 1.2
        if !bannerToken.isEmpty {
            req.setValue(bannerToken, forHTTPHeaderField: "x-steward-internal-token")
        }
        URLSession.shared.dataTask(with: req) { [weak self] data, _, _ in
            guard let data = data,
                  let decoded = try? JSONDecoder().decode(BannerState.self, from: data) else { return }
            Task { @MainActor in
                self?.currentState = decoded.state
                self?.humanActive = decoded.humanActive
                self?.updateUI()
            }
        }.resume()
    }

    private func postAction(_ endpoint: String, method: String = "POST") {
        guard let url = URL(string: "\(baseUrl)\(endpoint)") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if !bannerToken.isEmpty {
            req.setValue(bannerToken, forHTTPHeaderField: "x-steward-internal-token")
        }
        if method == "POST" {
            req.httpBody = Data("{\"by\":\"host\"}".utf8)
        }
        URLSession.shared.dataTask(with: req) { [weak self] _, _, _ in
            Task { @MainActor in
                self?.pollState()
                self?.overlayController.pollNow()
            }
        }.resume()
    }

    @objc private func clearAnnotations() {
        postAction("/internal/overlay", method: "DELETE")
    }

    @objc private func toggleControl() {
        if currentState == "active" {
            overlayController.cursor.clear()
            postAction("/internal/control/pause")
        } else {
            postAction("/internal/control/resume")
        }
    }

    @objc private func quitHost() {
        overlayController.stop()
        postAction("/internal/control/quit")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
            NSApp.terminate(nil)
        }
    }
}

@main
struct StewardBannerMain {
    static func main() {
        MainActor.assumeIsolated {
            let app = NSApplication.shared
            app.setActivationPolicy(.accessory)
            let controller = BannerController()
            app.delegate = controller
            app.run()
        }
    }
}
