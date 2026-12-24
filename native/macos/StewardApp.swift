import AppKit
import ApplicationServices
import CoreGraphics
import CoreImage
import CoreImage.CIFilterBuiltins
import Foundation
import Network
import ServiceManagement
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
    let autoYieldOnHumanInput: Bool?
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

struct RemoteAccessConfigDTO: Codable {
    let mode: String?
    let allowCloudflareTunnel: Bool?
    let cloudflareHostname: String?
    let cloudflareTunnelId: String?
}

struct KeepAwakeConfigDTO: Codable {
    let enabled: Bool?
    let when: String?
    let allowLidClosed: Bool?
    let minBatteryPercent: Int?
    let releaseOnThermalSeriousLidClosed: Bool?
}

struct KeepAwakeStatusDTO: Codable {
    let enabled: Bool
    let when: String?
    let tunnelActive: Bool?
    let allowLidClosed: Bool
    let active: Bool
    let mode: String
    let idleAssertionActive: Bool
    let lidClosedAssertionActive: Bool
    let clamshellHelperInstalled: Bool
    let lidClosed: Bool?
    let thermalState: String
    let powerSource: String
    let batteryPercent: Double?
    let minBatteryPercent: Int
    let safetyReason: String?
    let safetyMessage: String?
    let lastError: String?
}

struct TunnelLatencyDTO: Codable, Equatable {
    let active: Bool
    let tunnelClients: Int
    let rttMs: Int?
    let networkMs: Int?
    let hostMs: Int?
    let status: String?
    let bottleneck: String?
    let measuredAt: String?

    var isDisplayable: Bool {
        active && tunnelClients > 0 && rttMs != nil && networkMs != nil && hostMs != nil
    }
}

struct SttConfigDTO: Codable {
    let enabled: Bool?
    let activeModelId: String?
    let autoDetectExternal: Bool?
    let removeFillerWords: Bool?
}

struct SttModelEntryDTO: Codable, Identifiable {
    let id: String
    let engine: String
    let name: String
    let description: String
    let languages: String
    let sizeLabel: String
    let recommended: Bool
    let state: String
    let installed: Bool
    let active: Bool
    let source: String?
    let sourceLabel: String?
    let localPath: String?
    let downloadProgress: Double?
    let downloadMessage: String?
    let error: String?
    let canDelete: Bool
}

struct SttStatusDTO: Codable {
    let supported: Bool
    let enabled: Bool
    let active: Bool
    let activeModelId: String?
    let activeModelName: String?
    let activeModelSource: String?
    let activeModelSourceLabel: String?
    let downloadingModelId: String?
    let downloadProgress: Double?
    let downloadMessage: String?
    let lastError: String?
    let removeFillerWords: Bool?
    let models: [SttModelEntryDTO]
}

struct StewardConfigDTO: Codable {
    let port: Int
    let startupState: String
    let autoYieldOnHumanInput: Bool?
    let vncPort: Int
    let vncPassword: String?
    let claude: ClaudeConfigDTO
    let guardian: GuardianConfigDTO
    let remoteAccess: RemoteAccessConfigDTO?
    let keepAwake: KeepAwakeConfigDTO?
    let stt: SttConfigDTO?
}

struct DashboardResponseDTO: Codable {
    let control: ControlStatusDTO
    let keepAwake: KeepAwakeStatusDTO?
    let tunnelLatency: TunnelLatencyDTO?
    let stt: SttStatusDTO?
    let health: HostHealthDTO
    let windows: [WindowEntryDTO]
    let paired: Bool
    let hasPasskey: Bool
    let pairingCode: String
    let audit: [AuditEntryDTO]
    let config: StewardConfigDTO
}

struct ToastItem: Equatable, Identifiable {
    let id: UUID
    let message: String

    init(id: UUID = UUID(), message: String) {
        self.id = id
        self.message = message
    }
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
    ModelOption(id: "opus", label: "Claude Opus", subtitle: "Default · Most capable"),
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
    @Published var keepAwake: KeepAwakeStatusDTO?
    @Published var tunnelLatency: TunnelLatencyDTO?
    @Published var stt: SttStatusDTO?
    @Published var sttBusy: Bool = false
    @Published var health: HostHealthDTO?
    @Published var windows: [WindowEntryDTO] = []
    @Published var audit: [AuditEntryDTO] = []
    @Published var paired: Bool = false
    @Published var hasPasskey: Bool = false
    @Published var pairingCode: String = ""
    @Published var hostRunning: Bool = false
    @Published var watchdogRunning: Bool = false

    // Cloudflare Tunnel state (works from anywhere — no phone VPN required)
    @Published var cloudflareBin: String?
    @Published var cloudflareSubMode: String = "quick" // "quick" | "named"
    @Published var showCustomDomainSetup: Bool = false
    @Published var cloudflareToken: String = ""
    @Published var cloudflareHostname: String = ""
    @Published var cloudflareQuickUrl: String?
    @Published var cloudflareRunning: Bool = false
    @Published var cloudflareConnected: Bool = false
    @Published var cloudflareBusy: Bool = false
    @Published var cloudflareMessage: String?

    // Permissions & Claude CLI health
    @Published var axGranted: Bool = false
    @Published var screenGranted: Bool = false
    @Published var fullDiskGranted: Bool = false
    @Published var sleepGuardInstalled: Bool = false
    @Published var sleepGuardBusy: Bool = false
    @Published var launchAtLoginEnabled: Bool = false
    @Published var launchAtLoginRequiresApproval: Bool = false
    @Published var launchAtLoginStatusText: String = "Off"
    @Published var vncReachable: Bool = false
    @Published var claudeVersion: String = "Checking…"
    @Published var claudeHealthy: Bool = true
    @Published var claudeIssueReason: String?
    @Published var codexReady: Bool = false

    // Editable Settings form (Anthropic Claude CLI only — default Opus 5.5)
    @Published var cfgModel: String = "opus"
    @Published var cfgStartupState: String = "paused"
    @Published var cfgKeepAwakeEnabled: Bool = true
    @Published var cfgKeepAwakeWhen: String = "tunnel"
    @Published var cfgKeepAwakeAllowLidClosed: Bool = true
    @Published var cfgKeepAwakeMinBatteryPct: String = "10"
    @Published var cfgKeepAwakeThermalLidClosed: Bool = true
    @Published var cfgSttEnabled: Bool = true
    @Published var cfgSttAutoDetect: Bool = true
    @Published var cfgSttRemoveFillerWords: Bool = true
    @Published var cfgWatchPct: String = "15"
    @Published var cfgWarnPct: String = "8"
    @Published var cfgActPct: String = "5"
    @Published var cfgProtectPct: String = "3"
    @Published var cfgVncPassword: String = ""
    @Published var settingsLoaded: Bool = false

    // Logs & UI feedback
    @Published var hostLogTail: String = ""
    @Published var watchdogLogTail: String = ""
    @Published var toast: ToastItem?

    private static let toastAutoDismissDuration: TimeInterval = 3.5
    private var toastDismissWorkItem: DispatchWorkItem?
    private var toastDeadline: Date?
    private var toastRemainingInterval: TimeInterval?

    var baseUrl: String = "http://127.0.0.1:8443"
    var port: Int = 8443
    let isDevBuild: Bool = (Bundle.main.bundleIdentifier ?? "").hasSuffix(".dev")
    var internalToken: String = ""
    var runtimeRoot: String = ""
    var hostEntryRelPath: String = "host.mjs"
    var watchdogEntryRelPath: String = "watchdog.mjs"
    var helperBinPath: String = ""
    var sleepGuardBinPath: String = ""
    var streamBinPath: String = ""
    var sttBinPath: String = ""
    var stewardHome: String = ""
    var nodeBin: String = "/opt/homebrew/bin/node"

    private var hostProcess: Process?
    private var watchdogProcess: Process?
    private var cloudflareProcess: Process?
    private var hasAttemptedTunnelAutoConnect = false
    private var cloudflareUserStopped = false
    private var cloudflareAutoReconnectAttempts = 0
    private var cloudflareReconnectWorkItem: DispatchWorkItem?
    private var cloudflareInvalidToken = false
    private var lastPersistedCloudflareHostname: String = ""
    private var hasUserEditedCloudflareHostname: Bool = false
    private var cloudflareHostnameSaveWorkItem: DispatchWorkItem?
    private var isQuitting = false
    private var pollTimer: Timer?
    private var permTimer: Timer?
    private var tsTimer: Timer?
    private var activeObserver: NSObjectProtocol?
    private var wakeObservers: [NSObjectProtocol] = []
    private var claudeAlertCutoff: Date = Date()
    private static let isoFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static let isoFormatterPlain = ISO8601DateFormatter()
    var onBannerSync: (() -> Void)?
    var onCheckForUpdates: (() -> Void)?
    var appVersionDisplay: String {
        let short = (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "1.0.0"
        let build = (Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String) ?? "1"
        return "v\(short) (\(build))"
    }

    var allPermissionsGranted: Bool { axGranted && screenGranted }

    var hasNamedTunnelCredentials: Bool {
        !cloudflareToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        !cloudflareHostname.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var activeCloudflareUrl: String? {
        if cloudflareSubMode == "quick" {
            return cloudflareQuickUrl
        }
        let trimmed = cloudflareHostname.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if trimmed.hasPrefix("http://") || trimmed.hasPrefix("https://") {
            return trimmed.hasSuffix("/") ? String(trimmed.dropLast()) : trimmed
        }
        return "https://\(trimmed)"
    }

    init() {
        resolvePaths()
        ensureInternalToken()
        findCloudflaredBinary()
        loadSavedCloudflareConfig()
    }

    func start() {
        let launchArgs = ProcessInfo.processInfo.arguments
        if launchArgs.contains("--enable-launch-at-login") {
            setLaunchAtLogin(true, silent: false)
        } else if launchArgs.contains("--disable-launch-at-login") {
            setLaunchAtLogin(false, silent: false)
        } else {
            refreshLaunchAtLoginStatus()
        }
        refreshPermissionsAndTools()
        startChildProcesses()
        pollDashboard()

        pollTimer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.pollDashboard()
                self?.refreshLogsIfNeeded()
            }
        }
        // Fast 1s automatic permission watcher so granting Accessibility/Screen Recording updates immediately
        permTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.checkPermissionsLive()
            }
        }
        tsTimer = Timer.scheduledTimer(withTimeInterval: 8.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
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
            }
        }

        // Re-assert display/idle/clamshell keep-awake immediately after waking from sleep or display wake
        let wsCenter = NSWorkspace.shared.notificationCenter
        let wakeNames: [Notification.Name] = [
            NSWorkspace.didWakeNotification,
            NSWorkspace.screensDidWakeNotification,
            NSWorkspace.sessionDidBecomeActiveNotification,
        ]
        wakeObservers = wakeNames.map { name in
            wsCenter.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in
                    self?.postInternal("/internal/keep-awake/reassert", body: ["reason": "system_wake"])
                }
            }
        }
    }

    func shutdownAll() {
        flushPendingCloudflareHostnameToDisk()
        isQuitting = true
        pollTimer?.invalidate()
        permTimer?.invalidate()
        tsTimer?.invalidate()
        if let obs = activeObserver { NotificationCenter.default.removeObserver(obs) }
        for obs in wakeObservers { NSWorkspace.shared.notificationCenter.removeObserver(obs) }
        wakeObservers.removeAll()
        postInternal("/internal/control/quit")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { [weak self] in
            self?.stopChildProcesses()
            NSApp.terminate(nil)
        }
    }

    func stopChildProcesses() {
        flushPendingCloudflareHostnameToDisk()
        cloudflareReconnectWorkItem?.cancel()
        cloudflareReconnectWorkItem = nil
        for p in [hostProcess, watchdogProcess, cloudflareProcess] {
            if let proc = p, proc.isRunning {
                proc.terminate()
            }
        }
        hostProcess = nil
        watchdogProcess = nil
        cloudflareProcess = nil
        hostRunning = false
        watchdogRunning = false
        cloudflareRunning = false
        cloudflareConnected = false
    }

    func showToast(_ msg: String) {
        let item = ToastItem(message: msg)
        withAnimation(.easeOut(duration: 0.2)) {
            toast = item
        }
        scheduleToastAutoDismiss(after: Self.toastAutoDismissDuration, for: item.id)
    }

    func dismissToast(id: UUID? = nil) {
        if let id = id, toast?.id != id { return }
        toastDismissWorkItem?.cancel()
        toastDismissWorkItem = nil
        toastDeadline = nil
        toastRemainingInterval = nil
        withAnimation(.easeOut(duration: 0.16)) {
            toast = nil
        }
    }

    func pauseToastAutoDismiss(for id: UUID) {
        guard toast?.id == id else { return }
        toastDismissWorkItem?.cancel()
        toastDismissWorkItem = nil
        if let deadline = toastDeadline {
            toastRemainingInterval = max(0.6, deadline.timeIntervalSinceNow)
        }
        toastDeadline = nil
    }

    func resumeToastAutoDismiss(for id: UUID) {
        guard toast?.id == id else { return }
        let remaining = toastRemainingInterval ?? Self.toastAutoDismissDuration
        toastRemainingInterval = nil
        scheduleToastAutoDismiss(after: remaining, for: id)
    }

    private func scheduleToastAutoDismiss(after interval: TimeInterval, for id: UUID) {
        toastDismissWorkItem?.cancel()
        toastDeadline = Date().addingTimeInterval(interval)
        let work = DispatchWorkItem { [weak self] in
            Task { @MainActor in
                self?.dismissToast(id: id)
            }
        }
        toastDismissWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + interval, execute: work)
    }

    private func resolvePaths() {
        let env = ProcessInfo.processInfo.environment
        let fm = FileManager.default
        let defaultHome = isDevBuild ? (NSHomeDirectory() + "/.steward-dev") : (NSHomeDirectory() + "/.steward")
        self.stewardHome = env["STEWARD_HOME"] ?? defaultHome
        if isDevBuild {
            self.port = 8444
            self.baseUrl = "http://127.0.0.1:8444"
            try? fm.createDirectory(atPath: stewardHome, withIntermediateDirectories: true)
            let devCfg = stewardHome + "/config.json"
            if !fm.fileExists(atPath: devCfg) {
                try? Data("{\"port\": 8444}\n".utf8).write(to: URL(fileURLWithPath: devCfg))
            }
        }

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

        // Prefer bundled steward-helper & steward-stream binaries inside Steward.app/Contents/MacOS/
        if let execDir = Bundle.main.executableURL?.deletingLastPathComponent().path,
           fm.isExecutableFile(atPath: execDir + "/steward-helper") {
            self.helperBinPath = execDir + "/steward-helper"
        } else {
            self.helperBinPath = runtimeRoot + "/native/macos/bin/steward-helper"
        }
        if let execDir = Bundle.main.executableURL?.deletingLastPathComponent().path,
           fm.isExecutableFile(atPath: execDir + "/steward-sleep-guard") {
            self.sleepGuardBinPath = execDir + "/steward-sleep-guard"
        } else {
            self.sleepGuardBinPath = runtimeRoot + "/native/macos/bin/steward-sleep-guard"
        }
        if let execDir = Bundle.main.executableURL?.deletingLastPathComponent().path,
           fm.isExecutableFile(atPath: execDir + "/steward-stream") {
            self.streamBinPath = execDir + "/steward-stream"
        } else {
            self.streamBinPath = runtimeRoot + "/native/macos/bin/steward-stream"
        }
        if let execDir = Bundle.main.executableURL?.deletingLastPathComponent().path,
           fm.isExecutableFile(atPath: execDir + "/steward-stt") {
            self.sttBinPath = execDir + "/steward-stt"
        } else {
            self.sttBinPath = runtimeRoot + "/native/macos/bin/steward-stt"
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
        env["STEWARD_STREAM_BIN"] = streamBinPath
        env["STEWARD_STT_BIN"] = sttBinPath
        env["STEWARD_INTERNAL_TOKEN"] = internalToken
        env["STEWARD_LOCAL_URL"] = baseUrl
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
        let startedAt = Date()
        let p = launchNode(scriptRelPath: hostEntryRelPath, logFileName: "host.log") { [weak self] code in
            guard let self = self, !self.isQuitting else { return }
            self.hostRunning = false
            self.tunnelLatency = nil
            // Only treat exit 0 as an intentional remote Quit if the host actually ran (> 2s).
            if code == 0 && Date().timeIntervalSince(startedAt) > 2.0 {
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
                let prevKaMode = self.keepAwake?.mode
                self.control = decoded.control
                self.keepAwake = decoded.keepAwake
                self.tunnelLatency = decoded.tunnelLatency
                if let sttStatus = decoded.stt {
                    self.stt = sttStatus
                }
                if let ka = decoded.keepAwake {
                    self.sleepGuardInstalled = ka.clamshellHelperInstalled
                    if (ka.tunnelActive ?? false) != self.cloudflareRunning {
                        self.syncTunnelStateToHost()
                    }
                    if prevKaMode != "safety_released" && ka.mode == "safety_released", let msg = ka.safetyMessage {
                        self.showToast(msg)
                    }
                }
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

                // Detect ONLY new AI CLI runtime errors (after app launch or last Re-check)
                if let latestAi = decoded.audit.first(where: { $0.action == "claude_cli_request" }) {
                    let entryDate = Self.isoFormatter.date(from: latestAi.timestamp)
                        ?? Self.isoFormatterPlain.date(from: latestAi.timestamp)
                    if let entryDate, entryDate > self.claudeAlertCutoff {
                        if latestAi.outcome == "error" && !self.codexReady {
                            var clean = latestAi.summary.trimmingCharacters(in: .whitespacesAndNewlines)
                            while clean.hasPrefix("Error:") {
                                clean = String(clean.dropFirst("Error:".count)).trimmingCharacters(in: .whitespacesAndNewlines)
                            }
                            self.claudeHealthy = false
                            self.claudeIssueReason = "AI CLI error: \(clean). Check that Claude Code or Codex CLI is signed in."
                        } else if latestAi.outcome == "ok" && !self.claudeHealthy {
                            self.claudeHealthy = true
                            self.claudeIssueReason = nil
                        }
                    }
                }

                if !self.settingsLoaded {
                    self.cfgModel = decoded.config.claude.model
                    self.cfgStartupState = decoded.config.startupState
                    if let kaCfg = decoded.config.keepAwake {
                        self.cfgKeepAwakeEnabled = kaCfg.enabled ?? true
                        self.cfgKeepAwakeWhen = kaCfg.when ?? "tunnel"
                        self.cfgKeepAwakeAllowLidClosed = kaCfg.allowLidClosed ?? true
                        self.cfgKeepAwakeMinBatteryPct = String(kaCfg.minBatteryPercent ?? 10)
                        self.cfgKeepAwakeThermalLidClosed = kaCfg.releaseOnThermalSeriousLidClosed ?? true
                    }
                    if let sttCfg = decoded.config.stt {
                        self.cfgSttEnabled = sttCfg.enabled ?? true
                        self.cfgSttAutoDetect = sttCfg.autoDetectExternal ?? true
                        self.cfgSttRemoveFillerWords = sttCfg.removeFillerWords ?? true
                    }
                    self.cfgWatchPct = String(Int(decoded.config.guardian.watchFreePercent))
                    self.cfgWarnPct = String(Int(decoded.config.guardian.warnFreePercent))
                    self.cfgActPct = String(Int(decoded.config.guardian.actFreePercent))
                    self.cfgProtectPct = String(Int(decoded.config.guardian.protectFreePercent))
                    self.cfgVncPassword = decoded.config.vncPassword ?? ""
                    var shouldAutoConnectNamedTunnel = false
                    if let ra = decoded.config.remoteAccess {
                        let remoteHost = (ra.cloudflareHostname ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                        let localHost = self.cloudflareHostname.trimmingCharacters(in: .whitespacesAndNewlines)
                        if self.hasUserEditedCloudflareHostname || (!localHost.isEmpty && localHost != remoteHost) {
                            self.postInternal("/internal/config", method: "PATCH", body: [
                                "remoteAccess": [
                                    "cloudflareHostname": localHost,
                                ]
                            ])
                        } else if localHost.isEmpty && !remoteHost.isEmpty {
                            self.cloudflareHostname = remoteHost
                            self.lastPersistedCloudflareHostname = remoteHost
                            self.saveCloudflareHostnameFile(remoteHost)
                        }
                        if ra.mode == "cloudflare_named" && !self.cloudflareToken.isEmpty {
                            self.cloudflareSubMode = "named"
                            self.showCustomDomainSetup = true
                            if ra.allowCloudflareTunnel == true {
                                shouldAutoConnectNamedTunnel = true
                            }
                        } else {
                            self.cloudflareSubMode = "quick"
                        }
                    }
                    self.settingsLoaded = true
                    if shouldAutoConnectNamedTunnel &&
                       !self.hasAttemptedTunnelAutoConnect &&
                       !self.cloudflareRunning &&
                       self.cloudflareBin != nil &&
                       self.hasNamedTunnelCredentials {
                        self.hasAttemptedTunnelAutoConnect = true
                        self.setCloudflareTunnel(enabled: true)
                    }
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
        let isActing = control?.state == "active"
        setStewardActive(!isActing)
    }

    func refreshWindowsNow() {
        postInternal("/internal/windows/refresh") { self.showToast("Refreshed windows & outputs") }
    }

    func rotatePairingCode() {
        postInternal("/internal/auth/rotate-pairing") { self.showToast("Generated new 6-digit code") }
    }

    func saveSettings() {
        let watch = Double(cfgWatchPct) ?? 15
        let warn = Double(cfgWarnPct) ?? 8
        let act = Double(cfgActPct) ?? 5
        let protect = Double(cfgProtectPct) ?? 3
        let minBatt = max(5, min(50, Int(cfgKeepAwakeMinBatteryPct) ?? 10))

        var payload: [String: Any] = [
            "startupState": cfgStartupState,
            "keepAwake": [
                "enabled": cfgKeepAwakeEnabled,
                "when": cfgKeepAwakeWhen,
                "allowLidClosed": cfgKeepAwakeAllowLidClosed,
                "minBatteryPercent": minBatt,
                "releaseOnThermalSeriousLidClosed": cfgKeepAwakeThermalLidClosed,
            ],
            "stt": [
                "enabled": cfgSttEnabled,
                "autoDetectExternal": cfgSttAutoDetect,
                "removeFillerWords": cfgSttRemoveFillerWords,
            ],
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

    func scanSttModels() {
        sttBusy = true
        postInternal("/internal/stt/scan") {
            self.sttBusy = false
            if let active = self.stt?.activeModelName, self.stt?.active == true {
                self.showToast("Voice-to-Text active (\(active))")
            } else {
                self.showToast("Scanned local speech models")
            }
        }
    }

    func downloadSttModel(_ modelId: String) {
        postInternal("/internal/stt/download", body: ["modelId": modelId]) {
            self.showToast("Downloading speech model…")
        }
    }

    func cancelSttDownload() {
        postInternal("/internal/stt/cancel") {
            self.showToast("Download cancelled")
        }
    }

    func activateSttModel(_ modelId: String) {
        postInternal("/internal/stt/activate", body: ["modelId": modelId]) {
            self.cfgSttEnabled = true
            self.showToast("Voice-to-Text model activated")
        }
    }

    func deleteSttModel(_ modelId: String) {
        postInternal("/internal/stt/models/\(modelId)", method: "DELETE") {
            self.showToast("Deleted speech model")
        }
    }

    func setSttEnabled(_ enabled: Bool) {
        cfgSttEnabled = enabled
        postInternal("/internal/config", method: "PATCH", body: ["stt": ["enabled": enabled]]) {
            self.showToast(enabled ? "Voice-to-Text enabled" : "Voice-to-Text hidden on mobile")
        }
    }

    func setSttAutoDetect(_ autoDetect: Bool) {
        cfgSttAutoDetect = autoDetect
        postInternal("/internal/config", method: "PATCH", body: ["stt": ["autoDetectExternal": autoDetect]]) {
            self.showToast(autoDetect ? "Scanning Hex & other apps for models" : "External app model reuse turned off")
        }
    }

    func setSttRemoveFillerWords(_ remove: Bool) {
        cfgSttRemoveFillerWords = remove
        postInternal("/internal/config", method: "PATCH", body: ["stt": ["removeFillerWords": remove]]) {
            self.showToast(remove ? "Removing spoken pauses (um, uh, ah…)" : "Keeping raw spoken pauses")
        }
    }

    // MARK: - CLI Helper & Cloudflare Tunnel Controller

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

    private func findCloudflaredBinary() {
        for path in [
            "/opt/homebrew/bin/cloudflared",
            "/usr/local/bin/cloudflared",
            "/usr/bin/cloudflared",
        ] {
            if FileManager.default.isExecutableFile(atPath: path) {
                self.cloudflareBin = path
                return
            }
        }
        self.cloudflareBin = nil
    }

    private func loadSavedCloudflareConfig() {
        let fm = FileManager.default
        let tokenPath = stewardHome + "/.cloudflare-token"
        if let raw = try? String(contentsOfFile: tokenPath, encoding: .utf8) {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                self.cloudflareToken = trimmed
            }
        }

        let cfgPath = stewardHome + "/config.json"
        let hostnamePath = stewardHome + "/.cloudflare-hostname"
        var cfgHost: String?
        var savedMode: String?
        if let data = fm.contents(atPath: cfgPath),
           let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let ra = json["remoteAccess"] as? [String: Any] {
            if let host = ra["cloudflareHostname"] as? String {
                cfgHost = host.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if let mode = ra["mode"] as? String {
                savedMode = mode
            }
        }

        var fileHost: String?
        if fm.fileExists(atPath: hostnamePath),
           let rawHost = try? String(contentsOfFile: hostnamePath, encoding: .utf8) {
            fileHost = rawHost.trimmingCharacters(in: .whitespacesAndNewlines)
        }

        let resolvedHost: String
        if let fHost = fileHost {
            if let cHost = cfgHost, !cHost.isEmpty {
                let fileMod = (try? fm.attributesOfItem(atPath: hostnamePath)[.modificationDate] as? Date) ?? .distantPast
                let cfgMod = (try? fm.attributesOfItem(atPath: cfgPath)[.modificationDate] as? Date) ?? .distantPast
                resolvedHost = fileMod >= cfgMod ? fHost : cHost
            } else {
                resolvedHost = fHost
            }
        } else {
            resolvedHost = cfgHost ?? ""
        }

        self.cloudflareHostname = resolvedHost
        self.lastPersistedCloudflareHostname = resolvedHost

        if savedMode == "cloudflare_named" && !self.cloudflareToken.isEmpty {
            self.cloudflareSubMode = "named"
            self.showCustomDomainSetup = true
        } else if savedMode == nil && !self.cloudflareToken.isEmpty {
            self.cloudflareSubMode = "named"
            self.showCustomDomainSetup = true
        } else if savedMode == "cloudflare_quick" {
            self.cloudflareSubMode = "quick"
            if !self.cloudflareToken.isEmpty || !resolvedHost.isEmpty {
                self.showCustomDomainSetup = true
            }
        } else if !resolvedHost.isEmpty {
            self.showCustomDomainSetup = true
        }
    }

    private func saveCloudflareHostnameFile(_ hostname: String) {
        let path = stewardHome + "/.cloudflare-hostname"
        FileManager.default.createFile(
            atPath: path,
            contents: Data((hostname + "\n").utf8),
            attributes: [.posixPermissions: 0o600]
        )
    }

    func handleCloudflareHostnameEdited(_ value: String) {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed != lastPersistedCloudflareHostname else { return }
        hasUserEditedCloudflareHostname = true
        cloudflareHostnameSaveWorkItem?.cancel()
        let work = DispatchWorkItem { [weak self] in
            Task { @MainActor [weak self] in
                self?.persistCloudflareHostname()
            }
        }
        cloudflareHostnameSaveWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35, execute: work)
    }

    func persistCloudflareHostname() {
        cloudflareHostnameSaveWorkItem?.cancel()
        cloudflareHostnameSaveWorkItem = nil
        let trimmed = cloudflareHostname.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed != lastPersistedCloudflareHostname else { return }
        lastPersistedCloudflareHostname = trimmed
        saveCloudflareHostnameFile(trimmed)
        if hostRunning {
            postInternal("/internal/config", method: "PATCH", body: [
                "remoteAccess": [
                    "cloudflareHostname": trimmed,
                ]
            ])
        }
    }

    private func flushPendingCloudflareHostnameToDisk() {
        let trimmed = cloudflareHostname.trimmingCharacters(in: .whitespacesAndNewlines)
        guard cloudflareHostnameSaveWorkItem != nil || trimmed != lastPersistedCloudflareHostname else { return }
        cloudflareHostnameSaveWorkItem?.cancel()
        cloudflareHostnameSaveWorkItem = nil
        lastPersistedCloudflareHostname = trimmed
        saveCloudflareHostnameFile(trimmed)
    }

    private func saveCloudflareToken(_ token: String) {
        let path = stewardHome + "/.cloudflare-token"
        FileManager.default.createFile(
            atPath: path,
            contents: Data((token + "\n").utf8),
            attributes: [.posixPermissions: 0o600]
        )
    }

    /// Extracts the raw JWT tunnel token even if the user pasted the full `cloudflared service install <TOKEN>` command.
    private static func extractCloudflareToken(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let parts = trimmed.components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }
        if let jwt = parts.first(where: { $0.hasPrefix("eyJ") && $0.count > 40 }) {
            return jwt
        }
        return parts.last ?? trimmed
    }

    func setCloudflareTunnel(enabled: Bool) {
        if !enabled {
            stopCloudflareTunnel()
            return
        }
        guard let bin = cloudflareBin else {
            cloudflareMessage = "cloudflared is not installed. Run: brew install cloudflared"
            return
        }

        // Stop any existing cloudflared process cleanly first
        cloudflareReconnectWorkItem?.cancel()
        cloudflareReconnectWorkItem = nil
        cloudflareUserStopped = false
        cloudflareInvalidToken = false
        if let proc = cloudflareProcess, proc.isRunning {
            proc.terminate()
        }
        cloudflareProcess = nil
        cloudflareQuickUrl = nil
        cloudflareConnected = false
        cloudflareMessage = nil
        cloudflareBusy = true

        var args: [String]
        let remoteMode: String
        if cloudflareSubMode == "named" {
            let token = Self.extractCloudflareToken(cloudflareToken)
            if token.isEmpty || token.count < 30 {
                cloudflareBusy = false
                cloudflareMessage = "Paste the Tunnel Token (starts with eyJ…) from Cloudflare Zero Trust → Tunnels → Configure."
                return
            }
            cloudflareToken = token
            saveCloudflareToken(token)
            args = ["tunnel", "--no-autoupdate", "run", "--token", token]
            remoteMode = "cloudflare_named"
        } else {
            args = ["tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:\(port)"]
            remoteMode = "cloudflare_quick"
        }

        // Allow local loopback cloudflared proxy traffic on Steward host daemon
        let trimmedHostname = cloudflareHostname.trimmingCharacters(in: .whitespacesAndNewlines)
        cloudflareHostnameSaveWorkItem?.cancel()
        cloudflareHostnameSaveWorkItem = nil
        lastPersistedCloudflareHostname = trimmedHostname
        saveCloudflareHostnameFile(trimmedHostname)
        postInternal("/internal/config", method: "PATCH", body: [
            "remoteAccess": [
                "mode": remoteMode,
                "allowCloudflareTunnel": true,
                "cloudflareHostname": trimmedHostname,
            ]
        ])

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: bin)
        proc.arguments = args
        let errPipe = Pipe()
        let outPipe = Pipe()
        proc.standardError = errPipe
        proc.standardOutput = outPipe

        let handleChunk: @Sendable (Data) -> Void = { [weak self] data in
            guard let chunk = String(data: data, encoding: .utf8), !chunk.isEmpty else { return }
            Task { @MainActor [weak self] in
                guard let self = self else { return }
                if let range = chunk.range(of: #"https://[a-z0-9-]+\.trycloudflare\.com"#, options: .regularExpression) {
                    let url = String(chunk[range])
                    if self.cloudflareQuickUrl != url {
                        self.cloudflareQuickUrl = url
                        self.cloudflareMessage = nil
                        self.waitForQuickTunnelReachable(url)
                    }
                }
                if chunk.contains("Registered tunnel connection") {
                    if self.cloudflareSubMode == "named" {
                        let wasConnected = self.cloudflareConnected
                        self.cloudflareConnected = true
                        self.cloudflareBusy = false
                        self.cloudflareMessage = nil
                        self.cloudflareAutoReconnectAttempts = 0
                        if !wasConnected {
                            self.showToast("Cloudflare Named Tunnel connected!")
                        }
                    }
                }
                if chunk.localizedCaseInsensitiveContains("invalid tunnel token") ||
                   chunk.localizedCaseInsensitiveContains("unauthorized") ||
                   chunk.localizedCaseInsensitiveContains("failed to parse token") {
                    self.cloudflareInvalidToken = true
                    self.cloudflareBusy = false
                    self.cloudflareMessage = "Invalid Tunnel Token — copy the token (starts with eyJ…) from Cloudflare Zero Trust → Tunnels."
                }
            }
        }
        errPipe.fileHandleForReading.readabilityHandler = { fh in
            let data = fh.availableData
            if !data.isEmpty { handleChunk(data) }
        }
        outPipe.fileHandleForReading.readabilityHandler = { fh in
            let data = fh.availableData
            if !data.isEmpty { handleChunk(data) }
        }

        proc.terminationHandler = { [weak self] p in
            errPipe.fileHandleForReading.readabilityHandler = nil
            outPipe.fileHandleForReading.readabilityHandler = nil
            Task { @MainActor [weak self] in
                guard let self = self else { return }
                if self.cloudflareProcess === p {
                    self.cloudflareProcess = nil
                    self.cloudflareRunning = false
                    self.cloudflareConnected = false
                    self.tunnelLatency = nil
                    self.cloudflareBusy = false
                    self.syncTunnelStateToHost()
                    if self.cloudflareSubMode == "named" &&
                       !self.cloudflareUserStopped &&
                       !self.isQuitting &&
                       !self.cloudflareInvalidToken &&
                       self.hasNamedTunnelCredentials &&
                       self.cloudflareAutoReconnectAttempts < 6 {
                        self.cloudflareAutoReconnectAttempts += 1
                        let delay = min(30.0, 5.0 * Double(self.cloudflareAutoReconnectAttempts))
                        self.cloudflareMessage = "Cloudflare Tunnel disconnected — retrying in \(Int(delay))s…"
                        let work = DispatchWorkItem { [weak self] in
                            Task { @MainActor [weak self] in
                                guard let self = self,
                                      !self.isQuitting,
                                      !self.cloudflareUserStopped,
                                      !self.cloudflareRunning,
                                      self.cloudflareSubMode == "named",
                                      self.hasNamedTunnelCredentials else { return }
                                self.setCloudflareTunnel(enabled: true)
                            }
                        }
                        self.cloudflareReconnectWorkItem?.cancel()
                        self.cloudflareReconnectWorkItem = work
                        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
                    } else if p.terminationStatus != 0 && self.cloudflareMessage == nil && !self.isQuitting {
                        self.cloudflareMessage = "cloudflared exited (code \(p.terminationStatus)). Check your Tunnel Token or network."
                    }
                }
            }
        }

        do {
            try proc.run()
            cloudflareProcess = proc
            cloudflareRunning = true
            syncTunnelStateToHost()
        } catch {
            cloudflareBusy = false
            cloudflareMessage = "Failed to start cloudflared: \(error.localizedDescription)"
        }
    }

    private func syncTunnelStateToHost() {
        postInternal("/internal/keep-awake/tunnel", body: ["active": cloudflareRunning])
    }

    /// Polls the brand-new trycloudflare.com URL until Cloudflare DNS propagates and returns HTTP 200.
    private func waitForQuickTunnelReachable(_ urlStr: String) {
        guard let url = URL(string: urlStr) else { return }
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let cfg = URLSessionConfiguration.ephemeral
            cfg.timeoutIntervalForRequest = 3.0
            let session = URLSession(configuration: cfg)
            for attempt in 0..<15 {
                let sem = DispatchSemaphore(value: 0)
                var ok = false
                var req = URLRequest(url: url)
                req.httpMethod = "HEAD"
                session.dataTask(with: req) { _, resp, _ in
                    if let http = resp as? HTTPURLResponse, (200...399).contains(http.statusCode) {
                        ok = true
                    }
                    sem.signal()
                }.resume()
                _ = sem.wait(timeout: .now() + 3.5)
                if ok {
                    Task { @MainActor [weak self] in
                        guard let self = self, self.cloudflareRunning, self.cloudflareQuickUrl == urlStr else { return }
                        self.cloudflareConnected = true
                        self.cloudflareBusy = false
                        self.cloudflareMessage = nil
                        self.showToast("Cloudflare link is ready!")
                    }
                    return
                }
                if attempt < 14 {
                    Thread.sleep(forTimeInterval: 1.2)
                }
            }
            Task { @MainActor [weak self] in
                guard let self = self, self.cloudflareRunning, self.cloudflareQuickUrl == urlStr else { return }
                self.cloudflareConnected = true
                self.cloudflareBusy = false
            }
        }
    }

    func stopCloudflareTunnel() {
        cloudflareUserStopped = true
        cloudflareAutoReconnectAttempts = 0
        cloudflareReconnectWorkItem?.cancel()
        cloudflareReconnectWorkItem = nil
        if let proc = cloudflareProcess, proc.isRunning {
            proc.terminate()
        }
        cloudflareProcess = nil
        cloudflareRunning = false
        cloudflareConnected = false
        tunnelLatency = nil
        cloudflareBusy = false
        cloudflareQuickUrl = nil
        cloudflareMessage = nil
        syncTunnelStateToHost()
        postInternal("/internal/config", method: "PATCH", body: [
            "remoteAccess": [
                "allowCloudflareTunnel": false,
            ]
        ])
        showToast("Cloudflare Tunnel stopped")
    }

    // MARK: - Launch at Login (macOS SMAppService)

    func refreshLaunchAtLoginStatus() {
        let status = SMAppService.mainApp.status
        switch status {
        case .enabled:
            launchAtLoginEnabled = true
            launchAtLoginRequiresApproval = false
            launchAtLoginStatusText = "Enabled"
        case .requiresApproval:
            launchAtLoginEnabled = true
            launchAtLoginRequiresApproval = true
            launchAtLoginStatusText = "Requires approval"
        case .notRegistered:
            launchAtLoginEnabled = false
            launchAtLoginRequiresApproval = false
            launchAtLoginStatusText = "Off"
        case .notFound:
            launchAtLoginEnabled = false
            launchAtLoginRequiresApproval = false
            launchAtLoginStatusText = "Unavailable"
        @unknown default:
            launchAtLoginEnabled = false
            launchAtLoginRequiresApproval = false
            launchAtLoginStatusText = "Unknown"
        }
        UserDefaults.standard.set(launchAtLoginStatusText, forKey: "steward.lastLaunchAtLoginStatus")
    }

    func setLaunchAtLogin(_ enabled: Bool, silent: Bool = false) {
        do {
            if enabled {
                if SMAppService.mainApp.status != .enabled {
                    try SMAppService.mainApp.register()
                }
            } else {
                let current = SMAppService.mainApp.status
                if current == .enabled || current == .requiresApproval {
                    try SMAppService.mainApp.unregister()
                }
            }
            refreshLaunchAtLoginStatus()
            onBannerSync?()
            if !silent {
                if enabled && launchAtLoginRequiresApproval {
                    showToast("Approve Steward in System Settings → Login Items")
                } else if enabled {
                    showToast("Steward will launch automatically at login")
                } else {
                    showToast("Removed Steward from Login Items")
                }
            }
        } catch {
            refreshLaunchAtLoginStatus()
            onBannerSync?()
            if !silent {
                showToast("Login item update failed: \(error.localizedDescription)")
            }
        }
    }

    func openLoginItemsSettings() {
        SMAppService.openSystemSettingsLoginItems()
    }

    // MARK: - Permissions, VNC & Claude CLI Health

    func checkPermissionsLive() {
        let prev = allPermissionsGranted
        axGranted = AXIsProcessTrusted()
        screenGranted = checkScreenRecordingLive()
        fullDiskGranted = checkFullDiskAccessLive()
        if prev != allPermissionsGranted {
            onBannerSync?()
        }
    }

    /// Silent read-only probe against TCC-protected path (never triggers a folder popup).
    private func checkFullDiskAccessLive() -> Bool {
        let probes = [
            NSHomeDirectory() + "/Library/Application Support/com.apple.TCC/TCC.db",
            NSHomeDirectory() + "/Library/Safari/CloudTabs.db",
            NSHomeDirectory() + "/Library/Safari/Bookmarks.plist",
        ]
        for path in probes {
            let fd = open(path, O_RDONLY)
            if fd >= 0 {
                close(fd)
                return true
            }
        }
        return false
    }

    private func checkScreenRecordingLive() -> Bool {
        if CGPreflightScreenCaptureAccess() { return true }
        // Live fallback: macOS can cache CGPreflightScreenCaptureAccess()=false until restart,
        // whereas WindowServer exposes other apps' window titles as soon as Screen Recording is granted.
        let myPid = ProcessInfo.processInfo.processIdentifier
        if let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
            for info in list {
                guard let pid = info[kCGWindowOwnerPID as String] as? Int32, pid != myPid else { continue }
                let layer = (info[kCGWindowLayer as String] as? Int) ?? 0
                guard layer == 0 else { continue }
                if let owner = info[kCGWindowOwnerName as String] as? String,
                   owner != "Window Server" && owner != "Dock" && owner != "Control Center",
                   let title = info[kCGWindowName as String] as? String, !title.isEmpty {
                    return true
                }
            }
        }
        return false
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

    func requestFullDiskAccessPermission() {
        openUrl("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles")
    }

    private nonisolated static func shellQuote(_ value: String) -> String {
        return "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }

    private nonisolated static func appleScriptEscape(_ value: String) -> String {
        return value
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
    }

    func installSleepGuard() {
        guard !sleepGuardBusy else { return }
        let scriptPath = runtimeRoot + "/scripts/macos/install-sleep-guard.sh"
        let binPath = sleepGuardBinPath
        let username = NSUserName()

        guard FileManager.default.fileExists(atPath: scriptPath) else {
            showToast("Installer script missing at \(scriptPath)")
            return
        }
        guard FileManager.default.isExecutableFile(atPath: binPath) else {
            showToast("steward-sleep-guard binary missing — rebuild Steward first")
            return
        }

        sleepGuardBusy = true
        let shellCmd = "/bin/bash \(Self.shellQuote(scriptPath)) \(Self.shellQuote(binPath)) \(Self.shellQuote(username))"
        let appleScript = "do shell script \"\(Self.appleScriptEscape(shellCmd))\" with administrator privileges"

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let (code, _, err) = Self.runCli("/usr/bin/osascript", ["-e", appleScript])
            Task { @MainActor [weak self] in
                guard let self = self else { return }
                self.sleepGuardBusy = false
                if code == 0 {
                    self.postInternal("/internal/keep-awake/recheck") {
                        self.sleepGuardInstalled = true
                        self.showToast("Lid-closed keep-awake enabled!")
                    }
                } else if err.localizedCaseInsensitiveContains("cancel") || err.contains("-128") {
                    self.showToast("Admin authorization cancelled")
                } else {
                    let clean = err.trimmingCharacters(in: .whitespacesAndNewlines)
                    self.showToast(clean.isEmpty ? "Failed to enable lid-closed awake" : "Setup failed: \(clean)")
                }
            }
        }
    }

    func uninstallSleepGuard() {
        guard !sleepGuardBusy else { return }
        let scriptPath = runtimeRoot + "/scripts/macos/uninstall-sleep-guard.sh"
        guard FileManager.default.fileExists(atPath: scriptPath) else {
            showToast("Uninstaller script missing")
            return
        }
        sleepGuardBusy = true
        let shellCmd = "/bin/bash \(Self.shellQuote(scriptPath))"
        let appleScript = "do shell script \"\(Self.appleScriptEscape(shellCmd))\" with administrator privileges"

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let (code, _, err) = Self.runCli("/usr/bin/osascript", ["-e", appleScript])
            Task { @MainActor [weak self] in
                guard let self = self else { return }
                self.sleepGuardBusy = false
                if code == 0 {
                    self.postInternal("/internal/keep-awake/recheck") {
                        self.sleepGuardInstalled = false
                        self.showToast("Lid-closed keep-awake removed")
                    }
                } else if err.localizedCaseInsensitiveContains("cancel") || err.contains("-128") {
                    self.showToast("Uninstall cancelled")
                } else {
                    self.showToast("Failed to remove lid-closed helper")
                }
            }
        }
    }

    func refreshPermissionsAndTools() {
        checkPermissionsLive()
        refreshLaunchAtLoginStatus()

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
            var foundClaudeBin: String?
            var claudeVer = ""
            for bin in ["/opt/homebrew/bin/claude", "/usr/local/bin/claude"] {
                if FileManager.default.isExecutableFile(atPath: bin) {
                    let (code, out, _) = Self.runCli(bin, ["--version"])
                    if code == 0 {
                        foundClaudeBin = bin
                        claudeVer = out.trimmingCharacters(in: .whitespacesAndNewlines)
                        break
                    }
                }
            }

            var claudeAuthOk = false
            if let bin = foundClaudeBin {
                let (authCode, authOut, authErr) = Self.runCli(bin, ["auth", "status"])
                let combined = (authOut + " " + authErr).lowercased()
                claudeAuthOk = authCode == 0 && !combined.contains("not logged in") && !combined.contains("unauthenticated")
            }

            var foundCodexBin: String?
            var codexVer = ""
            for bin in ["/opt/homebrew/bin/codex", "/usr/local/bin/codex"] {
                if FileManager.default.isExecutableFile(atPath: bin) {
                    let (code, out, _) = Self.runCli(bin, ["--version"])
                    if code == 0 {
                        foundCodexBin = bin
                        codexVer = out.trimmingCharacters(in: .whitespacesAndNewlines)
                        break
                    }
                }
            }

            var codexAuthOk = false
            if let bin = foundCodexBin {
                let (loginCode, loginOut, loginErr) = Self.runCli(bin, ["login", "status"])
                let combined = (loginOut + " " + loginErr).lowercased()
                codexAuthOk = loginCode == 0 && !combined.contains("not logged in")
            }

            let healthy = claudeAuthOk || codexAuthOk
            let displayVer: String
            if claudeAuthOk && codexAuthOk {
                displayVer = "\(claudeVer) · Codex fallback ready"
            } else if claudeAuthOk {
                displayVer = claudeVer
            } else if codexAuthOk {
                displayVer = "\(codexVer) (Codex active)"
            } else if foundClaudeBin != nil {
                displayVer = claudeVer
            } else if foundCodexBin != nil {
                displayVer = codexVer
            } else {
                displayVer = "Not installed"
            }

            let reason: String? = healthy
                ? nil
                : "Neither Claude Code nor Codex CLI is signed in. Run `claude auth login` or `codex login` in Terminal, then click Re-check."

            Task { @MainActor in
                self?.codexReady = codexAuthOk
                self?.claudeVersion = displayVer
                self?.claudeHealthy = healthy
                self?.claudeIssueReason = reason
                if healthy {
                    self?.claudeAlertCutoff = Date()
                }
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
    var onCommit: (() -> Void)? = nil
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
                        .autocorrectionDisabled(true)
                        .focused($focused)
                        .onSubmit {
                            focused = false
                            (NSApp.keyWindow as? StewardMainWindow)?.clearTextInputFocus()
                            onCommit?()
                        }
                } else {
                    TextField(placeholder, text: $text)
                        .textFieldStyle(.plain)
                        .focusEffectDisabled()
                        .autocorrectionDisabled(true)
                        .focused($focused)
                        .onSubmit {
                            focused = false
                            (NSApp.keyWindow as? StewardMainWindow)?.clearTextInputFocus()
                            onCommit?()
                        }
                }
            }
            .onChange(of: focused) { _, isFocused in
                if !isFocused {
                    onCommit?()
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

private func tunnelPingTint(status: String?, neutral: Color) -> Color {
    switch status {
    case "slow": return .red
    case "elevated": return .orange
    default: return neutral
    }
}

struct TunnelPingInlineView: View {
    let latency: TunnelLatencyDTO

    var body: some View {
        if latency.isDisplayable,
           let rtt = latency.rttMs,
           let net = latency.networkMs,
           let host = latency.hostMs {
            let isBad = latency.status == "elevated" || latency.status == "slow"
            let alertColor = tunnelPingTint(status: latency.status, neutral: .white.opacity(0.56))
            let netSlow = isBad && (latency.bottleneck == "network" || latency.bottleneck == "both")
            let hostSlow = isBad && (latency.bottleneck == "host" || latency.bottleneck == "both")
            HStack(spacing: 5) {
                Text("\(rtt)ms")
                    .font(.system(size: 11.5, weight: isBad ? .semibold : .medium, design: .monospaced))
                    .foregroundColor(alertColor)
                Text("·")
                    .font(.system(size: 11))
                    .foregroundColor(.white.opacity(0.24))
                HStack(spacing: 4) {
                    Text("net \(net)")
                        .foregroundColor(netSlow ? alertColor : .white.opacity(0.38))
                    Text("host \(host)")
                        .foregroundColor(hostSlow ? alertColor : .white.opacity(0.38))
                }
                .font(.system(size: 11, design: .monospaced))
            }
            .help("Phone ↔ Mac round trip: \(rtt)ms (Tunnel/network \(net)ms · Mac host \(host)ms)")
        }
    }
}

struct TunnelPingSidebarRow: View {
    let latency: TunnelLatencyDTO

    var body: some View {
        if latency.isDisplayable,
           let rtt = latency.rttMs,
           let net = latency.networkMs,
           let host = latency.hostMs {
            let isBad = latency.status == "elevated" || latency.status == "slow"
            let alertColor = tunnelPingTint(status: latency.status, neutral: .white.opacity(0.45))
            let dotColor = tunnelPingTint(status: latency.status, neutral: .white.opacity(0.32))
            let netSlow = isBad && (latency.bottleneck == "network" || latency.bottleneck == "both")
            let hostSlow = isBad && (latency.bottleneck == "host" || latency.bottleneck == "both")
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Circle().fill(dotColor).frame(width: 6, height: 6)
                    Text("Phone Ping")
                        .font(.system(size: 11))
                        .foregroundColor(.white.opacity(0.55))
                    Spacer()
                    Text("\(rtt)ms")
                        .font(.system(size: 11, weight: isBad ? .semibold : .regular, design: .monospaced))
                        .foregroundColor(alertColor)
                }
                HStack(spacing: 4) {
                    Text("net \(net)ms")
                        .foregroundColor(netSlow ? alertColor : .white.opacity(0.34))
                    Text("·")
                        .foregroundColor(.white.opacity(0.22))
                    Text("host \(host)ms")
                        .foregroundColor(hostSlow ? alertColor : .white.opacity(0.34))
                }
                .font(.system(size: 10, design: .monospaced))
                .padding(.leading, 12)
            }
            .help("Phone ↔ Mac round trip: \(rtt)ms (Tunnel/network \(net)ms · Mac host \(host)ms)")
        }
    }
}

// MARK: - Top Nudge Banners (Claude CLI Issue + Missing Permissions)

struct TopNudgesView: View {
    @ObservedObject var store: StewardStore

    var body: some View {
        VStack(spacing: 10) {
            if let ka = store.keepAwake, ka.mode == "safety_released", let msg = ka.safetyMessage {
                HStack(spacing: 12) {
                    Image(systemName: "thermometer.sun.fill")
                        .foregroundColor(.orange)
                        .font(.system(size: 15))
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Keep-Awake Released for Safety")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundColor(.white)
                        Text(msg)
                            .font(.system(size: 12))
                            .foregroundColor(.white.opacity(0.72))
                    }
                    Spacer()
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
                    ShadcnPillButton(title: "Refresh", icon: "arrow.clockwise") {
                        store.refreshPermissionsAndTools()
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
            } else if !store.fullDiskGranted {
                HStack(spacing: 12) {
                    Image(systemName: "externaldrive.badge.checkmark")
                        .foregroundColor(.blue)
                        .font(.system(size: 15))
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Eliminate macOS folder & iCloud popups")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundColor(.white)
                        Text("Grant Full Disk Access once so macOS never interrupts Steward with Desktop, Documents, Downloads, or iCloud Drive prompts.")
                            .font(.system(size: 12))
                            .foregroundColor(.white.opacity(0.65))
                    }
                    Spacer()
                    ShadcnPillButton(title: "Full Disk Access", icon: "lock.open.fill", prominent: true) {
                        store.requestFullDiskAccessPermission()
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
                .background(Color.blue.opacity(0.10))
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(Color.blue.opacity(0.28), lineWidth: 1)
                )
            }
        }
    }
}

// MARK: - Views

struct DashboardView: View {
    @ObservedObject var store: StewardStore

    private var isActing: Bool {
        store.allPermissionsGranted && store.control?.state == "active"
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
                                    isActing ? Theme.accent.opacity(0.18) : Color.white.opacity(0.08)
                                )
                                .frame(width: 52, height: 52)
                            Image(systemName:
                                !store.allPermissionsGranted ? "record.circle" :
                                isActing ? "bolt.shield.fill" : "pause.circle.fill"
                            )
                            .font(.system(size: 22))
                            .foregroundColor(
                                !store.allPermissionsGranted ? .orange :
                                isActing ? Theme.accent : .white.opacity(0.7)
                            )
                        }

                        VStack(alignment: .leading, spacing: 4) {
                            Text(
                                !store.allPermissionsGranted ? "Setup Required — Permissions Missing" :
                                isActing ? "Steward Has Control" :
                                "Steward Paused (Read-Only)"
                            )
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundColor(.white)

                            Text(
                                !store.allPermissionsGranted ? "Grant Accessibility & Screen Recording permissions to turn Steward on." :
                                isActing ? "Ready to run agents, read outputs, and relay actions from your phone." :
                                "Phone can inspect windows, outputs & live view — clicking and typing are blocked."
                            )
                            .font(.system(size: 12.5))
                            .foregroundColor(.white.opacity(0.58))

                            if let ka = store.keepAwake {
                                HStack(spacing: 8) {
                                    let kaBadge: (String, Color) = {
                                        switch ka.mode {
                                        case "full":
                                            return ("Awake · Lid Closed OK", Theme.accent)
                                        case "idle_only":
                                            return ("Awake · Lid Open Only", .teal)
                                        case "safety_released":
                                            return ("Sleep Lock Released (Safety)", .orange)
                                        default:
                                            if !ka.enabled {
                                                return ("Keep-Awake Off", .gray)
                                            }
                                            if (ka.when ?? "tunnel") == "tunnel" && !(ka.tunnelActive ?? false) {
                                                return ("Standby · Tunnel Off", .gray)
                                            }
                                            return ("Keep-Awake Standby", .gray)
                                        }
                                    }()
                                    StatusPill(text: kaBadge.0, color: kaBadge.1)
                                    if ka.mode == "idle_only" && ka.allowLidClosed && !ka.clamshellHelperInstalled {
                                        Button("Enable lid-closed…") {
                                            store.selectedTab = .permissions
                                        }
                                        .buttonStyle(.plain)
                                        .font(.system(size: 11.5, weight: .semibold))
                                        .foregroundColor(Theme.accent)
                                        .pointingHandCursor()
                                    }
                                }
                                .padding(.top, 2)
                            }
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
                    }
                }

                // Phone Connection Card (Cloudflare Tunnel)
                StewardCard {
                    VStack(alignment: .leading, spacing: 16) {
                        HStack(spacing: 12) {
                            Label("Phone Connection · Cloudflare", systemImage: "iphone.radiowaves.left.and.right")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundColor(.white)
                            Spacer()
                            if let lat = store.tunnelLatency, lat.isDisplayable {
                                TunnelPingInlineView(latency: lat)
                            }
                            StatusPill(
                                text: store.cloudflareConnected ? "Connected" : store.cloudflareRunning ? "Connecting…" : "Off",
                                color: store.cloudflareConnected ? Theme.accent : store.cloudflareRunning ? .orange : .gray
                            )
                        }

                        HStack(alignment: .top, spacing: 20) {
                            VStack(alignment: .leading, spacing: 12) {
                                HStack {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text("Remote Access")
                                            .font(.system(size: 13.5, weight: .medium))
                                            .foregroundColor(.white)
                                        Text("Reach Steward from your phone anywhere over HTTPS · protected by pairing & Face ID.")
                                            .font(.system(size: 12))
                                            .foregroundColor(.white.opacity(0.52))
                                    }
                                    Spacer()
                                    if store.cloudflareBusy {
                                        ProgressView().controlSize(.small)
                                    }
                                    Toggle("", isOn: Binding(
                                        get: { store.cloudflareRunning },
                                        set: { store.setCloudflareTunnel(enabled: $0) }
                                    ))
                                    .toggleStyle(.switch)
                                    .labelsHidden()
                                    .disabled(store.cloudflareBin == nil || (!store.cloudflareRunning && store.cloudflareSubMode == "named" && !store.hasNamedTunnelCredentials))
                                }

                                // Live Cloudflare URL row (shown as soon as tunnel connects)
                                if let cfUrl = store.activeCloudflareUrl, store.cloudflareConnected {
                                    HStack(spacing: 10) {
                                        Text(cfUrl)
                                            .font(.system(size: 12.5, design: .monospaced))
                                            .foregroundColor(Theme.accent)
                                            .textSelection(.enabled)
                                            .padding(.horizontal, 10)
                                            .padding(.vertical, 6)
                                            .background(Theme.inputBg)
                                            .clipShape(RoundedRectangle(cornerRadius: 8))
                                        ShadcnPillButton(title: "Copy", icon: "doc.on.doc") {
                                            store.copy(cfUrl, label: "Cloudflare URL")
                                        }
                                        ShadcnPillButton(title: "Open", icon: "safari") {
                                            store.openUrl(cfUrl)
                                        }
                                    }
                                } else if !store.cloudflareRunning && store.cloudflareSubMode == "quick" {
                                    Text("Toggle Remote Access on to generate your live Cloudflare HTTPS link and QR code.")
                                        .font(.system(size: 12))
                                        .foregroundColor(.white.opacity(0.48))
                                }

                                // Named Tunnel (only shown when user has credentials or opts into custom domain)
                                HStack(spacing: 10) {
                                    if store.showCustomDomainSetup || store.hasNamedTunnelCredentials {
                                        Button {
                                            if !store.cloudflareRunning { store.cloudflareSubMode = "quick" }
                                        } label: {
                                            HStack(spacing: 5) {
                                                Image(systemName: store.cloudflareSubMode == "quick" ? "checkmark.circle.fill" : "circle")
                                                    .font(.system(size: 11))
                                                Text("Quick Tunnel")
                                                    .font(.system(size: 12, weight: .medium))
                                            }
                                            .foregroundColor(store.cloudflareSubMode == "quick" ? Theme.accent : .white.opacity(0.6))
                                            .padding(.horizontal, 10)
                                            .padding(.vertical, 5)
                                            .background(store.cloudflareSubMode == "quick" ? Theme.accent.opacity(0.12) : Color.white.opacity(0.04))
                                            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                                        }
                                        .buttonStyle(.plain)
                                        .disabled(store.cloudflareRunning)
                                        .pointingHandCursor()

                                        Button {
                                            if !store.cloudflareRunning { store.cloudflareSubMode = "named" }
                                        } label: {
                                            HStack(spacing: 5) {
                                                Image(systemName: store.cloudflareSubMode == "named" ? "checkmark.circle.fill" : "circle")
                                                    .font(.system(size: 11))
                                                Text("Named Tunnel")
                                                    .font(.system(size: 12, weight: .medium))
                                            }
                                            .foregroundColor(store.cloudflareSubMode == "named" ? Theme.accent : .white.opacity(0.6))
                                            .padding(.horizontal, 10)
                                            .padding(.vertical, 5)
                                            .background(store.cloudflareSubMode == "named" ? Theme.accent.opacity(0.12) : Color.white.opacity(0.04))
                                            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                                        }
                                        .buttonStyle(.plain)
                                        .disabled(store.cloudflareRunning)
                                        .pointingHandCursor()
                                    } else if !store.cloudflareRunning {
                                        Button("Use custom domain (Named Tunnel)…") {
                                            store.showCustomDomainSetup = true
                                            store.cloudflareSubMode = "named"
                                        }
                                        .buttonStyle(.plain)
                                        .font(.system(size: 12, weight: .medium))
                                        .foregroundColor(.white.opacity(0.55))
                                        .pointingHandCursor()
                                    }
                                }

                                if store.cloudflareSubMode == "named" && (store.showCustomDomainSetup || store.hasNamedTunnelCredentials) {
                                    VStack(alignment: .leading, spacing: 8) {
                                        HStack(spacing: 12) {
                                            ShadcnTextField(
                                                label: "Public URL",
                                                placeholder: "https://steward.yourdomain.com",
                                                text: $store.cloudflareHostname,
                                                onCommit: { store.persistCloudflareHostname() }
                                            )
                                            .onChange(of: store.cloudflareHostname) { _, newValue in
                                                store.handleCloudflareHostnameEdited(newValue)
                                            }
                                            ShadcnTextField(
                                                label: "Tunnel Token",
                                                placeholder: "eyJ… (or full cloudflared command)",
                                                text: $store.cloudflareToken,
                                                isSecure: true
                                            )
                                        }
                                        Text("In Cloudflare Zero Trust → Tunnels → Public Hostname, point your domain to http://127.0.0.1:\(store.port)")
                                            .font(.system(size: 11.5))
                                            .foregroundColor(.white.opacity(0.45))
                                    }
                                }

                                if let msg = store.cloudflareMessage {
                                    Text(msg)
                                        .font(.system(size: 12))
                                        .foregroundColor(.orange)
                                }
                            }

                            if store.cloudflareConnected, let url = store.activeCloudflareUrl, let qr = generateQRCode(from: url) {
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
                    ShadcnPillButton(title: "Refresh", icon: "arrow.clockwise") {
                        store.refreshPermissionsAndTools()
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
                    title: "Full Disk Access (Recommended)",
                    subtitle: "Grants complete file access once so macOS stops showing Desktop, Documents, Downloads, and iCloud Drive popups.",
                    ok: store.fullDiskGranted,
                    btnTitle: store.fullDiskGranted ? "Granted" : "Grant Full Disk Access"
                ) { store.requestFullDiskAccessPermission() }

                StewardCard {
                    HStack(spacing: 14) {
                        Image(systemName: store.launchAtLoginEnabled ? (store.launchAtLoginRequiresApproval ? "exclamationmark.triangle.fill" : "checkmark.circle.fill") : "power.circle.fill")
                            .font(.system(size: 20))
                            .foregroundColor(store.launchAtLoginRequiresApproval ? .orange : (store.launchAtLoginEnabled ? Theme.accent : .orange))
                        VStack(alignment: .leading, spacing: 3) {
                            Text("Launch at Login (Recommended)")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundColor(.white)
                            Text(
                                store.launchAtLoginRequiresApproval
                                    ? "Registered in macOS Login Items — approve Steward in System Settings → General → Login Items & Extensions."
                                    : store.launchAtLoginEnabled
                                        ? "Enabled · Steward starts automatically after reboot and reconnects your saved Cloudflare Named Tunnel."
                                        : "Automatically start Steward whenever your Mac restarts so it is reachable without manual launch."
                            )
                            .font(.system(size: 12))
                            .foregroundColor(.white.opacity(0.58))
                        }
                        Spacer()
                        if store.launchAtLoginRequiresApproval {
                            ShadcnPillButton(title: "Open Login Items", prominent: true) {
                                store.openLoginItemsSettings()
                            }
                        } else if store.launchAtLoginEnabled {
                            ShadcnPillButton(title: "Disable") {
                                store.setLaunchAtLogin(false)
                            }
                        } else {
                            ShadcnPillButton(title: "Enable at Login", prominent: true) {
                                store.setLaunchAtLogin(true)
                            }
                        }
                    }
                }

                StewardCard {
                    HStack(spacing: 14) {
                        Image(systemName: store.sleepGuardInstalled ? "checkmark.circle.fill" : "moon.zzz.fill")
                            .font(.system(size: 20))
                            .foregroundColor(store.sleepGuardInstalled ? Theme.accent : .orange)
                        VStack(alignment: .leading, spacing: 3) {
                            Text("Lid-Closed Keep-Awake (Recommended)")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundColor(.white)
                            Text(
                                store.sleepGuardInstalled
                                    ? "Enabled · Mac stays awake with the lid closed (even on battery) while Steward has control, and auto-releases on handoff or crash."
                                    : "One-time admin setup installs a crash-safe root guard (/usr/local/libexec/steward-sleep-guard) so Steward keeps your Mac awake with the lid closed on battery. Idle keep-awake works without this."
                            )
                            .font(.system(size: 12))
                            .foregroundColor(.white.opacity(0.58))
                        }
                        Spacer()
                        if store.sleepGuardBusy {
                            ProgressView().controlSize(.small)
                        } else if store.sleepGuardInstalled {
                            ShadcnPillButton(title: "Remove", destructive: true) {
                                store.uninstallSleepGuard()
                            }
                        } else {
                            ShadcnPillButton(title: "Enable Lid-Closed Awake", prominent: true) {
                                store.installSleepGuard()
                            }
                        }
                    }
                }

                permRow(
                    title: "macOS Screen Sharing (VNC Port 5900)",
                    subtitle: "Powers low-latency noVNC live view on your phone.",
                    ok: store.vncReachable,
                    btnTitle: "Open Sharing"
                ) { store.openUrl("x-apple.systempreferences:com.apple.Sharing-Settings.extension") }

                permRow(
                    title: "Cloudflare Tunnel (cloudflared)",
                    subtitle: store.cloudflareBin != nil
                        ? (store.cloudflareConnected ? "Connected · \(store.activeCloudflareUrl ?? "Cloudflare")" : "Ready · \(store.cloudflareBin!)")
                        : "Install cloudflared via Homebrew (brew install cloudflared).",
                    ok: store.cloudflareBin != nil,
                    btnTitle: store.cloudflareConnected ? "Connected" : "Overview"
                ) { store.selectedTab = .dashboard }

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

                // Voice-to-Text (Local Speech Recognition)
                StewardCard {
                    VStack(alignment: .leading, spacing: 14) {
                        HStack(alignment: .top, spacing: 10) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Voice-to-Text (Mobile Dictation)")
                                    .font(.system(size: 14.5, weight: .semibold))
                                    .foregroundColor(.white)
                                Text(
                                    store.stt?.active == true
                                        ? "Active on your phone using \(store.stt?.activeModelName ?? "local model")\(store.stt?.activeModelSourceLabel.map { " · \($0)" } ?? "")."
                                        : "Hidden in the mobile app until a speech-to-text model is active. Automatically reuses Parakeet/Whisper models from Hex & other Mac apps."
                                )
                                .font(.system(size: 12))
                                .foregroundColor(.white.opacity(0.55))
                                .fixedSize(horizontal: false, vertical: true)
                            }
                            Spacer()
                            if let stt = store.stt {
                                StatusPill(
                                    text: stt.downloadingModelId != nil ? "Downloading" : (stt.active ? "Active" : "Not Active"),
                                    color: stt.downloadingModelId != nil ? .orange : (stt.active ? Theme.accent : .gray)
                                )
                            }
                        }

                        if let stt = store.stt, !stt.supported {
                            Text("The local speech engine binary (steward-stt) was not found in this build.")
                                .font(.system(size: 12))
                                .foregroundColor(.orange)
                        } else {
                            HStack(alignment: .center, spacing: 12) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("Enable Voice-to-Text in mobile app")
                                        .font(.system(size: 13, weight: .medium))
                                        .foregroundColor(.white)
                                    Text("Shows the mic button in mobile chat when a model below is active.")
                                        .font(.system(size: 11.5))
                                        .foregroundColor(.white.opacity(0.55))
                                }
                                Spacer()
                                Toggle("", isOn: Binding(
                                    get: { store.cfgSttEnabled },
                                    set: { store.setSttEnabled($0) }
                                ))
                                .labelsHidden()
                                .toggleStyle(.switch)
                                .tint(Theme.accent)
                            }

                            HStack(alignment: .center, spacing: 12) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("Auto-reuse models from Hex & other Mac apps")
                                        .font(.system(size: 13, weight: .medium))
                                        .foregroundColor(.white)
                                    Text("Automatically detects Parakeet & Whisper models already downloaded in Hex, FluidAudio, TypeWhisper, or MacParakeet.")
                                        .font(.system(size: 11.5))
                                        .foregroundColor(.white.opacity(0.55))
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                Spacer()
                                ShadcnPillButton(title: store.sttBusy ? "Scanning…" : "Scan", icon: "arrow.clockwise") {
                                    store.scanSttModels()
                                }
                                Toggle("", isOn: Binding(
                                    get: { store.cfgSttAutoDetect },
                                    set: { store.setSttAutoDetect($0) }
                                ))
                                .labelsHidden()
                                .toggleStyle(.switch)
                                .tint(Theme.accent)
                            }

                            HStack(alignment: .center, spacing: 12) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("Remove spoken pauses & filler words")
                                        .font(.system(size: 13, weight: .medium))
                                        .foregroundColor(.white)
                                    Text("Automatically strips “um”, “uh”, “ah”, “er”, and “hmm” from live and final transcripts.")
                                        .font(.system(size: 11.5))
                                        .foregroundColor(.white.opacity(0.55))
                                }
                                Spacer()
                                Toggle("", isOn: Binding(
                                    get: { store.cfgSttRemoveFillerWords },
                                    set: { store.setSttRemoveFillerWords($0) }
                                ))
                                .labelsHidden()
                                .toggleStyle(.switch)
                                .tint(Theme.accent)
                            }

                            if let err = store.stt?.lastError, !err.isEmpty {
                                Text(err)
                                    .font(.system(size: 11.5))
                                    .foregroundColor(.orange)
                                    .fixedSize(horizontal: false, vertical: true)
                            }

                            if let models = store.stt?.models, !models.isEmpty {
                                VStack(spacing: 8) {
                                    ForEach(models) { model in
                                        VStack(alignment: .leading, spacing: 6) {
                                            HStack(alignment: .center, spacing: 10) {
                                                VStack(alignment: .leading, spacing: 3) {
                                                    HStack(spacing: 6) {
                                                        Text(model.name)
                                                            .font(.system(size: 13, weight: .semibold))
                                                            .foregroundColor(.white)
                                                        if model.recommended {
                                                            Text("Recommended")
                                                                .font(.system(size: 10, weight: .semibold))
                                                                .padding(.horizontal, 6)
                                                                .padding(.vertical, 2)
                                                                .background(Theme.accent.opacity(0.16))
                                                                .foregroundColor(Theme.accent)
                                                                .clipShape(Capsule())
                                                        }
                                                        if let srcLabel = model.sourceLabel, model.installed {
                                                            Text(srcLabel)
                                                                .font(.system(size: 10, weight: .medium))
                                                                .padding(.horizontal, 6)
                                                                .padding(.vertical, 2)
                                                                .background(Color.white.opacity(0.08))
                                                                .foregroundColor(.white.opacity(0.75))
                                                                .clipShape(Capsule())
                                                        }
                                                    }
                                                    Text("\(model.sizeLabel) · \(model.languages) — \(model.description)")
                                                        .font(.system(size: 11.5))
                                                        .foregroundColor(.white.opacity(0.55))
                                                        .fixedSize(horizontal: false, vertical: true)
                                                }
                                                Spacer()
                                                if model.state == "downloading" {
                                                    ShadcnPillButton(title: "Cancel", icon: "xmark") {
                                                        store.cancelSttDownload()
                                                    }
                                                } else if model.active {
                                                    HStack(spacing: 6) {
                                                        StatusPill(text: "Active", color: Theme.accent)
                                                        if model.canDelete {
                                                            Button {
                                                                store.deleteSttModel(model.id)
                                                            } label: {
                                                                Image(systemName: "trash")
                                                                    .font(.system(size: 12))
                                                                    .foregroundColor(.white.opacity(0.55))
                                                                    .frame(width: 28, height: 28)
                                                                    .background(Color.white.opacity(0.06))
                                                                    .clipShape(Circle())
                                                            }
                                                            .buttonStyle(.plain)
                                                            .pointingHandCursor()
                                                        }
                                                    }
                                                } else if model.installed {
                                                    HStack(spacing: 6) {
                                                        ShadcnPillButton(title: "Use Model", icon: "checkmark.circle", prominent: true) {
                                                            store.activateSttModel(model.id)
                                                        }
                                                        if model.canDelete {
                                                            Button {
                                                                store.deleteSttModel(model.id)
                                                            } label: {
                                                                Image(systemName: "trash")
                                                                    .font(.system(size: 12))
                                                                    .foregroundColor(.white.opacity(0.55))
                                                                    .frame(width: 28, height: 28)
                                                                    .background(Color.white.opacity(0.06))
                                                                    .clipShape(Circle())
                                                            }
                                                            .buttonStyle(.plain)
                                                            .pointingHandCursor()
                                                        }
                                                    }
                                                } else {
                                                    ShadcnPillButton(title: "Download", icon: "arrow.down.circle") {
                                                        store.downloadSttModel(model.id)
                                                    }
                                                    .disabled(store.stt?.downloadingModelId != nil)
                                                    .opacity(store.stt?.downloadingModelId != nil ? 0.45 : 1)
                                                }
                                            }

                                            if model.state == "downloading" {
                                                VStack(alignment: .leading, spacing: 4) {
                                                    ProgressView(value: model.downloadProgress ?? 0.05)
                                                        .progressViewStyle(.linear)
                                                        .tint(Theme.accent)
                                                    Text(model.downloadMessage ?? "Downloading…")
                                                        .font(.system(size: 11))
                                                        .foregroundColor(.white.opacity(0.6))
                                                }
                                            } else if let mErr = model.error, !mErr.isEmpty {
                                                Text(mErr)
                                                    .font(.system(size: 11))
                                                    .foregroundColor(.orange)
                                            }
                                        }
                                        .padding(11)
                                        .background(Theme.inputBg)
                                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                        .overlay(
                                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                                .stroke(
                                                    model.active ? Theme.accent.opacity(0.45) : Color.white.opacity(0.08),
                                                    lineWidth: 1
                                                )
                                        )
                                    }
                                }
                            }
                        }
                    }
                }

                // Control & Live View
                StewardCard {
                    VStack(alignment: .leading, spacing: 14) {
                        Text("Control & Live View")
                            .font(.system(size: 14.5, weight: .semibold))
                            .foregroundColor(.white)

                        HStack(alignment: .center, spacing: 12) {
                            VStack(alignment: .leading, spacing: 3) {
                                HStack(spacing: 8) {
                                    Text("Launch Steward at login")
                                        .font(.system(size: 13, weight: .medium))
                                        .foregroundColor(.white)
                                    StatusPill(
                                        text: store.launchAtLoginStatusText,
                                        color: store.launchAtLoginRequiresApproval ? .orange : (store.launchAtLoginEnabled ? Theme.accent : .gray)
                                    )
                                }
                                Text(
                                    store.launchAtLoginRequiresApproval
                                        ? "Waiting for approval in System Settings → General → Login Items & Extensions."
                                        : "Automatically starts Steward (and reconnects your saved Cloudflare Named Tunnel) whenever this Mac restarts."
                                )
                                .font(.system(size: 11.5))
                                .foregroundColor(.white.opacity(0.55))
                                .fixedSize(horizontal: false, vertical: true)
                            }
                            Spacer()
                            if store.launchAtLoginRequiresApproval {
                                ShadcnPillButton(title: "Approve…", prominent: true) {
                                    store.openLoginItemsSettings()
                                }
                            }
                            Toggle("", isOn: Binding(
                                get: { store.launchAtLoginEnabled },
                                set: { store.setLaunchAtLogin($0) }
                            ))
                            .labelsHidden()
                            .toggleStyle(.switch)
                            .tint(Theme.accent)
                        }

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

                // Keep Mac Awake
                StewardCard {
                    VStack(alignment: .leading, spacing: 14) {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Keep Mac Awake")
                                    .font(.system(size: 14.5, weight: .semibold))
                                    .foregroundColor(.white)
                                Text("Prevents display sleep, screensaver lock (lid open), and lid-closed sleep so Steward stays reachable — and releases cleanly when stopped.")
                                    .font(.system(size: 12))
                                    .foregroundColor(.white.opacity(0.55))
                            }
                            Spacer()
                            if let ka = store.keepAwake {
                                StatusPill(
                                    text: ka.mode == "full" ? "Lid Closed OK" :
                                          ka.mode == "idle_only" ? "Lid Open Only" :
                                          ka.mode == "safety_released" ? "Safety Released" :
                                          ka.enabled ? "Standby" : "Off",
                                    color: ka.mode == "full" ? Theme.accent :
                                           ka.mode == "idle_only" ? .teal :
                                           ka.mode == "safety_released" ? .orange : .gray
                                )
                            }
                        }

                        HStack(alignment: .center, spacing: 12) {
                            VStack(alignment: .leading, spacing: 3) {
                                Text("Enable Keep Mac Awake")
                                    .font(.system(size: 13, weight: .medium))
                                    .foregroundColor(.white)
                                Text("Prevents display sleep, screensaver auto-lock (while lid is open), and idle system sleep.")
                                    .font(.system(size: 11.5))
                                    .foregroundColor(.white.opacity(0.55))
                            }
                            Spacer()
                            Toggle("", isOn: $store.cfgKeepAwakeEnabled)
                                .labelsHidden()
                                .toggleStyle(.switch)
                                .tint(Theme.accent)
                        }

                        VStack(alignment: .leading, spacing: 6) {
                            Text("Keep awake when")
                                .font(.system(size: 12, weight: .medium))
                                .foregroundColor(.white.opacity(0.65))
                            HStack(spacing: 10) {
                                keepAwakeWhenChoice("Tunnel Active", value: "tunnel")
                                keepAwakeWhenChoice("App Open", value: "always")
                                keepAwakeWhenChoice("Has Control", value: "control")
                            }
                            .opacity(store.cfgKeepAwakeEnabled ? 1 : 0.45)
                            .disabled(!store.cfgKeepAwakeEnabled)
                        }

                        HStack(alignment: .center, spacing: 12) {
                            VStack(alignment: .leading, spacing: 3) {
                                Text("Stay awake with laptop lid closed")
                                    .font(.system(size: 13, weight: .medium))
                                    .foregroundColor(.white)
                                Text(
                                    store.sleepGuardInstalled
                                        ? "Uses Steward's crash-safe sleep guard so the Mac stays running in clamshell mode even on battery."
                                        : "Requires one-time admin authorization in Permissions to install the crash-safe sleep guard."
                                )
                                .font(.system(size: 11.5))
                                .foregroundColor(.white.opacity(0.55))
                            }
                            Spacer()
                            if !store.sleepGuardInstalled {
                                ShadcnPillButton(title: "Enable…", prominent: true) {
                                    store.installSleepGuard()
                                }
                            }
                            Toggle("", isOn: $store.cfgKeepAwakeAllowLidClosed)
                                .labelsHidden()
                                .toggleStyle(.switch)
                                .tint(Theme.accent)
                                .disabled(!store.cfgKeepAwakeEnabled)
                        }

                        HStack(alignment: .center, spacing: 14) {
                            ShadcnTextField(
                                label: "Battery safety cutoff (% on battery)",
                                placeholder: "10",
                                text: $store.cfgKeepAwakeMinBatteryPct
                            )
                            .frame(width: 220)

                            Spacer()

                            HStack(spacing: 10) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("Release if overheating with lid closed")
                                        .font(.system(size: 12.5, weight: .medium))
                                        .foregroundColor(.white)
                                    Text("Releases sleep lock & notifies you if thermal pressure reaches serious/critical.")
                                        .font(.system(size: 11.5))
                                        .foregroundColor(.white.opacity(0.5))
                                }
                                Toggle("", isOn: $store.cfgKeepAwakeThermalLidClosed)
                                    .labelsHidden()
                                    .toggleStyle(.switch)
                                    .tint(Theme.accent)
                            }
                        }
                    }
                }

                // Memory Guardian Thresholds
                StewardCard {
                    VStack(alignment: .leading, spacing: 14) {
                        Text("Memory Guardian Free RAM % Thresholds")
                            .font(.system(size: 14.5, weight: .semibold))
                            .foregroundColor(.white)
                        HStack(spacing: 14) {
                            ShadcnTextField(label: "Watch %", placeholder: "15", text: $store.cfgWatchPct)
                            ShadcnTextField(label: "Warn %", placeholder: "8", text: $store.cfgWarnPct)
                            ShadcnTextField(label: "Act %", placeholder: "5", text: $store.cfgActPct)
                            ShadcnTextField(label: "Protect %", placeholder: "3", text: $store.cfgProtectPct)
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

    private func keepAwakeWhenChoice(_ title: String, value: String) -> some View {
        let selected = store.cfgKeepAwakeWhen == value
        return Button {
            store.cfgKeepAwakeWhen = value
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
                        HStack(spacing: 6) {
                            Text("Steward")
                                .font(.system(size: 15, weight: .bold))
                                .foregroundColor(.white)
                            if store.isDevBuild {
                                Text("DEV")
                                    .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                                    .foregroundColor(.black)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1.5)
                                    .background(Color.orange)
                                    .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
                            }
                        }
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
                    if let lat = store.tunnelLatency, lat.isDisplayable {
                        TunnelPingSidebarRow(latency: lat)
                            .padding(.top, 2)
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

                if let toast = store.toast {
                    StewardToastView(
                        toast: toast,
                        onDismiss: { store.dismissToast(id: toast.id) },
                        onPauseTimer: { store.pauseToastAutoDismiss(for: toast.id) },
                        onResumeTimer: { store.resumeToastAutoDismiss(for: toast.id) }
                    )
                    .id(toast.id)
                    .padding(.bottom, 18)
                    .transition(.asymmetric(
                        insertion: .move(edge: .bottom).combined(with: .opacity),
                        removal: .opacity
                    ))
                    .zIndex(10)
                }
            }
            .clipped()
        }
        .ignoresSafeArea(.all, edges: .top)
        .preferredColorScheme(.dark)
        .frame(minWidth: 920, minHeight: 620)
        .onChange(of: store.selectedTab) { _, _ in
            (NSApp.keyWindow as? StewardMainWindow)?.clearTextInputFocus()
        }
    }
}

struct StewardToastView: View {
    let toast: ToastItem
    let onDismiss: () -> Void
    let onPauseTimer: () -> Void
    let onResumeTimer: () -> Void

    @State private var dragOffsetX: CGFloat = 0
    @State private var isDragging: Bool = false
    @State private var isDismissing: Bool = false
    @State private var closeHovered: Bool = false

    private var currentOpacity: Double {
        if isDismissing { return 0 }
        let progress = min(1.0, abs(dragOffsetX) / 160.0)
        return max(0.15, 1.0 - progress * 0.85)
    }

    var body: some View {
        HStack(spacing: 8) {
            Text(toast.message)
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundColor(.black)
                .lineLimit(2)

            Button(action: {
                guard !isDismissing else { return }
                isDismissing = true
                onDismiss()
            }) {
                Image(systemName: "xmark")
                    .font(.system(size: 9.5, weight: .bold))
                    .foregroundColor(.black.opacity(closeHovered ? 0.95 : 0.65))
                    .frame(width: 22, height: 22)
                    .background(
                        Circle()
                            .fill(Color.black.opacity(closeHovered ? 0.16 : 0.08))
                    )
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .help("Dismiss")
            .accessibilityLabel("Dismiss notification")
            .accessibilityIdentifier("steward-toast-close")
            .pointingHandCursor()
            .onHover { closeHovered = $0 }
        }
        .padding(.leading, 16)
        .padding(.trailing, 8)
        .padding(.vertical, 6)
        .background(Theme.accent)
        .clipShape(Capsule())
        .contentShape(Capsule())
        .shadow(color: .black.opacity(0.35), radius: 12, y: 4)
        .offset(x: dragOffsetX)
        .opacity(currentOpacity)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("steward-toast")
        .gesture(
            DragGesture(minimumDistance: 6, coordinateSpace: .global)
                .onChanged { value in
                    guard !isDismissing else { return }
                    if !isDragging {
                        isDragging = true
                        onPauseTimer()
                    }
                    dragOffsetX = value.translation.width
                }
                .onEnded { value in
                    guard !isDismissing else { return }
                    let translation = value.translation.width
                    let predicted = value.predictedEndTranslation.width
                    let shouldDismiss = abs(translation) >= 65 || abs(predicted) >= 140

                    if shouldDismiss {
                        isDismissing = true
                        let dir: CGFloat = (translation != 0 ? translation : predicted) >= 0 ? 1 : -1
                        withAnimation(.easeOut(duration: 0.18)) {
                            dragOffsetX = dir * 260
                        }
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.18) {
                            onDismiss()
                        }
                    } else {
                        isDragging = false
                        withAnimation(.spring(response: 0.28, dampingFraction: 0.78)) {
                            dragOffsetX = 0
                        }
                        onResumeTimer()
                    }
                }
        )
    }
}

// MARK: - AppKit Main Window (No Auto-Focus / No AutoFill on Text Inputs)

@MainActor
final class StewardMainWindow: NSWindow {
    private var allowTextInputFocusDepth = 0

    private static func isEditableTextResponder(_ responder: NSResponder?) -> Bool {
        if let tf = responder as? NSTextField {
            return tf.isEditable
        }
        if let tv = responder as? NSTextView {
            return tv.isEditable
        }
        return false
    }

    private static func isInsideEditableTextView(_ view: NSView?) -> Bool {
        var current = view
        while let v = current {
            if let tf = v as? NSTextField, tf.isEditable {
                return true
            }
            if let tv = v as? NSTextView, tv.isEditable {
                return true
            }
            current = v.superview
        }
        return false
    }

    func clearTextInputFocus() {
        if Self.isEditableTextResponder(firstResponder) {
            super.makeFirstResponder(nil)
        }
    }

    override func makeFirstResponder(_ responder: NSResponder?) -> Bool {
        if Self.isEditableTextResponder(responder) && allowTextInputFocusDepth == 0 {
            if responder === firstResponder {
                return super.makeFirstResponder(responder)
            }
            if let tv = responder as? NSTextView,
               let delegate = tv.delegate as? NSResponder,
               delegate === firstResponder {
                return super.makeFirstResponder(responder)
            }
            return false
        }
        return super.makeFirstResponder(responder)
    }

    override func fieldEditor(_ createFlag: Bool, for object: Any?) -> NSText? {
        let editor = super.fieldEditor(createFlag, for: object)
        if let tv = editor as? NSTextView {
            tv.isAutomaticTextCompletionEnabled = false
            tv.isAutomaticSpellingCorrectionEnabled = false
            tv.isAutomaticQuoteSubstitutionEnabled = false
            tv.isAutomaticDashSubstitutionEnabled = false
            tv.isAutomaticTextReplacementEnabled = false
            tv.inlinePredictionType = .no
        }
        return editor
    }

    override func sendEvent(_ event: NSEvent) {
        switch event.type {
        case .leftMouseDown, .rightMouseDown:
            let hitPoint = contentView?.superview?.convert(event.locationInWindow, from: nil) ?? event.locationInWindow
            let hitView = contentView?.hitTest(hitPoint)
            if Self.isInsideEditableTextView(hitView) {
                allowTextInputFocusDepth += 1
                defer { allowTextInputFocusDepth -= 1 }
                super.sendEvent(event)
                return
            } else if Self.isEditableTextResponder(firstResponder) {
                super.makeFirstResponder(nil)
            }
        case .keyDown:
            if event.keyCode == 48 { // Tab / Shift-Tab
                allowTextInputFocusDepth += 1
                defer { allowTextInputFocusDepth -= 1 }
                super.sendEvent(event)
                return
            }
            if event.keyCode == 53 && Self.isEditableTextResponder(firstResponder) { // Escape
                super.makeFirstResponder(nil)
                return
            }
        default:
            break
        }
        super.sendEvent(event)
    }
}

// MARK: - AppKit Delegate (Window + Curvy Menu Bar Icon with Live Status Dot)

@MainActor
final class StewardAppDelegate: NSObject, NSApplicationDelegate {
    private let store = StewardStore()
    private var mainWindow: StewardMainWindow!
    private var overlayController: DesktopOverlayController?
    private var statusItem: NSStatusItem!
    private var statusDotView: NSView?
    private var menuStatusItem: NSMenuItem!
    private var menuKeepAwakeItem: NSMenuItem!
    private var menuToggleItem: NSMenuItem!
    private var menuTunnelItem: NSMenuItem!
    private var menuPairItem: NSMenuItem!
    private var menuLaunchAtLoginItem: NSMenuItem!
    private var sigTermSource: DispatchSourceSignal?
#if canImport(Sparkle)
    private var updaterController: SPUStandardUpdaterController?
#endif

    func applicationDidFinishLaunching(_ notification: Notification) {
#if canImport(Sparkle)
        if !store.isDevBuild {
            updaterController = SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: nil, userDriverDelegate: nil)
        }
#endif
        setupMainMenu()
        setupMainWindow()
        setupMenuBar()
        let overlay = DesktopOverlayController(
            baseUrlProvider: { [weak self] in self?.store.baseUrl ?? "http://127.0.0.1:8443" },
            tokenProvider: { [weak self] in self?.store.internalToken ?? "" }
        )
        overlayController = overlay
        overlay.cursor.onStatusChange = { [weak self] in self?.syncStatusAndMenu() }
        overlay.startPolling()

        store.onBannerSync = { [weak self] in
            self?.syncStatusAndMenu()
        }
        store.onCheckForUpdates = { [weak self] in
            self?.onCheckForUpdates()
        }
        store.start()
        installSignalHandlers()
        syncStatusAndMenu()
        showMainWindow()
    }

    private func installSignalHandlers() {
        signal(SIGTERM, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        source.setEventHandler { [weak self] in
            self?.store.stopChildProcesses()
            NSApp.terminate(nil)
        }
        source.resume()
        sigTermSource = source
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showMainWindow()
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        overlayController?.stop()
        store.stopChildProcesses()
    }

    private func setupMainMenu() {
        let mainMenu = NSMenu()
        let appName = store.isDevBuild ? "Steward Dev" : "Steward"

        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(NSMenuItem(title: "About \(appName)", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: ""))
        if !store.isDevBuild {
            appMenu.addItem(NSMenuItem(title: "Check for Updates…", action: #selector(onCheckForUpdates), keyEquivalent: ""))
        }
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(NSMenuItem(title: "Hide \(appName)", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h"))
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(NSMenuItem(title: "Quit \(appName)", action: #selector(onQuit), keyEquivalent: "q"))
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(NSMenuItem(title: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x"))
        editMenu.addItem(NSMenuItem(title: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c"))
        editMenu.addItem(NSMenuItem(title: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v"))
        editMenu.addItem(NSMenuItem(title: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a"))
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        let windowMenuItem = NSMenuItem()
        let windowMenu = NSMenu(title: "Window")
        windowMenu.addItem(NSMenuItem(title: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w"))
        windowMenu.addItem(NSMenuItem(title: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m"))
        windowMenuItem.submenu = windowMenu
        mainMenu.addItem(windowMenuItem)

        NSApp.mainMenu = mainMenu
    }

    private func setupMainWindow() {
        let hosting = NSHostingController(rootView: MainContentView(store: store))
        mainWindow = StewardMainWindow(contentViewController: hosting)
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

    private func setupMenuBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let btn = statusItem.button {
            btn.title = ""
            btn.image = makeCurvyMenuBarIcon(active: false)
            btn.toolTip = "Steward"

            let dot = NSView()
            dot.translatesAutoresizingMaskIntoConstraints = false
            dot.wantsLayer = true
            dot.layer?.cornerRadius = 3.25
            dot.layer?.backgroundColor = NSColor.systemYellow.cgColor
            dot.layer?.borderWidth = 0.75
            dot.layer?.borderColor = NSColor.black.withAlphaComponent(0.45).cgColor
            btn.addSubview(dot)
            NSLayoutConstraint.activate([
                dot.widthAnchor.constraint(equalToConstant: 6.5),
                dot.heightAnchor.constraint(equalToConstant: 6.5),
                dot.trailingAnchor.constraint(equalTo: btn.trailingAnchor, constant: -3.5),
                dot.bottomAnchor.constraint(equalTo: btn.bottomAnchor, constant: -3.0),
            ])
            statusDotView = dot
        }

        let menu = NSMenu()
        menuStatusItem = NSMenuItem(title: "Status: Checking…", action: nil, keyEquivalent: "")
        menuStatusItem.isEnabled = false
        menu.addItem(menuStatusItem)
        menuKeepAwakeItem = NSMenuItem(title: "Keep-Awake: Standby", action: nil, keyEquivalent: "")
        menuKeepAwakeItem.isEnabled = false
        menu.addItem(menuKeepAwakeItem)
        menu.addItem(NSMenuItem.separator())
        menu.addItem(NSMenuItem(title: "Open Steward", action: #selector(showMainWindow), keyEquivalent: "o"))
        menuToggleItem = NSMenuItem(title: "Permissions Required…", action: #selector(onToggleControl), keyEquivalent: "p")
        menu.addItem(menuToggleItem)
        menuTunnelItem = NSMenuItem(title: "Cloudflare Tunnel: OFF", action: #selector(onToggleTunnel), keyEquivalent: "t")
        menu.addItem(menuTunnelItem)
        menuPairItem = NSMenuItem(title: "Copy Pairing Code", action: #selector(onCopyPairing), keyEquivalent: "")
        menu.addItem(menuPairItem)
        menuLaunchAtLoginItem = NSMenuItem(title: "Launch at Login", action: #selector(onToggleLaunchAtLogin), keyEquivalent: "")
        menu.addItem(menuLaunchAtLoginItem)
        menu.addItem(NSMenuItem(title: "Check for Updates…", action: #selector(onCheckForUpdates), keyEquivalent: "u"))
        menu.addItem(NSMenuItem.separator())
        menu.addItem(NSMenuItem(title: "Quit Steward (Cut All Access)", action: #selector(onQuit), keyEquivalent: "q"))
        statusItem.menu = menu
    }

    private func syncStatusAndMenu() {
        let permsOk = store.allPermissionsGranted
        let state = store.control?.state ?? "paused"
        let isActive = permsOk && state == "active"

        statusItem.button?.image = makeCurvyMenuBarIcon(active: isActive)

        let dotColor: NSColor
        if !permsOk {
            dotColor = NSColor.systemYellow
            statusItem.button?.toolTip = "Steward — Permissions Required"
            menuStatusItem.title = "● Permissions Required"
            menuToggleItem.title = "Grant Permissions to Start…"
        } else if !store.claudeHealthy {
            dotColor = NSColor.systemYellow
            statusItem.button?.toolTip = "Steward — Claude CLI Needs Attention"
            menuStatusItem.title = "● Claude CLI Issue"
            menuToggleItem.title = isActive ? "Pause Steward (Read-Only)" : "Resume Steward"
        } else if isActive {
            dotColor = NSColor.systemGreen
            let action = overlayController?.cursor.status
            statusItem.button?.toolTip = action ?? "Steward — Active"
            menuStatusItem.title = "● " + (action ?? "Active · Steward has control")
            menuToggleItem.title = "Pause Steward (Read-Only)"
        } else if !store.hostRunning {
            dotColor = NSColor.systemRed
            statusItem.button?.toolTip = "Steward — Host Offline"
            menuStatusItem.title = "● Host Offline"
            menuToggleItem.title = "Resume Steward"
        } else {
            dotColor = NSColor.systemYellow
            statusItem.button?.toolTip = "Steward — Paused (Read-Only)"
            menuStatusItem.title = "● Paused · Read-only"
            menuToggleItem.title = "Resume Steward"
        }
        statusDotView?.layer?.backgroundColor = dotColor.cgColor

        if let ka = store.keepAwake {
            switch ka.mode {
            case "full":
                menuKeepAwakeItem.title = "☀ Awake · Lid Closed OK"
            case "idle_only":
                menuKeepAwakeItem.title = "☀ Awake · Lid Open Only"
            case "safety_released":
                menuKeepAwakeItem.title = "⚠ Sleep Lock Released (Safety)"
            default:
                if !ka.enabled {
                    menuKeepAwakeItem.title = "☾ Keep-Awake: Off"
                } else if (ka.when ?? "tunnel") == "tunnel" && !(ka.tunnelActive ?? false) {
                    menuKeepAwakeItem.title = "☾ Keep-Awake: Standby (Tunnel Off)"
                } else {
                    menuKeepAwakeItem.title = "☾ Keep-Awake: Standby (Normal Sleep)"
                }
            }
        } else {
            menuKeepAwakeItem.title = "☾ Keep-Awake: Standby"
        }

        let pingSuffix: String = {
            if let lat = store.tunnelLatency, lat.isDisplayable, let rtt = lat.rttMs {
                return " · \(rtt)ms"
            }
            return ""
        }()
        menuTunnelItem.title = store.cloudflareConnected ? "✓ Cloudflare Tunnel: ON\(pingSuffix)" : store.cloudflareRunning ? "Cloudflare Tunnel: Connecting…" : "Cloudflare Tunnel: OFF"
        if !store.pairingCode.isEmpty {
            menuPairItem.title = "Copy Pairing Code (\(store.pairingCode))"
        }
        menuLaunchAtLoginItem.state = store.launchAtLoginEnabled ? .on : .off
        menuLaunchAtLoginItem.title = store.launchAtLoginRequiresApproval ? "Launch at Login (Approve…)" : "Launch at Login"
    }

    @objc func showMainWindow() {
        NSApp.activate(ignoringOtherApps: true)
        mainWindow.makeKeyAndOrderFront(nil)
        mainWindow.clearTextInputFocus()
    }

    @objc private func onToggleControl() {
        if !store.allPermissionsGranted {
            store.selectedTab = .permissions
            showMainWindow()
            return
        }
        if store.control?.state == "active" { overlayController?.cursor.clear() }
        store.toggleStewardActive()
    }

    @objc private func onToggleTunnel() {
        store.setCloudflareTunnel(enabled: !store.cloudflareRunning)
    }

    @objc private func onCopyPairing() {
        if !store.pairingCode.isEmpty {
            store.copy(store.pairingCode, label: "pairing code")
        }
    }

    @objc private func onToggleLaunchAtLogin() {
        if store.launchAtLoginRequiresApproval {
            store.openLoginItemsSettings()
            return
        }
        store.setLaunchAtLogin(!store.launchAtLoginEnabled)
    }

    @objc private func onCheckForUpdates() {
#if canImport(Sparkle)
        if let updater = updaterController {
            NSApp.activate(ignoringOtherApps: true)
            updater.checkForUpdates(nil)
        } else {
            store.showToast("Auto-updates are disabled in Steward Dev builds")
        }
#else
        store.showToast("Sparkle updates available in release builds (npm run release)")
#endif
    }

    @objc private func onQuit() {
        store.shutdownAll()
    }
}

@main
struct StewardAppMain {
    static func main() {
        MainActor.assumeIsolated {
            let app = NSApplication.shared
            app.setActivationPolicy(.regular)
            let delegate = StewardAppDelegate()
            app.delegate = delegate
            app.run()
        }
    }
}
