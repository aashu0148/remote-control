import AppKit
import Darwin
import Foundation

// MARK: - Daemon Output Capture & Safe Exit Interception

final class HelperCaptureContext {
    // The daemon serializes commands. Only its command thread reads or writes this field.
    var cursor: CursorAction?
    var active: Bool = false
    var stdoutLines: [String] = []
    var stderrChunks: [String] = []
    var overrideSpeed: String? = nil
    var overrideVerifyDelta: Bool? = nil
    var lastExitCode: Int32 = 0
}

let helperCaptureLock = NSLock()
let helperCapture = HelperCaptureContext()

func helperEmitStdout(_ line: String) {
    if helperCapture.active {
        helperCapture.stdoutLines.append(line)
    } else {
        print(line)
    }
}

func helperEmitStderr(_ message: String) {
    if helperCapture.active {
        helperCapture.stderrChunks.append(message)
    } else {
        if message.hasSuffix("\n") {
            fputs(message, stderr)
        } else {
            fputs("\(message)\n", stderr)
        }
    }
}

// MARK: - Action Speed Profiles (Fast / Balanced / Deliberate)

struct ActionSpeedProfile {
    let mode: String
    let pastePreKeyUs: useconds_t
    let pasteBeforeEnterUs: useconds_t
    let pasteBeforeRestoreUs: useconds_t
    let mediaBeforeRestoreUs: useconds_t
    let axWarmPollUs: useconds_t
    let axWarmMaxPolls: Int

    static let fast = ActionSpeedProfile(
        mode: "fast",
        pastePreKeyUs: 18_000,
        pasteBeforeEnterUs: 65_000,
        pasteBeforeRestoreUs: 110_000,
        mediaBeforeRestoreUs: 220_000,
        axWarmPollUs: 30_000,
        axWarmMaxPolls: 4
    )

    static let balanced = ActionSpeedProfile(
        mode: "balanced",
        pastePreKeyUs: 35_000,
        pasteBeforeEnterUs: 125_000,
        pasteBeforeRestoreUs: 210_000,
        mediaBeforeRestoreUs: 380_000,
        axWarmPollUs: 55_000,
        axWarmMaxPolls: 5
    )

    static let deliberate = ActionSpeedProfile(
        mode: "deliberate",
        pastePreKeyUs: 55_000,
        pasteBeforeEnterUs: 210_000,
        pasteBeforeRestoreUs: 340_000,
        mediaBeforeRestoreUs: 520_000,
        axWarmPollUs: 85_000,
        axWarmMaxPolls: 6
    )

    static func from(raw: String?) -> ActionSpeedProfile {
        switch (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "fast", "fastest":
            return .fast
        case "deliberate", "slow":
            return .deliberate
        default:
            return .balanced
        }
    }
}

private var cachedConfigSpeed: (mode: String, readAt: TimeInterval)? = nil

func currentActionSpeedProfile() -> ActionSpeedProfile {
    if let ov = helperCapture.overrideSpeed, !ov.isEmpty {
        return ActionSpeedProfile.from(raw: ov)
    }
    let env = ProcessInfo.processInfo.environment
    if let envSpeed = env["STEWARD_ACTION_SPEED"], !envSpeed.isEmpty {
        return ActionSpeedProfile.from(raw: envSpeed)
    }
    let now = Date().timeIntervalSince1970
    if let cached = cachedConfigSpeed, now - cached.readAt < 3.0 {
        return ActionSpeedProfile.from(raw: cached.mode)
    }
    let home = env["STEWARD_HOME"] ?? (NSHomeDirectory() + "/.steward")
    let cfgPath = home + "/config.json"
    if let data = try? Data(contentsOf: URL(fileURLWithPath: cfgPath)),
       let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
       let live = obj["live"] as? [String: Any],
       let speed = live["actionSpeed"] as? String {
        cachedConfigSpeed = (speed, now)
        return ActionSpeedProfile.from(raw: speed)
    }
    cachedConfigSpeed = ("balanced", now)
    return .balanced
}

func isUiDeltaVerificationEnabled() -> Bool {
    if let ov = helperCapture.overrideVerifyDelta {
        return ov
    }
    let env = ProcessInfo.processInfo.environment
    if let flag = env["STEWARD_VERIFY_UI_DELTA"] {
        return flag != "0" && flag.lowercased() != "false"
    }
    return true
}

// MARK: - Warm Electron Accessibility Tree Cache

private var warmElectronPids = Set<Int32>()

func isElectronPidWarm(_ pid: Int32?) -> Bool {
    guard let pid = pid, pid > 0 else { return false }
    if NSRunningApplication(processIdentifier: pid) == nil {
        warmElectronPids.remove(pid)
        return false
    }
    return warmElectronPids.contains(pid)
}

func markElectronPidWarm(_ pid: Int32?) {
    guard let pid = pid, pid > 0 else { return }
    warmElectronPids.insert(pid)
}

// MARK: - Persistent Unix Domain Socket Server & Fast Client Forwarding

struct HelperRpcRequest: Codable {
    let id: String?
    let args: [String]
    let speed: String?
    let verifyDelta: Bool?
}

struct HelperRpcResponse: Codable {
    let id: String?
    let exitCode: Int32
    let stdout: String
    let stderr: String
}

func defaultHelperSocketPath() -> String {
    let env = ProcessInfo.processInfo.environment
    if let explicit = env["STEWARD_HELPER_SOCK"], !explicit.isEmpty {
        return explicit
    }
    let home = env["STEWARD_HOME"] ?? (NSHomeDirectory() + "/.steward")
    return home + "/.helper.sock"
}

private func fillUnixSockAddr(_ path: String, into addr: inout sockaddr_un) -> Bool {
    let utf8 = Array(path.utf8CString)
    let maxLen = MemoryLayout.size(ofValue: addr.sun_path)
    guard utf8.count <= maxLen else { return false }
    addr.sun_family = sa_family_t(AF_UNIX)
    withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
        let raw = UnsafeMutableRawPointer(ptr).assumingMemoryBound(to: CChar.self)
        raw.initialize(repeating: 0, count: maxLen)
        for (i, ch) in utf8.enumerated() {
            raw[i] = ch
        }
    }
    return true
}

private func writeAllSocket(_ fd: Int32, _ data: Data) -> Bool {
    return data.withUnsafeBytes { buf -> Bool in
        guard let base = buf.baseAddress else { return true }
        var sent = 0
        while sent < data.count {
            let n = Darwin.write(fd, base.advanced(by: sent), data.count - sent)
            if n > 0 {
                sent += n
            } else if n == -1 && errno == EINTR {
                continue
            } else {
                return false
            }
        }
        return true
    }
}

private func readLineFromSocket(_ fd: Int32, maxBytes: Int = 2 * 1024 * 1024) -> Data? {
    var accumulated = Data()
    var chunk = [UInt8](repeating: 0, count: 8192)
    while accumulated.count < maxBytes {
        let n = Darwin.read(fd, &chunk, chunk.count)
        if n > 0 {
            if let nlIdx = chunk[0..<n].firstIndex(of: 0x0A) {
                accumulated.append(contentsOf: chunk[0..<nlIdx])
                return accumulated
            }
            accumulated.append(contentsOf: chunk[0..<n])
        } else if n == 0 {
            return accumulated.isEmpty ? nil : accumulated
        } else if errno == EINTR {
            continue
        } else {
            return nil
        }
    }
    return accumulated
}

/// Fast client auto-forwarder: if `$STEWARD_HOME/.helper.sock` is alive, forwards CLI args over
/// the warm Unix socket in <2 ms instead of initializing cold AX / Vision state.
func tryForwardViaUnixSocket(_ rawArgs: [String]) -> Int32? {
    guard rawArgs.count >= 2 else { return nil }
    let env = ProcessInfo.processInfo.environment
    if env["STEWARD_HELPER_NO_SOCKET"] == "1" { return nil }

    let cmd = rawArgs[1]
    if cmd == "serve" || cmd == "match-click-element" || cmd == "match-window-menu" {
        return nil
    }

    let sockPath = defaultHelperSocketPath()
    guard FileManager.default.fileExists(atPath: sockPath) else { return nil }

    let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
    if fd < 0 { return nil }
    defer { Darwin.close(fd) }

    var addr = sockaddr_un()
    guard fillUnixSockAddr(sockPath, into: &addr) else { return nil }

    let connectRes = withUnsafePointer(to: &addr) { ptr -> Int32 in
        let sockPtr = UnsafeRawPointer(ptr).assumingMemoryBound(to: sockaddr.self)
        return Darwin.connect(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
    }
    if connectRes != 0 {
        return nil
    }

    var forwarded = Array(rawArgs.dropFirst())
    if pointerCommands.contains(cmd) { forwarded[0] = "safe-" + cmd }
    let req = HelperRpcRequest(
        id: "cli",
        args: forwarded,
        speed: env["STEWARD_ACTION_SPEED"],
        verifyDelta: env["STEWARD_VERIFY_UI_DELTA"] != nil ? (env["STEWARD_VERIFY_UI_DELTA"] != "0") : nil
    )
    guard let payload = try? JSONEncoder().encode(req) else { return nil }
    var framed = payload
    framed.append(0x0A)
    guard writeAllSocket(fd, framed),
          let lineData = readLineFromSocket(fd, maxBytes: 8 * 1024 * 1024),
          let resp = try? JSONDecoder().decode(HelperRpcResponse.self, from: lineData) else {
        // Once a mutation may have reached the daemon, never repeat it locally.
        if ["list-windows", "inspect-ui", "read-ax", "verify-focus", "idle-time", "screen-bounds"].contains(cmd) { return nil }
        helperEmitStdout(#"{"ok":false,"clicked":false,"reason":"unverified","error":"Helper reply lost. Do not retry."}"#)
        return 4
    }

    if !resp.stdout.isEmpty {
        print(resp.stdout)
    }
    if !resp.stderr.isEmpty {
        if resp.stderr.hasSuffix("\n") {
            fputs(resp.stderr, stderr)
        } else {
            fputs("\(resp.stderr)\n", stderr)
        }
    }
    return resp.exitCode
}

func runHelperDaemonServer(socketPath: String) -> Int32 {
    signal(SIGPIPE, SIG_IGN)
    let dir = (socketPath as NSString).deletingLastPathComponent
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    unlink(socketPath)

    let serverFd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
    guard serverFd >= 0 else {
        fputs("Failed to create AF_UNIX socket\n", stderr)
        return 1
    }

    var addr = sockaddr_un()
    guard fillUnixSockAddr(socketPath, into: &addr) else {
        fputs("Socket path too long: \(socketPath)\n", stderr)
        Darwin.close(serverFd)
        return 1
    }

    let bindRes = withUnsafePointer(to: &addr) { ptr -> Int32 in
        let sockPtr = UnsafeRawPointer(ptr).assumingMemoryBound(to: sockaddr.self)
        return Darwin.bind(serverFd, sockPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
    }
    guard bindRes == 0 else {
        fputs("Failed to bind socket at \(socketPath): errno=\(errno)\n", stderr)
        Darwin.close(serverFd)
        return 1
    }
    chmod(socketPath, 0o600)

    guard Darwin.listen(serverFd, 32) == 0 else {
        fputs("Failed to listen on \(socketPath)\n", stderr)
        Darwin.close(serverFd)
        unlink(socketPath)
        return 1
    }

    let readyJson = "{\"event\":\"ready\",\"socket\":\"\(socketPath)\",\"pid\":\(getpid())}\n"
    readyJson.withCString { ptr in
        _ = Darwin.write(STDOUT_FILENO, ptr, strlen(ptr))
    }

    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    let decoder = JSONDecoder()

    while true {
        var clientAddr = sockaddr_un()
        var clientLen = socklen_t(MemoryLayout<sockaddr_un>.size)
        let clientFd = withUnsafeMutablePointer(to: &clientAddr) { ptr -> Int32 in
            let sockPtr = UnsafeMutableRawPointer(ptr).assumingMemoryBound(to: sockaddr.self)
            return Darwin.accept(serverFd, sockPtr, &clientLen)
        }
        if clientFd < 0 {
            if errno == EINTR { continue }
            break
        }

        autoreleasepool {
            defer { Darwin.close(clientFd) }
            guard let lineData = readLineFromSocket(clientFd),
                  let req = try? decoder.decode(HelperRpcRequest.self, from: lineData) else {
                return
            }

            if req.args.first == "shutdown" {
                let bye = HelperRpcResponse(id: req.id, exitCode: 0, stdout: "{\"ok\":true}", stderr: "")
                if let out = try? encoder.encode(bye) {
                    var framed = out
                    framed.append(0x0A)
                    _ = writeAllSocket(clientFd, framed)
                }
                Darwin.close(clientFd)
                Darwin.close(serverFd)
                unlink(socketPath)
                Darwin.exit(0)
            }

            // accept() blocks the main run loop. Drain pending workspace events
            // so runningApplications and frontmostApplication reflect launches,
            // quits and Space changes since the previous request.
            CFRunLoopRunInMode(.defaultMode, 0.002, false)
            helperCaptureLock.lock()
            helperCapture.active = true
            helperCapture.stdoutLines.removeAll(keepingCapacity: true)
            helperCapture.stderrChunks.removeAll(keepingCapacity: true)
            helperCapture.overrideSpeed = req.speed
            helperCapture.overrideVerifyDelta = req.verifyDelta
            helperCapture.lastExitCode = 0

            let fullArgs = ["steward-helper"] + req.args
            let code = dispatchHelperCommand(fullArgs)
            let finalCode = code != 0 ? code : helperCapture.lastExitCode
            let outStr = helperCapture.stdoutLines.joined(separator: "\n")
            let errStr = helperCapture.stderrChunks.joined(separator: "\n")

            helperCapture.active = false
            helperCapture.overrideSpeed = nil
            helperCapture.overrideVerifyDelta = nil
            helperCaptureLock.unlock()

            let resp = HelperRpcResponse(id: req.id, exitCode: finalCode, stdout: outStr, stderr: errStr)
            if let encoded = try? encoder.encode(resp) {
                var framed = encoded
                framed.append(0x0A)
                _ = writeAllSocket(clientFd, framed)
            }
        }
    }

    Darwin.close(serverFd)
    unlink(socketPath)
    return 0
}

// MARK: - Execution feedback. No coordinates are inferred from the system pointer.

private final class LocalCursorSession: NSObject, URLSessionTaskDelegate {
    // Never forward the internal token outside the local endpoint.
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

final class CursorAction {
    private static let session = URLSession(configuration: .ephemeral, delegate: LocalCursorSession(), delegateQueue: nil)
    private let request: URLRequest?
    private let requiresHost: Bool
    private let fields: [String: Any]
    private var heartbeat: DispatchSourceTimer?
    private let lock = NSLock()
    private var cancelled = false

    init(_ kind: String, _ method: String, windowId: String? = nil, point: CGPoint? = nil) {
        var body: [String: Any] = ["kind": kind, "method": method, "actionId": UUID().uuidString]
        body["windowId"] = windowId
        body["x"] = point?.x
        body["y"] = point?.y
        fields = body

        let env = ProcessInfo.processInfo.environment
        let home = env["STEWARD_HOME"] ?? NSHomeDirectory() + "/.steward"
        let token = (env["STEWARD_INTERNAL_TOKEN"] ?? (try? String(contentsOfFile: home + "/.internal-token", encoding: .utf8)) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        requiresHost = env["STEWARD_INTERNAL_TOKEN"] != nil || (env["STEWARD_ENFORCE_LIVE_PAUSE"] == "1" && !token.isEmpty)
        let base = env["STEWARD_LOCAL_URL"] ?? "http://127.0.0.1:8443"
        guard !token.isEmpty, let url = URL(string: base + "/internal/cursor"),
              url.scheme == "http", let host = url.host, ["127.0.0.1", "localhost", "[::1]"].contains(host) else {
            request = nil
            return
        }
        var req = URLRequest(url: url, timeoutInterval: 0.4)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(token, forHTTPHeaderField: "x-steward-internal-token")
        request = req
    }

    // The helper is also a standalone CLI. Without host credentials, still enforce
    // the same pointer-free routes. An authenticated refusal always blocks input.
    @discardableResult
    private func post(_ phase: String, reason: String? = nil) -> Bool {
        guard var req = request else { return !requiresHost }
        var body = fields
        body["phase"] = phase
        body["reason"] = reason
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        let done = DispatchSemaphore(value: 0)
        let task = Self.session.dataTask(with: req) { _, _, _ in done.signal() }
        task.resume()
        guard done.wait(timeout: .now() + 0.5) == .success else {
            task.cancel()
            return false
        }
        guard let status = (task.response as? HTTPURLResponse)?.statusCode else {
            return !requiresHost
        }
        return (200..<300).contains(status)
    }

    // Recheck before any delayed side effect (paste, Enter, AX dispatch). If the
    // host retired this action on stop/pause it will reject the heartbeat.
    func canContinue() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if cancelled { return false }
        cancelled = !post("heartbeat")
        return !cancelled
    }

    func begin() -> Bool {
        helperCapture.cursor = self
        guard post("start") else {
            helperEmitStdout(#"{"ok":false,"clicked":false,"refused":true,"reason":"control_unavailable","error":"Paused or unable to confirm control."}"#)
            helperCapture.lastExitCode = 4
            return false
        }
        if request != nil {
            let timer = DispatchSource.makeTimerSource(queue: .global())
            timer.schedule(deadline: .now() + 1, repeating: 1)
            timer.setEventHandler { [weak self] in _ = self?.canContinue() }
            heartbeat = timer
            timer.resume()
        }
        return true
    }

    func finish(_ phase: String, reason: String? = nil) {
        helperCapture.cursor = self
        heartbeat?.cancel()
        heartbeat = nil
        lock.lock()
        defer { lock.unlock() }
        cancelled = true
        post(phase, reason: reason)
    }

    deinit { heartbeat?.cancel() }
}

@discardableResult
func skipPointerAction(_ kind: String, windowId: String? = nil) -> Int32 {
    let message = "Skipped \(kind). It needs your mouse."
    CursorAction(kind, "no_mouse", windowId: windowId).finish("skipped", reason: "requires_system_pointer")
    helperEmitStdout(#"{"ok":false,"refused":true,"clicked":false,"skipped":true,"method":"no_mouse","reason":"requires_system_pointer","error":"\#(message)"}"#)
    helperEmitStderr(message)
    helperCapture.lastExitCode = 4
    return 4
}

func withCursorStatus(_ kind: String, method: String, windowId: String?, perform: () -> Int32) -> Int32 {
    let action = CursorAction(kind, method, windowId: windowId)
    guard action.begin() else { return 4 }
    let code = perform()
    action.finish(code == 0 ? "accepted" : "failed", reason: code == 0 ? nil : "action_refused")
    return code
}
