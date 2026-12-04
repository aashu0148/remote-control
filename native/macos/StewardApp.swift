import AppKit
import ApplicationServices
import CoreGraphics
import CoreImage
import CoreImage.CIFilterBuiltins
import Foundation
import Network
import SwiftUI
#if canImport(Sparkle)
import Sparkle
#endif

// MARK: - Models matching Steward Host /internal/dashboard

struct ControlStatusDTO: Codable {
    let state: String
    let humanActive: Bool
    let humanIdleSeconds: Int
    let effectiveActing: Bool
    let startupState: String
}

struct ProcessMemDTO: Codable, Identifiable {
    var id: Int { pid }
    let pid: Int
    let name: String
    let rssMb: Double
    let cpuPercent: Double
    let category: String
}

struct HostHealthDTO: Codable {
    let memoryTotalMb: Double
    let memoryFreeMb: Double
    let memoryFreePercent: Double
    let memoryPressure: String
    let swapUsedMb: Double
    let cpuPercent: Double
    let powerSource: String
    let batteryPercent: Double?
    let guardianLevel: String
    let guardianNote: String?
    let stewardRssMb: Double
    let watchdogRssMb: Double
    let topProcesses: [ProcessMemDTO]
}

struct WindowEntryDTO: Codable, Identifiable {
    let id: String
    let app: String
    let pid: Int
    let title: String
    let focused: Bool
    let isAgentApp: Bool
    let agentKind: String
    let status: String
    let oneLineStatus: String
    let lastChangedAt: String
    let readerSource: String
    let needsAttention: Bool
}

struct AuditEntryDTO: Codable, Identifiable {
    let id: String
    let timestamp: String
    let actor: String
    let action: String
    let target: String?
    let summary: String
    let outcome: String
    let controlState: String
}

struct ClaudeConfigDTO: Codable {
    let binary: String
    let provider: String
    let model: String
    let baseUrl: String?
}

struct GuardianConfigDTO: Codable {
    let watchFreePercent: Double
    let warnFreePercent: Double
    let actFreePercent: Double
    let protectFreePercent: Double
}

struct StewardConfigDTO: Codable {
    let port: Int
    let startupState: String
    let vncPort: Int
    let vncPassword: String?
    let claude: ClaudeConfigDTO
    let guardian: GuardianConfigDTO
}

struct DashboardResponseDTO: Codable {
    let control: ControlStatusDTO
    let health: HostHealthDTO
    let windows: [WindowEntryDTO]
    let paired: Bool
    let hasPasskey: Bool
    let pairingCode: String
    let audit: [AuditEntryDTO]
    let config: StewardConfigDTO
}

enum SidebarTab: String, CaseIterable, Identifiable {
    case dashboard = "Overview"
    case windows = "Windows"
    case permissions = "Permissions"
    case audit = "Audit & Logs"
    case settings = "Settings"

    var id: String { rawValue }

    var icon: String {
        switch self {
        case .dashboard: return "square.grid.2x2"
        case .windows: return "macwindow.on.rectangle"
        case .permissions: return "checkmark.shield"
        case .audit: return "list.bullet.rectangle"
        case .settings: return "slider.horizontal.3"
        }
    }
}

struct ModelOption: Identifiable, Hashable {
    let id: String
    let label: String
    let subtitle: String
}

let CLAUDE_MODEL_OPTIONS: [ModelOption] = [
    ModelOption(id: "opus-5.5", label: "Claude Opus 5.5", subtitle: "Default · Most capable"),
    ModelOption(id: "opus", label: "Claude Opus (Latest)", subtitle: "Latest Opus alias"),
    ModelOption(id: "sonnet", label: "Claude Sonnet", subtitle: "Fast & balanced"),
    ModelOption(id: "haiku", label: "Claude Haiku", subtitle: "Ultra-fast, lowest cost"),
]

// MARK: - Minimalistic Curvy Menu Bar Template Icon & QR Code

func makeCurvyMenuBarIcon(active: Bool) -> NSImage {
    let size = NSSize(width: 18, height: 18)
    let image = NSImage(size: size, flipped: false) { _ in
        NSColor.black.setStroke()
        NSColor.black.setFill()

        // Smooth minimalistic curved wave / S-ribbon path
        let path = NSBezierPath()
        path.lineWidth = active ? 2.0 : 1.65
        path.lineCapStyle = .round
        path.lineJoinStyle = .round
        path.move(to: NSPoint(x: 3.0, y: 12.2))
        path.curve(
            to: NSPoint(x: 15.0, y: 5.8),
            controlPoint1: NSPoint(x: 7.5, y: 15.8),
            controlPoint2: NSPoint(x: 10.5, y: 2.2)
        )
        path.stroke()

        // Subtle second harmonizing curve
        let sub = NSBezierPath()
        sub.lineWidth = 1.15
        sub.lineCapStyle = .round
        sub.move(to: NSPoint(x: 4.5, y: 6.2))
        sub.curve(
            to: NSPoint(x: 13.5, y: 11.8),
            controlPoint1: NSPoint(x: 7.5, y: 4.2),
            controlPoint2: NSPoint(x: 10.5, y: 13.8)
        )
        sub.stroke()

        // Tiny solid dot when Steward is actively running
        if active {
            let dot = NSBezierPath(ovalIn: NSRect(x: 13.6, y: 12.6, width: 3.2, height: 3.2))
            dot.fill()
        }
        return true
    }
    image.isTemplate = true
    return image
}

func generateQRCode(from string: String) -> NSImage? {
    let context = CIContext()
    let filter = CIFilter.qrCodeGenerator()
    filter.message = Data(string.utf8)
    filter.correctionLevel = "M"
    guard let output = filter.outputImage else { return nil }
    let scaled = output.transformed(by: CGAffineTransform(scaleX: 8, y: 8))
    guard let cgImage = context.createCGImage(scaled, from: scaled.extent) else { return nil }
    return NSImage(cgImage: cgImage, size: NSSize(width: 160, height: 160))
}

// MARK: - Central Native App Store & Process Supervisor

@MainActor
final class StewardStore: ObservableObject {
    @Published var selectedTab: SidebarTab = .dashboard
    @Published var control: ControlStatusDTO?
    @Published var health: HostHealthDTO?
    @Published var windows: [WindowEntryDTO] = []
    @Published var audit: [AuditEntryDTO] = []
    @Published var paired: Bool = false
    @Published var hasPasskey: Bool = false
    @Published var pairingCode: String = ""
    @Published var hostRunning: Bool = false
    @Published var watchdogRunning: Bool = false
    @Published var showFloatingBanner: Bool = true

    // Tailscale state (managed directly inside Steward.app)
    @Published var tailscaleBin: String?
    @Published var tailscaleBackendState: String = "Checking…"
    @Published var tailscaleDnsName: String = ""
    @Published var tailscaleServeEnabled: Bool = false
    @Published var tailscaleBusy: Bool = false
    @Published var tailscaleMessage: String?

    // Permissions & Claude CLI health
    @Published var axGranted: Bool = false
    @Published var screenGranted: Bool = false
    @Published var vncReachable: Bool = false
    @Published var claudeVersion: String = "Checking…"
    @Published var claudeHealthy: Bool = true
    @Published var claudeIssueReason: String?

    // Editable Settings form (Anthropic Claude CLI only — default Opus 5.5)
    @Published var cfgModel: String = "opus-5.5"
    @Published var cfgStartupState: String = "paused"
    @Published var cfgWatchPct: String = "25"
    @Published var cfgWarnPct: String = "15"
    @Published var cfgActPct: String = "8"
    @Published var cfgProtectPct: String = "4"
    @Published var cfgVncPassword: String = ""
    @Published var settingsLoaded: Bool = false

    // Logs & UI feedback
    @Published var hostLogTail: String = ""
    @Published var watchdogLogTail: String = ""
    @Published var toastMessage: String?

    var baseUrl: String = "http://127.0.0.1:8443"
    var port: Int = 8443
    var internalToken: String = ""
    var runtimeRoot: String = ""
    var hostEntryRelPath: String = "host.mjs"
    var watchdogEntryRelPath: String = "watchdog.mjs"
    var helperBinPath: String = ""
    var stewardHome: String = ""
    var nodeBin: String = "/opt/homebrew/bin/node"

    private var hostProcess: Process?
    private var watchdogProcess: Process?
    private var isQuitting = false
    private var pollTimer: Timer?
    private var permTimer: Timer?
    private var tsTimer: Timer?
    private var activeObserver: NSObjectProtocol?
    var onBannerSync: (() -> Void)?
    var onCheckForUpdates: (() -> Void)?
    var appVersionDisplay: String {
        let short = (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "1.0.0"
        let build = (Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String) ?? "1"
        return "v\(short) (\(build))"
    }

    var allPermissionsGranted: Bool { axGranted && screenGranted }

    var tailscaleHttpsUrl: String? {
        guard !tailscaleDnsName.isEmpty else { return nil }
        let clean = tailscaleDnsName.hasSuffix(".") ? String(tailscaleDnsName.dropLast()) : tailscaleDnsName
        return "https://\(clean)"
    }

    init() {
        resolvePaths()
        ensureInternalToken()
        findTailscaleBinary()
    }

    func start() {
        refreshPermissionsAndTools()
        startChildProcesses()
        refreshTailscaleStatus()
        pollDashboard()

        pollTimer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.pollDashboard()
                self?.refreshLogsIfNeeded()
            }
        }
        // Fast 1s automatic permission watcher so granting Accessibility/Screen Recording updates immediately without clicking Re-check
        permTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.checkPermissionsLive()
            }
        }
        tsTimer = Timer.scheduledTimer(withTimeInterval: 8.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.refreshTailscaleStatus()
                self?.refreshPermissionsAndTools()
            }
        }
        activeObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didBecomeActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.refreshPermissionsAndTools()
                self?.refreshTailscaleStatus()
            }
        }
    }

    func shutdownAll() {
        isQuitting = true
        pollTimer?.invalidate()
        permTimer?.invalidate()
        tsTimer?.invalidate()
        if let obs = activeObserver { NotificationCenter.default.removeObserver(obs) }
        postInternal("/internal/control/quit")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { [weak self] in
            self?.stopChildProcesses()
            NSApp.terminate(nil)
        }
    }

    /// Cleanly relaunches Steward.app so macOS TCC picks up newly granted Screen Recording / Accessibility permissions.
    func relaunchApp() {
        isQuitting = true
        pollTimer?.invalidate()
        permTimer?.invalidate()
        tsTimer?.invalidate()
        stopChildProcesses()
        let appPath = Bundle.main.bundlePath
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/sh")
        task.arguments = ["-c", "sleep 0.35 && open -n \"\(appPath)\""]
        try? task.run()
        NSApp.terminate(nil)
    }

    func stopChildProcesses() {
        for p in [hostProcess, watchdogProcess] {
            if let proc = p, proc.isRunning {
                proc.terminate()
            }
        }
        hostProcess = nil
        watchdogProcess = nil
        hostRunning = false
        watchdogRunning = false
    }

    func showToast(_ msg: String) {
        toastMessage = msg
        DispatchQueue.main.asyncAfter(deadline: .now() + 3.5) { [weak self] in
            if self?.toastMessage == msg {
                self?.toastMessage = nil
            }
        }
    }

    private func resolvePaths() {
        let env = ProcessInfo.processInfo.environment
        let fm = FileManager.default
        self.stewardHome = env["STEWARD_HOME"] ?? (NSHomeDirectory() + "/.steward")

        // 1. Prefer 100% self-contained runtime bundled inside Steward.app/Contents/Resources/runtime
        if let bundledRuntime = Bundle.main.resourceURL?.appendingPathComponent("runtime").path,
           fm.fileExists(atPath: bundledRuntime + "/host.mjs") {
            self.runtimeRoot = bundledRuntime
            self.hostEntryRelPath = "host.mjs"
            self.watchdogEntryRelPath = "watchdog.mjs"
        } else {
            // Fallback for running unpackaged in local repo development
            self.runtimeRoot = env["STEWARD_REPO_ROOT"] ?? fm.currentDirectoryPath
            self.hostEntryRelPath = "packages/host/dist/index.js"
            self.watchdogEntryRelPath = "packages/watchdog/dist/index.js"
        }

        // Prefer bundled steward-helper binary inside Steward.app/Contents/MacOS/steward-helper
        if let execDir = Bundle.main.executableURL?.deletingLastPathComponent().path,
           fm.isExecutableFile(atPath: execDir + "/steward-helper") {
            self.helperBinPath = execDir + "/steward-helper"
        } else {
            self.helperBinPath = runtimeRoot + "/native/macos/bin/steward-helper"
        }

        // Auto-locate node dynamically on any Mac (Homebrew ARM/Intel, Volta, fnm, nvm, PATH)
        var candidates: [String] = []
        if let envNode = env["STEWARD_NODE_BIN"] { candidates.append(envNode) }
        candidates.append(contentsOf: [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            NSHomeDirectory() + "/.volta/bin/node",
            "/usr/bin/node",
        ])
        if let found = candidates.first(where: { fm.isExecutableFile(atPath: $0) }) {
            self.nodeBin = found
        } else {
            let (_, whichOut, _) = Self.runCli("/bin/zsh", ["-lc", "which node"])
            let trimmed = whichOut.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty && fm.isExecutableFile(atPath: trimmed) {
                self.nodeBin = trimmed
            }
        }

        let cfgPath = stewardHome + "/config.json"
        if let data = fm.contents(atPath: cfgPath),
           let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let p = json["port"] as? Int {
            self.port = p
            self.baseUrl = "http://127.0.0.1:\(p)"
        }
    }

    private func ensureInternalToken() {
        try? FileManager.default.createDirectory(atPath: stewardHome, withIntermediateDirectories: true)
        let tokenPath = stewardHome + "/.internal-token"
        if let existing = try? String(contentsOfFile: tokenPath, encoding: .utf8) {
            let trimmed = existing.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                self.internalToken = trimmed
                return
            }
        }
        var bytes = [UInt8](repeating: 0, count: 24)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        let hex = bytes.map { String(format: "%02x", $0) }.joined()
        self.internalToken = hex
        FileManager.default.createFile(
            atPath: tokenPath,
            contents: Data((hex + "\n").utf8),
            attributes: [.posixPermissions: 0o600]
        )
    }

    private func findTailscaleBinary() {
        for path in [
            "/usr/local/bin/tailscale",
            "/opt/homebrew/bin/tailscale",
            "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        ] {
            if FileManager.default.isExecutableFile(atPath: path) {
                self.tailscaleBin = path
                return
            }
        }
        self.tailscaleBin = nil
    }

    private func launchNode(scriptRelPath: String, logFileName: String, onExit: @escaping @MainActor (Int32) -> Void) -> Process {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: nodeBin)
        proc.arguments = [runtimeRoot + "/" + scriptRelPath]
        proc.currentDirectoryURL = URL(fileURLWithPath: runtimeRoot)

        var env = ProcessInfo.processInfo.environment
        env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        env["STEWARD_HOME"] = stewardHome
        env["STEWARD_REPO_ROOT"] = runtimeRoot
        env["STEWARD_HELPER_BIN"] = helperBinPath
        env["STEWARD_INTERNAL_TOKEN"] = internalToken
        env["STEWARD_LOCAL_URL"] = baseUrl
        proc.environment = env

        let logPath = stewardHome + "/" + logFileName
        if !FileManager.default.fileExists(atPath: logPath) {
            FileManager.default.createFile(atPath: logPath, contents: nil)
        }
        if let fh = FileHandle(forWritingAtPath: logPath) {
            fh.seekToEndOfFile()
            proc.standardOutput = fh
            proc.standardError = fh
        }

        proc.terminationHandler = { process in
            let code = process.terminationStatus
            Task { @MainActor in onExit(code) }
        }
        try? proc.run()
        return proc
    }

    private func startChildProcesses() {
        startWatchdog()
        startHost()
    }

    private func startWatchdog() {
        guard !isQuitting else { return }
        let p = launchNode(scriptRelPath: watchdogEntryRelPath, logFileName: "watchdog.log") { [weak self] _ in
            guard let self = self, !self.isQuitting else { return }
            self.watchdogRunning = false
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) {
                Task { @MainActor in self.startWatchdog() }
            }
        }
        watchdogProcess = p
        watchdogRunning = p.isRunning
    }

    private func startHost() {
        guard !isQuitting else { return }
        let p = launchNode(scriptRelPath: hostEntryRelPath, logFileName: "host.log") { [weak self] code in
            guard let self = self, !self.isQuitting else { return }
            self.hostRunning = false
            if code == 0 {
                self.isQuitting = true
                self.stopChildProcesses()
                NSApp.terminate(nil)
                return
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 3.0) {
                Task { @MainActor in self.startHost() }
            }
        }
        hostProcess = p
        hostRunning = p.isRunning
    }

    // MARK: - Host Loopback API

    func pollDashboard() {
        guard !isQuitting, let url = URL(string: "\(baseUrl)/internal/dashboard") else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 1.6
        req.setValue(internalToken, forHTTPHeaderField: "x-steward-internal-token")
        URLSession.shared.dataTask(with: req) { [weak self] data, _, _ in
            guard let data = data,
                  let decoded = try? JSONDecoder().decode(DashboardResponseDTO.self, from: data) else { return }
            Task { @MainActor in
                guard let self = self else { return }
                self.control = decoded.control
                self.health = decoded.health
                self.windows = decoded.windows
                self.paired = decoded.paired
                self.hasPasskey = decoded.hasPasskey
                self.pairingCode = decoded.pairingCode
                self.audit = decoded.audit
                self.hostRunning = true
                self.port = decoded.config.port

                // Enforce permission gate: if permissions aren't granted and host somehow became active, pause immediately!
                if !self.allPermissionsGranted && decoded.control.state == "active" {
                    self.postInternal("/internal/control/pause")
                }

                // Detect recent Claude CLI runtime errors in audit trail to nudge the user immediately
                if let latestAi = decoded.audit.first(where: { $0.action == "claude_cli_request" }) {
                    if latestAi.outcome == "error" {
                        self.claudeHealthy = false
                        self.claudeIssueReason = "Claude CLI hit an error: \(latestAi.summary). Check that Claude Code is logged in."
                    }
                }

                if !self.settingsLoaded {
                    self.cfgModel = decoded.config.claude.model
                    self.cfgStartupState = decoded.config.startupState
                    self.cfgWatchPct = String(Int(decoded.config.guardian.watchFreePercent))
                    self.cfgWarnPct = String(Int(decoded.config.guardian.warnFreePercent))
                    self.cfgActPct = String(Int(decoded.config.guardian.actFreePercent))
                    self.cfgProtectPct = String(Int(decoded.config.guardian.protectFreePercent))
                    self.cfgVncPassword = decoded.config.vncPassword ?? ""
                    self.settingsLoaded = true
                }
                self.onBannerSync?()
            }
        }.resume()
    }

    private func postInternal(_ path: String, method: String = "POST", body: [String: Any]? = nil, onDone: (@MainActor () -> Void)? = nil) {
        guard let url = URL(string: "\(baseUrl)\(path)") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(internalToken, forHTTPHeaderField: "x-steward-internal-token")
        if let body = body, let data = try? JSONSerialization.data(withJSONObject: body) {
            req.httpBody = data
        } else if method == "POST" {
            req.httpBody = Data("{\"by\":\"host\"}".utf8)
        }
        URLSession.shared.dataTask(with: req) { [weak self] _, _, _ in
            Task { @MainActor in
                self?.pollDashboard()
                onDone?()
            }
        }.resume()
    }

    func setStewardActive(_ active: Bool) {
        if active && !allPermissionsGranted {
            selectedTab = .permissions
            showToast("Grant Accessibility & Screen Recording first")
            return
        }
        if active {
            postInternal("/internal/control/resume") { self.showToast("Steward is now active") }
        } else {
            postInternal("/internal/control/pause") { self.showToast("Steward paused (read-only)") }
        }
    }

    func toggleStewardActive() {
        let isActing = (control?.state == "active") && !(control?.humanActive ?? false)
        setStewardActive(!isActing)
    }

    func refreshWindowsNow() {
        postInternal("/internal/windows/refresh") { self.showToast("Refreshed windows & outputs") }
    }

    func rotatePairingCode() {
        postInternal("/internal/auth/rotate-pairing") { self.showToast("Generated new 6-digit code") }
    }

    func saveSettings() {
        let watch = Double(cfgWatchPct) ?? 25
        let warn = Double(cfgWarnPct) ?? 15
        let act = Double(cfgActPct) ?? 8
        let protect = Double(cfgProtectPct) ?? 4

        var payload: [String: Any] = [
            "startupState": cfgStartupState,
            "claude": [
                "model": cfgModel,
                "provider": "anthropic",
            ],
            "guardian": [
                "watchFreePercent": watch,
                "warnFreePercent": warn,
                "actFreePercent": act,
                "protectFreePercent": protect,
            ],
        ]
        if !cfgVncPassword.isEmpty {
            payload["vncPassword"] = cfgVncPassword
        }
        postInternal("/internal/config", method: "PATCH", body: payload) {
            self.showToast("Settings saved")
        }
    }

    // MARK: - Tailscale Serve Controller

    private nonisolated static func runCli(_ bin: String, _ args: [String]) -> (Int32, String, String) {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: bin)
        proc.arguments = args
        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = errPipe
        do {
            try proc.run()
            proc.waitUntilExit()
            let out = String(data: outPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
            let err = String(data: errPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
            return (proc.terminationStatus, out, err)
        } catch {
            return (1, "", error.localizedDescription)
        }
    }

    func refreshTailscaleStatus() {
        guard let bin = tailscaleBin else {
            tailscaleBackendState = "Not Installed"
            tailscaleServeEnabled = false
            return
        }
        let targetPort = port
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let (_, statusOut, _) = Self.runCli(bin, ["status", "--self", "--json"])
            var backend = "Stopped"
            var dns = ""
            if let data = statusOut.data(using: .utf8),
               let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                backend = (json["BackendState"] as? String) ?? "Stopped"
                if let selfObj = json["Self"] as? [String: Any],
                   let d = selfObj["DNSName"] as? String {
                    dns = d
                }
            }
            let (_, serveOut, _) = Self.runCli(bin, ["serve", "status"])
            let serveActive = serveOut.contains(":\(targetPort)") || serveOut.contains("127.0.0.1:\(targetPort)")

            Task { @MainActor in
                self?.tailscaleBackendState = backend
                self?.tailscaleDnsName = dns
                self?.tailscaleServeEnabled = serveActive
            }
        }
    }

    func setTailscaleServe(enabled: Bool) {
        guard let bin = tailscaleBin else {
            tailscaleMessage = "Install Tailscale first from tailscale.com."
            return
        }
        tailscaleBusy = true
        tailscaleMessage = nil
        let target = "http://127.0.0.1:\(port)"

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            if enabled {
                let (code, out, err) = Self.runCli(bin, ["serve", "--bg", "https", "/", target])
                Task { @MainActor in
                    self?.tailscaleBusy = false
                    if code == 0 {
                        self?.tailscaleServeEnabled = true
                        self?.tailscaleMessage = nil
                        self?.showToast("Private Tailscale HTTPS enabled")
                    } else {
                        let msg = (err.isEmpty ? out : err).trimmingCharacters(in: .whitespacesAndNewlines)
                        self?.tailscaleMessage = msg.isEmpty ? "Start Tailscale first, then retry." : msg
                    }
                    self?.refreshTailscaleStatus()
                }
            } else {
                let (code, _, _) = Self.runCli(bin, ["serve", "--https=443", "off"])
                if code != 0 {
                    _ = Self.runCli(bin, ["serve", "reset"])
                }
                Task { @MainActor in
                    self?.tailscaleBusy = false
                    self?.tailscaleServeEnabled = false
                    self?.tailscaleMessage = nil
                    self?.showToast("Tailscale HTTPS turned off")
                    self?.refreshTailscaleStatus()
                }
            }
        }
    }

    func openTailscaleApp() {
        let appUrl = URL(fileURLWithPath: "/Applications/Tailscale.app")
        if FileManager.default.fileExists(atPath: appUrl.path) {
            NSWorkspace.shared.open(appUrl)
        } else if let web = URL(string: "https://tailscale.com/download/mac") {
            NSWorkspace.shared.open(web)
        }
    }

    // MARK: - Permissions, VNC & Claude CLI Health

    func checkPermissionsLive() {
        let prev = allPermissionsGranted
        axGranted = AXIsProcessTrusted()
        screenGranted = CGPreflightScreenCaptureAccess()
        if prev != allPermissionsGranted {
            onBannerSync?()
        }
    }

    func requestAccessibilityPermission() {
        let opts = ["AXTrustedCheckOptionPrompt": true] as CFDictionary
        _ = AXIsProcessTrustedWithOptions(opts)
        openUrl("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
    }

    func requestScreenRecordingPermission() {
        _ = CGRequestScreenCaptureAccess()
        openUrl("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
    }

    func refreshPermissionsAndTools() {
        checkPermissionsLive()

        let conn = NWConnection(host: "127.0.0.1", port: 5900, using: .tcp)
        conn.stateUpdateHandler = { [weak self] state in
            switch state {
            case .ready:
                conn.cancel()
                Task { @MainActor in self?.vncReachable = true }
            case .failed, .waiting:
                conn.cancel()
                Task { @MainActor in self?.vncReachable = false }
            default:
                break
            }
        }
        conn.start(queue: .global(qos: .utility))

        DispatchQueue.global(qos: .utility).async { [weak self] in
            var foundBin: String?
            var ver = "Not installed"
            for bin in ["/opt/homebrew/bin/claude", "/usr/local/bin/claude"] {
                if FileManager.default.isExecutableFile(atPath: bin) {
                    let (code, out, _) = Self.runCli(bin, ["--version"])
                    if code == 0 {
                        foundBin = bin
                        ver = out.trimmingCharacters(in: .whitespacesAndNewlines)
                        break
                    }
                }
            }
            var healthy = foundBin != nil
            var reason: String? = foundBin == nil ? "Claude Code CLI was not found. Install & sign into `claude` so Steward's AI brain can run." : nil

            if let bin = foundBin {
                let (authCode, authOut, authErr) = Self.runCli(bin, ["auth", "status"])
                let combined = (authOut + " " + authErr).lowercased()
                if authCode != 0 || combined.contains("not logged in") || combined.contains("unauthenticated") {
                    healthy = false
                    reason = "Claude Code CLI is not signed in. Run `claude auth login` in Terminal, then click Re-check."
                }
            }

            Task { @MainActor in
                self?.claudeVersion = ver
                self?.claudeHealthy = healthy
                self?.claudeIssueReason = reason
            }
        }
    }

    func refreshLogsIfNeeded() {
        guard selectedTab == .audit else { return }
        hostLogTail = Self.tailFile(stewardHome + "/host.log")
        watchdogLogTail = Self.tailFile(stewardHome + "/watchdog.log")
    }

    private static func tailFile(_ path: String, maxLines: Int = 80) -> String {
        guard let str = try? String(contentsOfFile: path, encoding: .utf8) else { return "(No log output yet)" }
        let lines = str.split(separator: "\n", omittingEmptySubsequences: false)
        return lines.suffix(maxLines).joined(separator: "\n")
    }

    func copy(_ text: String, label: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        showToast("Copied \(label)")
    }

    func openUrl(_ str: String) {
        if let url = URL(string: str) {
            NSWorkspace.shared.open(url)
        }
    }
}

// MARK: - Design System (Spacious Modern Dark + shadcn-style Controls + Pointer Cursor)

struct PointingHandModifier: ViewModifier {
    @State private var isHovering = false
    func body(content: Content) -> some View {
        content
            .onHover { inside in
                if inside && !isHovering {
                    isHovering = true
                    NSCursor.pointingHand.push()
                } else if !inside && isHovering {
                    isHovering = false
                    NSCursor.pop()
                }
            }
            .onDisappear {
                if isHovering {
                    isHovering = false
                    NSCursor.pop()
                }
            }
    }
}

extension View {
    func pointingHandCursor() -> some View {
        modifier(PointingHandModifier())
    }
}

enum Theme {
    static let canvas = Color(red: 0.035, green: 0.047, blue: 0.075)
    static let sidebar = Color(red: 0.055, green: 0.070, blue: 0.105)
    static let card = Color(red: 0.075, green: 0.095, blue: 0.145)
    static let inputBg = Color(red: 0.045, green: 0.060, blue: 0.098)
    static let border = Color.white.opacity(0.075)
    static let borderFocus = Color(red: 0.10, green: 0.80, blue: 0.56).opacity(0.75)
    static let accent = Color(red: 0.10, green: 0.82, blue: 0.56)
}

struct StewardCard<Content: View>: View {
    let content: Content
    init(@ViewBuilder content: () -> Content) { self.content = content() }
    var body: some View {
        content
            .padding(22)
            .background(Theme.card)
            .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .stroke(Theme.border, lineWidth: 1)
            )
    }
}

struct ShadcnTextField: View {
    let label: String
    let placeholder: String
    @Binding var text: String
    var isSecure: Bool = false
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !label.isEmpty {
                Text(label)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundColor(.white.opacity(0.65))
            }
            Group {
                if isSecure {
                    SecureField(placeholder, text: $text)
                        .textFieldStyle(.plain)
                        .focusEffectDisabled()
                        .focused($focused)
                } else {
                    TextField(placeholder, text: $text)
                        .textFieldStyle(.plain)
                        .focusEffectDisabled()
                        .focused($focused)
                }
            }
            .font(.system(size: 13))
            .foregroundColor(.white)
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(Theme.inputBg)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(focused ? Theme.borderFocus : Color.white.opacity(0.11), lineWidth: focused ? 1.5 : 1)
            )
            .animation(.easeOut(duration: 0.15), value: focused)
        }
    }
}

struct ShadcnPillButton: View {
    let title: String
    var icon: String? = nil
    var prominent: Bool = false
    var destructive: Bool = false
    var action: () -> Void
    @State private var hovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                if let icon = icon {
                    Image(systemName: icon).font(.system(size: 12, weight: .semibold))
                }
                Text(title).font(.system(size: 12.5, weight: .semibold))
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(
                prominent ? Theme.accent.opacity(hovered ? 0.9 : 1.0) :
                destructive ? Color.red.opacity(hovered ? 0.24 : 0.16) :
                Color.white.opacity(hovered ? 0.12 : 0.07)
            )
            .foregroundColor(
                prominent ? Color.black :
                destructive ? Color.red.opacity(0.95) :
                Color.white.opacity(0.94)
            )
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(destructive ? Color.red.opacity(0.35) : Color.white.opacity(prominent ? 0 : 0.09), lineWidth: 1)
            )
            .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .onHover { hovered = $0 }
        .pointingHandCursor()
    }
}

struct SidebarNavButton: View {
    let tab: SidebarTab
    let selected: Bool
    let showDot: Bool
    let action: () -> Void
    @State private var hovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: tab.icon)
                    .font(.system(size: 13.5, weight: .medium))
                    .frame(width: 18)
                Text(tab.rawValue)
                    .font(.system(size: 13, weight: selected ? .semibold : .medium))
                Spacer(minLength: 0)
                if showDot {
                    Circle().fill(Color.orange).frame(width: 7, height: 7)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(
                selected ? Color.white.opacity(0.11) :
                hovered ? Color.white.opacity(0.05) :
                Color.clear
            )
            .foregroundColor(selected ? .white : .white.opacity(hovered ? 0.88 : 0.64))
            .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
        .buttonStyle(.plain)
        .onHover { hovered = $0 }
        .pointingHandCursor()
    }
}

struct StatusPill: View {
    let text: String
    let color: Color
    var body: some View {
        HStack(spacing: 6) {
            Circle().fill(color).frame(width: 7, height: 7)
            Text(text).font(.system(size: 11.5, weight: .semibold))
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 4)
        .background(color.opacity(0.15))
        .foregroundColor(color)
        .clipShape(Capsule())
    }
}

// MARK: - Top Nudge Banners (Claude CLI Issue + Missing Permissions)

struct TopNudgesView: View {
    @ObservedObject var store: StewardStore

    var body: some View {
        VStack(spacing: 10) {
            if !store.claudeHealthy, let reason = store.claudeIssueReason {
                HStack(spacing: 12) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundColor(.orange)
                        .font(.system(size: 15))
                    Text(reason)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundColor(.white.opacity(0.92))
                    Spacer()
                    ShadcnPillButton(title: "Re-check", icon: "arrow.clockwise") {
                        store.refreshPermissionsAndTools()
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .background(Color.orange.opacity(0.14))
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(Color.orange.opacity(0.35), lineWidth: 1)
                )
            }

            if !store.allPermissionsGranted {
                HStack(spacing: 12) {
                    Image(systemName: "lock.shield.fill")
                        .foregroundColor(.orange)
                        .font(.system(size: 15))
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Permissions required before Steward can start")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundColor(.white)
                        Text("Grant both Accessibility and Screen Recording to enable remote control.")
                            .font(.system(size: 12))
                            .foregroundColor(.white.opacity(0.65))
                    }
                    Spacer()
                    if !store.axGranted {
                        ShadcnPillButton(title: "Accessibility", icon: "figure.walk.circle") {
                            store.requestAccessibilityPermission()
                        }
                    }
                    if !store.screenGranted {
                        ShadcnPillButton(title: "Screen Recording", icon: "record.circle", prominent: true) {
                            store.requestScreenRecordingPermission()
                        }
                    }
                    ShadcnPillButton(title: "Relaunch", icon: "arrow.clockwise") {
                        store.relaunchApp()
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
                .background(Color.orange.opacity(0.12))
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(Color.orange.opacity(0.32), lineWidth: 1)
                )
            }
        }
    }
}

// MARK: - Views

struct DashboardView: View {
    @ObservedObject var store: StewardStore

    private var isActing: Bool {
        store.allPermissionsGranted && store.control?.state == "active" && !(store.control?.humanActive ?? false)
    }
    private var isYielded: Bool {
        store.allPermissionsGranted && store.control?.state == "active" && (store.control?.humanActive ?? false)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Overview")
                        .font(.system(size: 24, weight: .bold))
                        .foregroundColor(.white)
                    Text("Control your Mac operator, phone connection, and live host health.")
                        .font(.system(size: 13))
                        .foregroundColor(.white.opacity(0.55))
                }

                TopNudgesView(store: store)

                // Hero Control Card
                StewardCard {
                    HStack(spacing: 18) {
                        ZStack {
                            Circle()
                                .fill(
                                    !store.allPermissionsGranted ? Color.orange.opacity(0.16) :
                                    isActing ? Theme.accent.opacity(0.18) :
                                    isYielded ? Color.blue.opacity(0.18) : Color.white.opacity(0.08)
                                )
                                .frame(width: 52, height: 52)
                            Image(systemName:
                                !store.allPermissionsGranted ? "record.circle" :
                                isActing ? "bolt.shield.fill" :
                                isYielded ? "hand.raised.fill" : "pause.circle.fill"
                            )
                            .font(.system(size: 22))
                            .foregroundColor(
                                !store.allPermissionsGranted ? .orange :
                                isActing ? Theme.accent :
                                isYielded ? .blue : .white.opacity(0.7)
                            )
                        }

                        VStack(alignment: .leading, spacing: 4) {
                            Text(
                                !store.allPermissionsGranted ? "Setup Required — Permissions Missing" :
                                isActing ? "Steward Has Control" :
                                isYielded ? "Steward Yielded (You Are Active)" :
                                "Steward Paused (Read-Only)"
                            )
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundColor(.white)

                            Text(
                                !store.allPermissionsGranted ? "Grant Accessibility & Screen Recording permissions to turn Steward on." :
                                isActing ? "Ready to run agents, read outputs, and relay actions from your phone." :
                                isYielded ? "Hands off while you're using the keyboard or mouse." :
                                "Phone can inspect windows, outputs & live view — clicking and typing are blocked."
                            )
                            .font(.system(size: 12.5))
                            .foregroundColor(.white.opacity(0.58))
                        }

                        Spacer()

                        Toggle("", isOn: Binding(
                            get: { store.allPermissionsGranted && store.control?.state == "active" },
                            set: { store.setStewardActive($0) }
                        ))
                        .toggleStyle(.switch)
                        .labelsHidden()
                        .controlSize(.large)
                        .disabled(!store.allPermissionsGranted)
                        .opacity(store.allPermissionsGranted ? 1 : 0.45)

                        ShadcnPillButton(title: "Quit", icon: "power", destructive: true) {
                            store.shutdownAll()
                        }
                    }
                }

                // Tailscale Private HTTPS Card (runs tailscale serve directly inside the app)
                StewardCard {
                    VStack(alignment: .leading, spacing: 16) {
                        HStack {
                            Label("Phone Connection · Tailscale Private HTTPS", systemImage: "lock.shield")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundColor(.white)
                            Spacer()
                            StatusPill(
                                text: store.tailscaleBackendState,
                                color: store.tailscaleBackendState == "Running" ? Theme.accent : .orange
                            )
                        }

                        HStack(alignment: .top, spacing: 20) {
                            VStack(alignment: .leading, spacing: 12) {
                                HStack {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text("Expose to your private Tailscale devices")
                                            .font(.system(size: 13.5, weight: .medium))
                                            .foregroundColor(.white)
                                        Text("Runs `tailscale serve` privately on your tailnet (never the open internet).")
                                            .font(.system(size: 12))
                                            .foregroundColor(.white.opacity(0.52))
                                    }
                                    Spacer()
                                    if store.tailscaleBusy {
                                        ProgressView().controlSize(.small)
                                    }
                                    Toggle("", isOn: Binding(
                                        get: { store.tailscaleServeEnabled },
                                        set: { store.setTailscaleServe(enabled: $0) }
                                    ))
                                    .toggleStyle(.switch)
                                    .labelsHidden()
                                    .disabled(store.tailscaleBusy || store.tailscaleBackendState != "Running")
                                }

                                if store.tailscaleBackendState != "Running" {
                                    HStack(spacing: 10) {
                                        Text("Start Tailscale on this Mac to get your private https://…ts.net URL.")
                                            .font(.system(size: 12))
                                            .foregroundColor(.white.opacity(0.6))
                                        ShadcnPillButton(title: "Open Tailscale", icon: "arrow.up.right.square", prominent: true) {
                                            store.openTailscaleApp()
                                        }
                                    }
                                } else if let tsUrl = store.tailscaleHttpsUrl {
                                    HStack(spacing: 10) {
                                        Text(tsUrl)
                                            .font(.system(size: 12.5, design: .monospaced))
                                            .foregroundColor(Theme.accent)
                                            .textSelection(.enabled)
                                            .padding(.horizontal, 10)
                                            .padding(.vertical, 6)
                                            .background(Theme.inputBg)
                                            .clipShape(RoundedRectangle(cornerRadius: 8))
                                        ShadcnPillButton(title: "Copy", icon: "doc.on.doc") {
                                            store.copy(tsUrl, label: "Tailscale URL")
                                        }
                                        ShadcnPillButton(title: "Open", icon: "safari") {
                                            store.openUrl(tsUrl)
                                        }
                                    }
                                }

                                HStack(spacing: 10) {
                                    Text("Localhost: \(store.baseUrl)")
                                        .font(.system(size: 11.5, design: .monospaced))
                                        .foregroundColor(.white.opacity(0.45))
                                    Button("Open Local Web UI") { store.openUrl(store.baseUrl) }
                                        .buttonStyle(.plain)
                                        .font(.system(size: 12, weight: .medium))
                                        .foregroundColor(Theme.accent)
                                        .pointingHandCursor()
                                }

                                if let msg = store.tailscaleMessage {
                                    Text(msg)
                                        .font(.system(size: 12))
                                        .foregroundColor(.orange)
                                }
                            }

                            if store.tailscaleServeEnabled, let url = store.tailscaleHttpsUrl, let qr = generateQRCode(from: url) {
                                VStack(spacing: 6) {
                                    Image(nsImage: qr)
                                        .interpolation(.none)
                                        .resizable()
                                        .frame(width: 104, height: 104)
                                        .padding(7)
                                        .background(Color.white)
                                        .clipShape(RoundedRectangle(cornerRadius: 10))
                                    Text("Scan with Phone")
                                        .font(.system(size: 11, weight: .medium))
                                        .foregroundColor(.white.opacity(0.6))
                                }
                            }
                        }
                    }
                }

                // Pairing + Health side-by-side
                HStack(alignment: .top, spacing: 18) {
                    StewardCard {
                        VStack(alignment: .leading, spacing: 14) {
                            HStack {
                                Label("Phone Pairing", systemImage: "iphone")
                                    .font(.system(size: 14, weight: .semibold))
                                    .foregroundColor(.white)
                                Spacer()
                                StatusPill(text: store.paired ? "Paired" : "Waiting", color: store.paired ? Theme.accent : .orange)
                            }
                            if !store.pairingCode.isEmpty {
                                HStack {
                                    Text(store.pairingCode)
                                        .font(.system(size: 28, weight: .bold, design: .monospaced))
                                        .tracking(5)
                                        .foregroundColor(.white)
                                    Spacer()
                                    ShadcnPillButton(title: "Copy", icon: "doc.on.doc", prominent: true) {
                                        store.copy(store.pairingCode, label: "pairing code")
                                    }
                                }
                            }
                            HStack {
                                Text(store.hasPasskey ? "Face ID Passkey active" : "Use code in mobile PWA")
                                    .font(.system(size: 12))
                                    .foregroundColor(.white.opacity(0.55))
                                Spacer()
                                ShadcnPillButton(title: "New Code", icon: "arrow.triangle.2.circlepath") {
                                    store.rotatePairingCode()
                                }
                            }
                        }
                    }

                    StewardCard {
                        VStack(alignment: .leading, spacing: 14) {
                            HStack {
                                Label("Host & Memory Guardian", systemImage: "memorychip")
                                    .font(.system(size: 14, weight: .semibold))
                                    .foregroundColor(.white)
                                Spacer()
                                StatusPill(
                                    text: (store.health?.guardianLevel ?? "normal").uppercased(),
                                    color: (store.health?.guardianLevel ?? "normal") == "normal" ? Theme.accent : .orange
                                )
                            }
                            HStack(spacing: 22) {
                                metricBox(title: "Free RAM", value: store.health.map { "\(Int($0.memoryFreePercent.rounded()))%" } ?? "—")
                                metricBox(title: "Windows", value: "\(store.windows.count)")
                                metricBox(
                                    title: "Footprint",
                                    value: store.health.map { "\(Int($0.stewardRssMb + $0.watchdogRssMb)) MB" } ?? "—",
                                    highlight: true
                                )
                            }
                            Toggle("Show floating \"Steward has control\" banner", isOn: $store.showFloatingBanner)
                                .toggleStyle(.switch)
                                .font(.system(size: 12))
                                .foregroundColor(.white.opacity(0.75))
                                .onChange(of: store.showFloatingBanner) { _, _ in store.onBannerSync?() }
                        }
                    }
                }
            }
            .padding(28)
        }
    }

    private func metricBox(title: String, value: String, highlight: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title).font(.system(size: 11)).foregroundColor(.white.opacity(0.5))
            Text(value)
                .font(.system(size: 20, weight: .bold))
                .foregroundColor(highlight ? Theme.accent : .white)
        }
    }
}

struct WindowsTabView: View {
    @ObservedObject var store: StewardStore
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Windows & Agents")
                            .font(.system(size: 24, weight: .bold))
                            .foregroundColor(.white)
                        Text("Live inventory of open apps and AI coding sessions (\(store.windows.count)).")
                            .font(.system(size: 13))
                            .foregroundColor(.white.opacity(0.55))
                    }
                    Spacer()
                    ShadcnPillButton(title: "Refresh", icon: "arrow.clockwise") {
                        store.refreshWindowsNow()
                    }
                }

                TopNudgesView(store: store)

                if store.windows.isEmpty {
                    StewardCard {
                        Text("No open windows detected yet. Click Refresh or grant Accessibility permission.")
                            .font(.system(size: 13))
                            .foregroundColor(.white.opacity(0.6))
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                } else {
                    VStack(spacing: 10) {
                        ForEach(store.windows) { w in
                            StewardCard {
                                HStack(spacing: 14) {
                                    Circle()
                                        .fill(
                                            w.status == "waiting_for_input" ? Color.orange :
                                            w.status == "error" ? Color.red :
                                            w.status == "working" ? Theme.accent : Color.white.opacity(0.3)
                                        )
                                        .frame(width: 9, height: 9)
                                    VStack(alignment: .leading, spacing: 3) {
                                        HStack(spacing: 6) {
                                            Text(w.app).font(.system(size: 14, weight: .semibold)).foregroundColor(.white)
                                            Text("· \(w.title)").font(.system(size: 12.5)).foregroundColor(.white.opacity(0.5)).lineLimit(1)
                                        }
                                        Text(w.oneLineStatus).font(.system(size: 12)).foregroundColor(.white.opacity(0.65)).lineLimit(1)
                                    }
                                    Spacer()
                                    StatusPill(
                                        text: w.status.replacingOccurrences(of: "_", with: " "),
                                        color: w.status == "waiting_for_input" ? .orange : w.status == "error" ? .red : w.status == "working" ? Theme.accent : .gray
                                    )
                                    Text(w.readerSource.uppercased())
                                        .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                                        .foregroundColor(.white.opacity(0.45))
                                }
                            }
                        }
                    }
                }
            }
            .padding(28)
        }
    }
}

struct PermissionsTabView: View {
    @ObservedObject var store: StewardStore
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Permissions & Host Setup")
                            .font(.system(size: 24, weight: .bold))
                            .foregroundColor(.white)
                        Text("Checked automatically every second and whenever you return from System Settings.")
                            .font(.system(size: 13))
                            .foregroundColor(.white.opacity(0.55))
                    }
                    Spacer()
                    if !store.allPermissionsGranted {
                        ShadcnPillButton(title: "Relaunch Steward", icon: "arrow.clockwise", prominent: true) {
                            store.relaunchApp()
                        }
                    }
                }

                if !store.allPermissionsGranted {
                    StewardCard {
                        HStack(spacing: 12) {
                            Image(systemName: "info.circle.fill")
                                .foregroundColor(Theme.accent)
                                .font(.system(size: 16))
                            Text("macOS note: Screen Recording (and Accessibility after a fresh app rebuild) only activates after clicking Relaunch Steward — or toggling Steward off & back on inside System Settings.")
                                .font(.system(size: 12))
                                .foregroundColor(.white.opacity(0.75))
                        }
                    }
                }

                permRow(
                    title: "Accessibility (Required)",
                    subtitle: "Reads coding agent outputs via AXUIElement and relays messages into apps.",
                    ok: store.axGranted,
                    btnTitle: store.axGranted ? "Granted" : "Grant Accessibility"
                ) { store.requestAccessibilityPermission() }

                permRow(
                    title: "Screen Recording (Required)",
                    subtitle: "Enables before/after action screenshots, OCR fallback, and live screen streaming.",
                    ok: store.screenGranted,
                    btnTitle: store.screenGranted ? "Granted" : "Grant Screen Recording"
                ) { store.requestScreenRecordingPermission() }

                permRow(
                    title: "macOS Screen Sharing (VNC Port 5900)",
                    subtitle: "Powers low-latency noVNC live view on your phone.",
                    ok: store.vncReachable,
                    btnTitle: "Open Sharing"
                ) { store.openUrl("x-apple.systempreferences:com.apple.Sharing-Settings.extension") }

                permRow(
                    title: "Tailscale Private Network",
                    subtitle: "State: \(store.tailscaleBackendState) \(store.tailscaleHttpsUrl.map { "· \($0)" } ?? "")",
                    ok: store.tailscaleBackendState == "Running",
                    btnTitle: "Open Tailscale"
                ) { store.openTailscaleApp() }

                permRow(
                    title: "Claude Code CLI (Anthropic)",
                    subtitle: store.claudeHealthy ? "Ready · \(store.claudeVersion)" : (store.claudeIssueReason ?? store.claudeVersion),
                    ok: store.claudeHealthy,
                    btnTitle: "Open ~/.steward"
                ) { NSWorkspace.shared.open(URL(fileURLWithPath: store.stewardHome)) }
            }
            .padding(28)
        }
    }

    private func permRow(title: String, subtitle: String, ok: Bool, btnTitle: String, action: @escaping () -> Void) -> some View {
        StewardCard {
            HStack(spacing: 14) {
                Image(systemName: ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                    .font(.system(size: 20))
                    .foregroundColor(ok ? Theme.accent : .orange)
                VStack(alignment: .leading, spacing: 3) {
                    Text(title).font(.system(size: 14, weight: .semibold)).foregroundColor(.white)
                    Text(subtitle).font(.system(size: 12)).foregroundColor(.white.opacity(0.58))
                }
                Spacer()
                ShadcnPillButton(title: btnTitle, prominent: !ok, action: action)
            }
        }
    }
}

struct AuditLogsTabView: View {
    @ObservedObject var store: StewardStore
    @State private var mode = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Audit & Logs")
                        .font(.system(size: 24, weight: .bold))
                        .foregroundColor(.white)
                    Text("Every action Steward executed, plus live host & watchdog output.")
                        .font(.system(size: 13))
                        .foregroundColor(.white.opacity(0.55))
                }
                Spacer()
                ShadcnPillButton(title: "Open ~/.steward", icon: "folder") {
                    NSWorkspace.shared.open(URL(fileURLWithPath: store.stewardHome))
                }
            }

            HStack(spacing: 8) {
                segPill("Audit Trail (\(store.audit.count))", active: mode == 0) { mode = 0 }
                segPill("Host Log", active: mode == 1) { mode = 1; store.refreshLogsIfNeeded() }
                segPill("Watchdog Log", active: mode == 2) { mode = 2; store.refreshLogsIfNeeded() }
            }

            if mode == 0 {
                ScrollView {
                    VStack(spacing: 10) {
                        ForEach(store.audit) { item in
                            StewardCard {
                                VStack(alignment: .leading, spacing: 5) {
                                    HStack {
                                        Text(item.action).font(.system(size: 13.5, weight: .semibold)).foregroundColor(.white)
                                        Text("· \(item.actor)").font(.system(size: 12)).foregroundColor(.white.opacity(0.45))
                                        Spacer()
                                        StatusPill(text: item.outcome, color: item.outcome == "ok" ? Theme.accent : .orange)
                                    }
                                    Text(item.summary).font(.system(size: 12.5)).foregroundColor(.white.opacity(0.72))
                                }
                            }
                        }
                    }
                }
            } else {
                ScrollView {
                    Text(mode == 1 ? store.hostLogTail : store.watchdogLogTail)
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundColor(.white.opacity(0.8))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                        .padding(18)
                }
                .background(Theme.inputBg)
                .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(Theme.border, lineWidth: 1))
            }
        }
        .padding(28)
        .onAppear { store.refreshLogsIfNeeded() }
    }

    private func segPill(_ title: String, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 12.5, weight: .semibold))
                .padding(.horizontal, 14)
                .padding(.vertical, 7)
                .background(active ? Theme.accent.opacity(0.18) : Color.white.opacity(0.05))
                .foregroundColor(active ? Theme.accent : .white.opacity(0.65))
                .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .stroke(active ? Theme.accent.opacity(0.45) : Theme.border, lineWidth: 1)
                )
                .contentShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
        .buttonStyle(.plain)
        .pointingHandCursor()
    }
}

struct SettingsTabView: View {
    @ObservedObject var store: StewardStore

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Settings")
                        .font(.system(size: 24, weight: .bold))
                        .foregroundColor(.white)
                    Text("Configure Steward's Claude Code model, startup state, and memory protection.")
                        .font(.system(size: 13))
                        .foregroundColor(.white.opacity(0.55))
                }

                TopNudgesView(store: store)

                // Claude CLI Brain (Anthropic CLI only, Opus 5.5 default, clean select menu)
                StewardCard {
                    VStack(alignment: .leading, spacing: 14) {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Claude Code Brain")
                                    .font(.system(size: 14.5, weight: .semibold))
                                    .foregroundColor(.white)
                                Text("Powered by your signed-in local Anthropic Claude CLI (\(store.claudeVersion)).")
                                    .font(.system(size: 12))
                                    .foregroundColor(.white.opacity(0.55))
                            }
                            Spacer()
                            StatusPill(text: store.claudeHealthy ? "Connected" : "Check CLI", color: store.claudeHealthy ? Theme.accent : .orange)
                        }

                        VStack(alignment: .leading, spacing: 6) {
                            Text("Default Model")
                                .font(.system(size: 12, weight: .medium))
                                .foregroundColor(.white.opacity(0.65))

                            Menu {
                                ForEach(CLAUDE_MODEL_OPTIONS) { opt in
                                    Button {
                                        store.cfgModel = opt.id
                                    } label: {
                                        Text("\(opt.label) — \(opt.subtitle)")
                                    }
                                }
                            } label: {
                                HStack {
                                    let current = CLAUDE_MODEL_OPTIONS.first(where: { $0.id == store.cfgModel })
                                    Text(current?.label ?? store.cfgModel)
                                        .font(.system(size: 13, weight: .medium))
                                        .foregroundColor(.white)
                                    if let sub = current?.subtitle {
                                        Text("· \(sub)")
                                            .font(.system(size: 12))
                                            .foregroundColor(.white.opacity(0.48))
                                    }
                                    Spacer()
                                    Image(systemName: "chevron.up.chevron.down")
                                        .font(.system(size: 11, weight: .semibold))
                                        .foregroundColor(.white.opacity(0.55))
                                }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 10)
                                .background(Theme.inputBg)
                                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        .stroke(Color.white.opacity(0.11), lineWidth: 1)
                                )
                                .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                            }
                            .menuStyle(.borderlessButton)
                            .pointingHandCursor()
                        }
                    }
                }

                // Control & Live View
                StewardCard {
                    VStack(alignment: .leading, spacing: 14) {
                        Text("Control & Live View")
                            .font(.system(size: 14.5, weight: .semibold))
                            .foregroundColor(.white)

                        VStack(alignment: .leading, spacing: 6) {
                            Text("State after reboot")
                                .font(.system(size: 12, weight: .medium))
                                .foregroundColor(.white.opacity(0.65))
                            HStack(spacing: 10) {
                                stateChoice("Paused (Read-Only)", value: "paused")
                                stateChoice("Active", value: "active")
                            }
                        }

                        ShadcnTextField(
                            label: "VNC Screen Sharing Password (optional)",
                            placeholder: "Leave blank if local Screen Sharing has no password",
                            text: $store.cfgVncPassword,
                            isSecure: true
                        )
                    }
                }

                // Memory Guardian Thresholds
                StewardCard {
                    VStack(alignment: .leading, spacing: 14) {
                        Text("Memory Guardian Free RAM % Thresholds")
                            .font(.system(size: 14.5, weight: .semibold))
                            .foregroundColor(.white)
                        HStack(spacing: 14) {
                            ShadcnTextField(label: "Watch %", placeholder: "25", text: $store.cfgWatchPct)
                            ShadcnTextField(label: "Warn %", placeholder: "15", text: $store.cfgWarnPct)
                            ShadcnTextField(label: "Act %", placeholder: "8", text: $store.cfgActPct)
                            ShadcnTextField(label: "Protect %", placeholder: "4", text: $store.cfgProtectPct)
                        }
                    }
                }

                HStack {
                    HStack(spacing: 10) {
                        Text("Steward \(store.appVersionDisplay)")
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundColor(.white.opacity(0.45))
                        ShadcnPillButton(title: "Check for Updates…", icon: "arrow.down.circle") {
                            store.onCheckForUpdates?()
                        }
                    }
                    Spacer()
                    ShadcnPillButton(title: "Save Settings", icon: "checkmark", prominent: true) {
                        store.saveSettings()
                    }
                }
            }
            .padding(28)
        }
    }

    private func stateChoice(_ title: String, value: String) -> some View {
        let selected = store.cfgStartupState == value
        return Button {
            store.cfgStartupState = value
        } label: {
            Text(title)
                .font(.system(size: 12.5, weight: .semibold))
                .frame(maxWidth: .infinity)
                .padding(.vertical, 9)
                .background(selected ? Theme.accent.opacity(0.18) : Theme.inputBg)
                .foregroundColor(selected ? Theme.accent : .white.opacity(0.65))
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(selected ? Theme.accent.opacity(0.5) : Color.white.opacity(0.11), lineWidth: 1)
                )
                .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .pointingHandCursor()
    }
}

// MARK: - Root Layout (Clean Custom Left Sidebar — No Awkward Titlebar Overlap)

struct MainContentView: View {
    @ObservedObject var store: StewardStore

    var body: some View {
        HStack(spacing: 0) {
            // Left Sidebar
            VStack(alignment: .leading, spacing: 0) {
                // Spacious brand header cleanly left-aligned below macOS traffic lights
                HStack(spacing: 10) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(Theme.accent.opacity(0.16))
                            .frame(width: 28, height: 28)
                            .overlay(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .stroke(Theme.accent.opacity(0.4), lineWidth: 1)
                            )
                        Image(nsImage: makeCurvyMenuBarIcon(active: store.allPermissionsGranted && store.control?.state == "active"))
                            .renderingMode(.template)
                            .foregroundColor(Theme.accent)
                            .frame(width: 16, height: 16)
                    }
                    VStack(alignment: .leading, spacing: 1) {
                        Text("Steward")
                            .font(.system(size: 15, weight: .bold))
                            .foregroundColor(.white)
                        Text(
                            !store.allPermissionsGranted ? "Permissions needed" :
                            store.control?.state == "active" ? "Active" : "Paused"
                        )
                        .font(.system(size: 11))
                        .foregroundColor(
                            !store.allPermissionsGranted ? .orange :
                            store.control?.state == "active" ? Theme.accent : .white.opacity(0.45)
                        )
                    }
                    Spacer()
                }
                .padding(.horizontal, 18)
                .padding(.top, 42)
                .padding(.bottom, 22)

                VStack(spacing: 4) {
                    ForEach(SidebarTab.allCases) { tab in
                        SidebarNavButton(
                            tab: tab,
                            selected: store.selectedTab == tab,
                            showDot: tab == .permissions && !store.allPermissionsGranted
                        ) {
                            store.selectedTab = tab
                        }
                    }
                }
                .padding(.horizontal, 12)

                Spacer()

                // Compact live service footer
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 6) {
                        Circle().fill(store.hostRunning ? Theme.accent : .orange).frame(width: 6, height: 6)
                        Text("Host Daemon").font(.system(size: 11)).foregroundColor(.white.opacity(0.55))
                        Spacer()
                        Text(store.hostRunning ? "Running" : "Starting").font(.system(size: 11)).foregroundColor(.white.opacity(0.4))
                    }
                    HStack(spacing: 6) {
                        Circle().fill(store.watchdogRunning ? Theme.accent : .orange).frame(width: 6, height: 6)
                        Text("Memory Watchdog").font(.system(size: 11)).foregroundColor(.white.opacity(0.55))
                        Spacer()
                        Text(store.watchdogRunning ? "Running" : "Starting").font(.system(size: 11)).foregroundColor(.white.opacity(0.4))
                    }
                }
                .padding(16)
                .background(Color.white.opacity(0.03))
                .overlay(Rectangle().frame(height: 1).foregroundColor(Theme.border), alignment: .top)
            }
            .frame(width: 224)
            .background(Theme.sidebar)
            .overlay(Rectangle().frame(width: 1).foregroundColor(Theme.border), alignment: .trailing)

            // Detail Canvas
            ZStack(alignment: .bottom) {
                Group {
                    switch store.selectedTab {
                    case .dashboard: DashboardView(store: store)
                    case .windows: WindowsTabView(store: store)
                    case .permissions: PermissionsTabView(store: store)
                    case .audit: AuditLogsTabView(store: store)
                    case .settings: SettingsTabView(store: store)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Theme.canvas)

                if let toast = store.toastMessage {
                    Text(toast)
                        .font(.system(size: 12.5, weight: .semibold))
                        .padding(.horizontal, 16)
                        .padding(.vertical, 9)
                        .background(Theme.accent)
                        .foregroundColor(.black)
                        .clipShape(Capsule())
                        .shadow(color: .black.opacity(0.35), radius: 12, y: 4)
                        .padding(.bottom, 18)
                }
            }
        }
        .ignoresSafeArea(.all, edges: .top)
        .preferredColorScheme(.dark)
        .frame(minWidth: 920, minHeight: 620)
    }
}

// MARK: - AppKit Delegate (Window + Curvy Menu Bar Icon + Floating Banner)

@MainActor
final class StewardAppDelegate: NSObject, NSApplicationDelegate {
    private let store = StewardStore()
    private var mainWindow: NSWindow!
    private var bannerPanel: NSPanel!
    private var bannerDot: NSView!
    private var bannerLabel: NSTextField!
    private var bannerToggleBtn: NSButton!
    private var statusItem: NSStatusItem!
    private var menuToggleItem: NSMenuItem!
    private var menuTsItem: NSMenuItem!
    private var menuPairItem: NSMenuItem!
#if canImport(Sparkle)
    private var updaterController: SPUStandardUpdaterController!
#endif

    func applicationDidFinishLaunching(_ notification: Notification) {
#if canImport(Sparkle)
        updaterController = SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: nil, userDriverDelegate: nil)
#endif
        setupMainWindow()
        setupFloatingBanner()
        setupMenuBar()

        store.onBannerSync = { [weak self] in
            self?.syncBannerAndMenu()
        }
        store.onCheckForUpdates = { [weak self] in
            self?.onCheckForUpdates()
        }
        store.start()
        syncBannerAndMenu()
        showMainWindow()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showMainWindow()
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        store.stopChildProcesses()
    }

    private func setupMainWindow() {
        let hosting = NSHostingController(rootView: MainContentView(store: store))
        mainWindow = NSWindow(contentViewController: hosting)
        mainWindow.title = ""
        mainWindow.titleVisibility = .hidden
        mainWindow.titlebarAppearsTransparent = true
        mainWindow.setContentSize(NSSize(width: 980, height: 670))
        mainWindow.styleMask = [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView]
        mainWindow.isReleasedWhenClosed = false
        mainWindow.appearance = NSAppearance(named: .darkAqua)
        mainWindow.backgroundColor = NSColor(calibratedRed: 0.035, green: 0.047, blue: 0.075, alpha: 1)
        mainWindow.center()
    }

    private func setupFloatingBanner() {
        let width: CGFloat = 420
        let height: CGFloat = 38
        let screenFrame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)

        bannerPanel = NSPanel(
            contentRect: NSRect(x: screenFrame.midX - width / 2, y: screenFrame.maxY - height - 8, width: width, height: height),
            styleMask: [.nonactivatingPanel, .borderless],
            backing: .buffered,
            defer: false
        )
        bannerPanel.level = .floating
        bannerPanel.isOpaque = false
        bannerPanel.backgroundColor = .clear
        bannerPanel.hasShadow = true
        bannerPanel.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle]
        bannerPanel.isMovableByWindowBackground = true

        let container = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: width, height: height))
        container.material = .hudWindow
        container.blendingMode = .behindWindow
        container.state = .active
        container.wantsLayer = true
        container.layer?.cornerRadius = 19
        container.layer?.borderWidth = 1
        container.layer?.borderColor = NSColor.white.withAlphaComponent(0.15).cgColor

        bannerDot = NSView(frame: NSRect(x: 14, y: 14, width: 10, height: 10))
        bannerDot.wantsLayer = true
        bannerDot.layer?.cornerRadius = 5
        bannerDot.layer?.backgroundColor = NSColor.systemOrange.cgColor

        bannerLabel = NSTextField(labelWithString: "Permissions required")
        bannerLabel.frame = NSRect(x: 32, y: 9, width: 205, height: 20)
        bannerLabel.font = NSFont.systemFont(ofSize: 12.5, weight: .semibold)
        bannerLabel.textColor = .white

        bannerToggleBtn = NSButton(title: "Setup", target: self, action: #selector(onToggleControl))
        bannerToggleBtn.frame = NSRect(x: 241, y: 6, width: 76, height: 26)
        bannerToggleBtn.bezelStyle = .rounded
        bannerToggleBtn.controlSize = .small

        let openBtn = NSButton(title: "Open", target: self, action: #selector(showMainWindow))
        openBtn.frame = NSRect(x: 321, y: 6, width: 42, height: 26)
        openBtn.bezelStyle = .rounded
        openBtn.controlSize = .small

        let quitBtn = NSButton(title: "Quit", target: self, action: #selector(onQuit))
        quitBtn.frame = NSRect(x: 367, y: 6, width: 44, height: 26)
        quitBtn.bezelStyle = .rounded
        quitBtn.controlSize = .small

        container.addSubview(bannerDot)
        container.addSubview(bannerLabel)
        container.addSubview(bannerToggleBtn)
        container.addSubview(openBtn)
        container.addSubview(quitBtn)

        bannerPanel.contentView = container
        bannerPanel.orderFrontRegardless()
    }

    private func setupMenuBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        statusItem.button?.title = ""
        statusItem.button?.image = makeCurvyMenuBarIcon(active: false)
        statusItem.button?.toolTip = "Steward"

        let menu = NSMenu()
        menu.addItem(NSMenuItem(title: "Open Steward", action: #selector(showMainWindow), keyEquivalent: "o"))
        menuToggleItem = NSMenuItem(title: "Permissions Required…", action: #selector(onToggleControl), keyEquivalent: "p")
        menu.addItem(menuToggleItem)
        menuTsItem = NSMenuItem(title: "Toggle Tailscale Private HTTPS", action: #selector(onToggleTailscale), keyEquivalent: "t")
        menu.addItem(menuTsItem)
        menuPairItem = NSMenuItem(title: "Copy Pairing Code", action: #selector(onCopyPairing), keyEquivalent: "")
        menu.addItem(menuPairItem)
        menu.addItem(NSMenuItem(title: "Check for Updates…", action: #selector(onCheckForUpdates), keyEquivalent: "u"))
        menu.addItem(NSMenuItem.separator())
        menu.addItem(NSMenuItem(title: "Quit Steward (Cut All Access)", action: #selector(onQuit), keyEquivalent: "q"))
        statusItem.menu = menu
    }

    private func syncBannerAndMenu() {
        let permsOk = store.allPermissionsGranted
        let state = store.control?.state ?? "paused"
        let human = store.control?.humanActive ?? false
        let isActive = permsOk && state == "active"

        statusItem.button?.image = makeCurvyMenuBarIcon(active: isActive)

        if store.showFloatingBanner {
            bannerPanel.orderFrontRegardless()
        } else {
            bannerPanel.orderOut(nil)
        }

        if !permsOk {
            bannerDot.layer?.backgroundColor = NSColor.systemOrange.cgColor
            bannerLabel.stringValue = "Steward needs permissions"
            bannerToggleBtn.title = "Grant"
            menuToggleItem.title = "Grant Permissions to Start…"
        } else if isActive && human {
            bannerDot.layer?.backgroundColor = NSColor.systemBlue.cgColor
            bannerLabel.stringValue = "Steward yielded (you are active)"
            bannerToggleBtn.title = "Hand Back"
            menuToggleItem.title = "Hand Back Control"
        } else if isActive {
            bannerDot.layer?.backgroundColor = NSColor.systemGreen.cgColor
            bannerLabel.stringValue = "Steward has control"
            bannerToggleBtn.title = "Pause"
            menuToggleItem.title = "Pause Steward (Read-Only)"
        } else {
            bannerDot.layer?.backgroundColor = NSColor.systemOrange.cgColor
            bannerLabel.stringValue = "Steward paused (read-only)"
            bannerToggleBtn.title = "Resume"
            menuToggleItem.title = "Resume Steward"
        }

        menuTsItem.title = store.tailscaleServeEnabled ? "✓ Tailscale HTTPS: ON" : "Tailscale HTTPS: OFF"
        if !store.pairingCode.isEmpty {
            menuPairItem.title = "Copy Pairing Code (\(store.pairingCode))"
        }
    }

    @objc func showMainWindow() {
        NSApp.activate(ignoringOtherApps: true)
        mainWindow.makeKeyAndOrderFront(nil)
    }

    @objc private func onToggleControl() {
        if !store.allPermissionsGranted {
            store.selectedTab = .permissions
            showMainWindow()
            return
        }
        store.toggleStewardActive()
    }

    @objc private func onToggleTailscale() {
        store.setTailscaleServe(enabled: !store.tailscaleServeEnabled)
    }

    @objc private func onCopyPairing() {
        if !store.pairingCode.isEmpty {
            store.copy(store.pairingCode, label: "pairing code")
        }
    }

    @objc private func onCheckForUpdates() {
#if canImport(Sparkle)
        NSApp.activate(ignoringOtherApps: true)
        updaterController.checkForUpdates(nil)
#else
        store.showToast("Sparkle updates available in release builds (npm run release)")
#endif
    }

    @objc private func onQuit() {
        store.shutdownAll()
    }
}

MainActor.assumeIsolated {
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    let delegate = StewardAppDelegate()
    app.delegate = delegate
    app.run()
}
