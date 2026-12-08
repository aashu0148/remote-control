import Darwin
import Dispatch
import Foundation
import IOKit
import IOKit.ps
import IOKit.pwr_mgt

/// Minimal, crash-safe root helper for Steward lid-closed (clamshell) keep-awake.
///
/// Installed at /usr/local/libexec/steward-sleep-guard (owned by root:wheel, mode 0755)
/// and invoked via a narrow /etc/sudoers.d/steward-keepawake rule.
///
/// Design invariants:
/// - Only executes `/usr/bin/pmset` with hardcoded argument arrays (`["-a", "disablesleep", "1"]` or `"0"`).
/// - In `hold <pid>` mode, sets `disablesleep 1` AND installs 4 redundant dead-man's switches:
///   1. Stdin EOF or `"release"` line from parent Steward host
///   2. Kernel kqueue process-exit notification (`DispatchSource.makeProcessSource`) for `<pid>`
///   3. POSIX signal handlers (`SIGTERM`, `SIGINT`, `SIGHUP`)
///   4. Periodic 2-second liveness & emergency critical-thermal-while-lid-closed safety check
/// - On ANY trigger, immediately restores `/usr/bin/pmset -a disablesleep 0` and exits cleanly.

private let GUARD_VERSION = "2"
private let PMSET_PATH = "/usr/bin/pmset"

struct PowerStatePayload: Encodable {
    let sleepDisabled: Bool
    let lidClosed: Bool
    let thermalState: String
    let powerSource: String
    let batteryPercent: Int?
}

private func runPmsetDisableSleep(_ disable: Bool) -> Bool {
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: PMSET_PATH)
    proc.arguments = ["-a", "disablesleep", disable ? "1" : "0"]
    proc.standardOutput = FileHandle.nullDevice
    proc.standardError = FileHandle.nullDevice
    do {
        try proc.run()
        proc.waitUntilExit()
        return proc.terminationStatus == 0
    } catch {
        return false
    }
}

private func readSleepDisabled() -> Bool {
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: PMSET_PATH)
    proc.arguments = ["-g"]
    let pipe = Pipe()
    proc.standardOutput = pipe
    proc.standardError = FileHandle.nullDevice
    do {
        try proc.run()
        proc.waitUntilExit()
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        if let str = String(data: data, encoding: .utf8) {
            for line in str.split(separator: "\n") {
                let trimmed = line.trimmingCharacters(in: .whitespaces)
                if trimmed.hasPrefix("SleepDisabled") {
                    let parts = trimmed.split(whereSeparator: { $0.isWhitespace })
                    if parts.count >= 2, parts[1] == "1" {
                        return true
                    }
                    return false
                }
            }
        }
    } catch {
        // ignore
    }
    return false
}

private func readLidClosed() -> Bool {
    let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))
    guard service != 0 else { return false }
    defer { IOObjectRelease(service) }
    if let prop = IORegistryEntryCreateCFProperty(
        service,
        "AppleClamshellState" as CFString,
        kCFAllocatorDefault,
        0
    )?.takeRetainedValue() as? Bool {
        return prop
    }
    return false
}

private func readThermalStateString() -> String {
    switch ProcessInfo.processInfo.thermalState {
    case .nominal: return "nominal"
    case .fair: return "fair"
    case .serious: return "serious"
    case .critical: return "critical"
    @unknown default: return "unknown"
    }
}

private func readPowerSource() -> (source: String, batteryPercent: Int?) {
    var source = "unknown"
    var pct: Int? = nil
    guard let snap = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
          let list = IOPSCopyPowerSourcesList(snap)?.takeRetainedValue() as? [CFTypeRef] else {
        return (source, pct)
    }
    for item in list {
        guard let desc = IOPSGetPowerSourceDescription(snap, item)?.takeUnretainedValue() as? [String: Any] else {
            continue
        }
        if let state = desc[kIOPSPowerSourceStateKey as String] as? String {
            source = (state == kIOPSACPowerValue) ? "ac" : "battery"
        }
        if let cur = desc[kIOPSCurrentCapacityKey as String] as? Int,
           let maxCap = desc[kIOPSMaxCapacityKey as String] as? Int,
           maxCap > 0 {
            pct = Int(round(Double(cur) * 100.0 / Double(maxCap)))
        }
    }
    return (source, pct)
}

private func isPidAlive(_ pid: pid_t) -> Bool {
    if pid <= 1 { return false }
    if kill(pid, 0) == 0 { return true }
    return errno == EPERM
}

private func emitJSONLine(_ dict: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
       let line = String(data: data, encoding: .utf8) {
        print(line)
        fflush(stdout)
    }
}

private final class SleepHoldController {
    private let targetPid: pid_t
    private let lock = NSLock()
    private var released = false
    private var assertionID: IOPMAssertionID = 0
    private var hasAssertion = false
    private var displayAssertionID: IOPMAssertionID = 0
    private var hasDisplayAssertion = false
    private var procSource: DispatchSourceProcess?
    private var sigSources: [DispatchSourceSignal] = []
    private var watchdogTimer: DispatchSourceTimer?
    private var criticalLidClosedSeconds = 0

    init(targetPid: pid_t) {
        self.targetPid = targetPid
    }

    func run() -> Never {
        guard geteuid() == 0 else {
            fputs("steward-sleep-guard hold requires root privileges\n", stderr)
            exit(1)
        }
        guard isPidAlive(targetPid) else {
            fputs("target pid \(targetPid) is not running\n", stderr)
            exit(2)
        }

        // Ignore default signal actions so DispatchSource handlers run cleanly.
        signal(SIGTERM, SIG_IGN)
        signal(SIGINT, SIG_IGN)
        signal(SIGHUP, SIG_IGN)
        signal(SIGPIPE, SIG_IGN)

        let queue = DispatchQueue(label: "com.steward.sleep-guard")

        for sig in [SIGTERM, SIGINT, SIGHUP] {
            let src = DispatchSource.makeSignalSource(signal: sig, queue: queue)
            src.setEventHandler { [weak self] in
                self?.releaseAndExit(reason: "signal_\(sig)")
            }
            src.resume()
            sigSources.append(src)
        }

        // Kernel-level exit notification for target Steward host PID
        let procSrc = DispatchSource.makeProcessSource(
            identifier: targetPid,
            eventMask: .exit,
            queue: queue
        )
        procSrc.setEventHandler { [weak self] in
            self?.releaseAndExit(reason: "target_pid_exited")
        }
        procSrc.resume()
        procSource = procSrc

        // Acquire system-wide clamshell sleep disable + local IOPMAssertion
        guard runPmsetDisableSleep(true) else {
            fputs("failed to set pmset disablesleep 1\n", stderr)
            exit(3)
        }

        let assertionRes = IOPMAssertionCreateWithName(
            kIOPMAssertionTypePreventUserIdleSystemSleep as CFString,
            IOPMAssertionLevel(kIOPMAssertionLevelOn),
            "Steward active control session (clamshell guard)" as CFString,
            &assertionID
        )
        if assertionRes == kIOReturnSuccess {
            hasAssertion = true
        }

        let displayRes = IOPMAssertionCreateWithName(
            kIOPMAssertionTypePreventUserIdleDisplaySleep as CFString,
            IOPMAssertionLevel(kIOPMAssertionLevelOn),
            "Steward active control session (display awake)" as CFString,
            &displayAssertionID
        )
        if displayRes == kIOReturnSuccess {
            hasDisplayAssertion = true
        }

        // Re-check target PID right after enabling in case it exited during startup race
        if !isPidAlive(targetPid) {
            releaseAndExit(reason: "target_pid_exited_during_acquire")
        }

        emitJSONLine([
            "event": "acquired",
            "sleepDisabled": true,
            "pid": Int(targetPid),
        ])

        // Dedicated blocking stdin monitor: parent closing pipe or writing "release" unlocks immediately
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            var buffer = [UInt8](repeating: 0, count: 256)
            var pending = ""
            while true {
                let n = read(STDIN_FILENO, &buffer, buffer.count)
                if n <= 0 {
                    self?.releaseAndExit(reason: "stdin_eof")
                    return
                }
                if let chunk = String(bytes: buffer[0..<n], encoding: .utf8) {
                    pending += chunk
                    if pending.lowercased().contains("release") || pending.lowercased().contains("quit") {
                        self?.releaseAndExit(reason: "stdin_release")
                        return
                    }
                    if pending.count > 1024 {
                        pending = String(pending.suffix(128))
                    }
                }
            }
        }

        // Redundant 2s watchdog for PID liveness & emergency hardware thermal safety
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + 2.0, repeating: 2.0)
        timer.setEventHandler { [weak self] in
            guard let self = self else { return }
            if !isPidAlive(self.targetPid) {
                self.releaseAndExit(reason: "watchdog_pid_dead")
            }
            // Last-resort hardware thermal failsafe if host process is hung while lid is closed
            if readLidClosed() && ProcessInfo.processInfo.thermalState == .critical {
                self.criticalLidClosedSeconds += 2
                if self.criticalLidClosedSeconds >= 10 {
                    self.releaseAndExit(reason: "emergency_thermal_critical_lid_closed")
                }
            } else {
                self.criticalLidClosedSeconds = 0
            }
        }
        timer.resume()
        watchdogTimer = timer

        dispatchMain()
    }

    func releaseAndExit(reason: String) -> Never {
        lock.lock()
        if released {
            lock.unlock()
            exit(0)
        }
        released = true
        lock.unlock()

        _ = runPmsetDisableSleep(false)
        if hasDisplayAssertion {
            IOPMAssertionRelease(displayAssertionID)
            hasDisplayAssertion = false
        }
        if hasAssertion {
            IOPMAssertionRelease(assertionID)
            hasAssertion = false
        }
        emitJSONLine([
            "event": "released",
            "sleepDisabled": false,
            "reason": reason,
        ])
        exit(0)
    }
}

let args = CommandLine.arguments
guard args.count >= 2 else {
    fputs("Usage: steward-sleep-guard <ping|version|status|release|hold <pid>>\n", stderr)
    exit(1)
}

switch args[1] {
case "ping":
    print("ok")
    fflush(stdout)
    exit(0)

case "version":
    print(GUARD_VERSION)
    fflush(stdout)
    exit(0)

case "status":
    let power = readPowerSource()
    let payload = PowerStatePayload(
        sleepDisabled: readSleepDisabled(),
        lidClosed: readLidClosed(),
        thermalState: readThermalStateString(),
        powerSource: power.source,
        batteryPercent: power.batteryPercent
    )
    let enc = JSONEncoder()
    if let data = try? enc.encode(payload), let str = String(data: data, encoding: .utf8) {
        print(str)
        fflush(stdout)
    }
    exit(0)

case "release":
    guard geteuid() == 0 else {
        fputs("steward-sleep-guard release requires root privileges\n", stderr)
        exit(1)
    }
    let ok = runPmsetDisableSleep(false)
    emitJSONLine([
        "event": "released",
        "sleepDisabled": false,
        "ok": ok,
    ])
    exit(ok ? 0 : 1)

case "hold":
    guard args.count == 3, let pidVal = Int32(args[2]), pidVal > 1 else {
        fputs("Usage: steward-sleep-guard hold <pid>\n", stderr)
        exit(1)
    }
    let controller = SleepHoldController(targetPid: pidVal)
    controller.run()

default:
    fputs("Unknown subcommand: \(args[1])\n", stderr)
    exit(1)
}
