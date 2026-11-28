import Darwin
import Foundation
import IOKit
import IOKit.pwr_mgt

// herdr-lock-screen-detach — Pure Foundation + IOKit macOS watcher that cleanly detaches
// local GUI terminal `herdr` TUI clients on macOS Lock Screen or system sleep.
//
// Why SIGTERM is clean and safe:
//   Herdr's TUI client (`src/client/mod.rs`) traps SIGTERM/SIGHUP, sends
//   `ClientMessage::Detach`, restores the terminal via `TerminalGuard::restore()`,
//   and exits 0. `herdr server` and all running panes/agents remain completely untouched.
//
// Why zero AppKit:
//   `DistributedNotificationCenter` (Foundation) + `IORegisterForSystemPower` (IOKit)
//   deliver Lock Screen and sleep notifications directly via CFRunLoop without connecting
//   to WindowServer or initializing NSApplication (~2-6 MB RSS, 0.0% idle CPU).
//
// Security & reload invariants:
//   - Pre-signal kernel verification: re-checks `proc_pidpath()` (unforgeable executable
//     basename == "herdr") and `proc_pidinfo(PROC_PIDTBSDINFO)` (same UID + valid TTY)
//     microseconds before `kill(pid, SIGTERM)` to prevent argv[0] spoofing & PID reuse.
//   - `--lock-file <path>`: opens with `O_NOFOLLOW | O_CLOEXEC` (0600) in a 0700 state dir
//     and acquires non-blocking BSD `flock(LOCK_EX | LOCK_NB)`; exits 75 (EX_TEMPFAIL)
//     when another live watcher holds the lock for seamless Magpie hot-reload handover.
//   - `--watch-parent`: monitors BOTH stdin pipe EOF and `kqueue` parent PID exit
//     (`EVFILT_PROC NOTE_EXIT`), guaranteeing zero orphans even if parent is SIGKILLed.

private let versionString = "1.1.0"
private let exitCodeLockBusy: Int32 = 75 // EX_TEMPFAIL — another watcher still holds lock

// From <IOKit/IOMessage.h>: iokit_common_msg(msg) = 0xe0000000 | msg
private let kIOMsgCanSystemSleep: UInt32 = 0xe000_0270
private let kIOMsgSystemWillSleep: UInt32 = 0xe000_0280

// Avoid Darwin.flock struct/function name collision in Swift.
@_silgen_name("flock")
private func bsdFlock(_ fd: Int32, _ operation: Int32) -> Int32

struct ProcEntry {
    let pid: pid_t
    let ppid: pid_t
    let tty: String
    let command: String
}

let globalValueFlags: Set<String> = [
    "--session", "-s",
    "--socket",
    "--config", "-c",
    "--remote",
    "--remote-keybindings",
    "--machine",
    "--host",
    "--target",
]

let infoOnlyFlags: Set<String> = [
    "--version", "-V",
    "--help", "-h",
    "--skill",
    "--default-config",
]

let remoteAncestorNames: Set<String> = [
    "sshd",
    "sshd-session",
    "sshd-keygen-wrapper",
    "mosh-server",
]

func stripGlobalFlags(_ args: [String]) -> [String] {
    var i = 0
    while i < args.count && args[i].hasPrefix("-") {
        let tok = args[i]
        if infoOnlyFlags.contains(tok) {
            return [tok]
        }
        if tok.contains("=") {
            i += 1
            continue
        }
        if globalValueFlags.contains(tok) {
            i += 2
            continue
        }
        i += 1
    }
    if i >= args.count {
        return []
    }
    return Array(args[i...])
}

func isInteractiveHerdrTuiCommand(_ command: String) -> Bool {
    let tokens = command.split(whereSeparator: { $0.isWhitespace }).map(String.init)
    guard let first = tokens.first else { return false }
    let exe = URL(fileURLWithPath: first).lastPathComponent
    guard exe == "herdr" else { return false }

    let tail = stripGlobalFlags(Array(tokens.dropFirst()))
    if tail.isEmpty {
        return true
    }
    if tail.count >= 2 && tail[0] == "session" && tail[1] == "attach" {
        return true
    }
    return false
}

func hasLocalTty(_ tty: String) -> Bool {
    let trimmed = tty.trimmingCharacters(in: .whitespacesAndNewlines)
    return !trimmed.isEmpty && trimmed != "??" && trimmed != "?"
}

func hasRemoteAncestor(pid: pid_t, allProcs: [pid_t: (ppid: pid_t, comm: String)]) -> Bool {
    var cur = pid
    var visited = Set<pid_t>()
    for _ in 0..<64 {
        if cur <= 1 || visited.contains(cur) {
            break
        }
        visited.insert(cur)
        guard let info = allProcs[cur] else { break }
        let base = URL(fileURLWithPath: info.comm).lastPathComponent
        if remoteAncestorNames.contains(base) {
            return true
        }
        cur = info.ppid
    }
    return false
}

/// Kernel-level pre-signal verification to defeat argv[0] spoofing and PID-reuse TOCTOU:
/// confirms the PID still belongs to `expectedUid`, has an active controlling TTY,
/// and its real vnode executable path has basename == "herdr".
func verifyKernelHerdrProcess(pid: pid_t, expectedUid: uid_t) -> Bool {
    var bsdInfo = proc_bsdinfo()
    let infoSize = Int32(MemoryLayout<proc_bsdinfo>.stride)
    let got = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &bsdInfo, infoSize)
    guard got == infoSize else { return false }
    guard bsdInfo.pbi_uid == expectedUid else { return false }
    let noDev = UInt32(bitPattern: -1)
    guard bsdInfo.e_tdev != noDev && bsdInfo.e_tdev != 0 else { return false }

    var pathBuf = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
    let pathLen = proc_pidpath(pid, &pathBuf, UInt32(pathBuf.count))
    guard pathLen > 0 else { return false }
    let realPath = String(cString: pathBuf)
    return URL(fileURLWithPath: realPath).lastPathComponent == "herdr"
}

func runPs(_ arguments: [String], timeoutSeconds: TimeInterval = 3.0) -> String {
    let task = Process()
    task.executableURL = URL(fileURLWithPath: "/bin/ps")
    task.arguments = arguments
    let pipe = Pipe()
    task.standardOutput = pipe
    task.standardError = FileHandle.nullDevice
    do {
        try task.run()
    } catch {
        return ""
    }
    let sem = DispatchSemaphore(value: 0)
    var outData = Data()
    DispatchQueue.global(qos: .utility).async {
        outData = pipe.fileHandleForReading.readDataToEndOfFile()
        task.waitUntilExit()
        sem.signal()
    }
    if sem.wait(timeout: .now() + timeoutSeconds) == .timedOut {
        task.terminate()
        return ""
    }
    return String(data: outData, encoding: .utf8) ?? ""
}

func parseAllAncestors(_ output: String) -> [pid_t: (ppid: pid_t, comm: String)] {
    var map: [pid_t: (ppid: pid_t, comm: String)] = [:]
    for rawLine in output.split(whereSeparator: \.isNewline) {
        let line = rawLine.trimmingCharacters(in: .whitespaces)
        if line.isEmpty { continue }
        let parts = line.split(maxSplits: 2, omittingEmptySubsequences: true, whereSeparator: \.isWhitespace)
        guard parts.count == 3,
              let pid = pid_t(parts[0]),
              let ppid = pid_t(parts[1]) else { continue }
        map[pid] = (ppid: ppid, comm: String(parts[2]))
    }
    return map
}

func parseUserProcs(_ output: String) -> [ProcEntry] {
    var result: [ProcEntry] = []
    for rawLine in output.split(whereSeparator: \.isNewline) {
        let line = rawLine.trimmingCharacters(in: .whitespaces)
        if line.isEmpty { continue }
        let parts = line.split(maxSplits: 3, omittingEmptySubsequences: true, whereSeparator: \.isWhitespace)
        guard parts.count == 4,
              let pid = pid_t(parts[0]),
              let ppid = pid_t(parts[1]) else { continue }
        result.append(ProcEntry(
            pid: pid,
            ppid: ppid,
            tty: String(parts[2]),
            command: String(parts[3])
        ))
    }
    return result
}

func selectLocalGuiHerdrClients(
    userProcs: [ProcEntry],
    allAncestors: [pid_t: (ppid: pid_t, comm: String)],
    selfPid: pid_t
) -> [ProcEntry] {
    return userProcs.filter { proc in
        guard proc.pid != selfPid else { return false }
        guard hasLocalTty(proc.tty) else { return false }
        guard isInteractiveHerdrTuiCommand(proc.command) else { return false }
        guard !hasRemoteAncestor(pid: proc.pid, allProcs: allAncestors) else { return false }
        return true
    }
}

func timestampNow() -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime]
    formatter.timeZone = TimeZone.current
    return formatter.string(from: Date())
}

func logLine(_ message: String) {
    let line = "[\(timestampNow())] \(message)\n"
    if let data = line.data(using: .utf8) {
        FileHandle.standardOutput.write(data)
    }
}

func detachLocalHerdrClients(reason: String, dryRun: Bool) {
    let uid = getuid()
    let userOut = runPs(["-u", "\(uid)", "-o", "pid=,ppid=,tty=,command="])
    let allOut = runPs(["-ax", "-o", "pid=,ppid=,comm="])
    let userProcs = parseUserProcs(userOut)
    let allAncestors = parseAllAncestors(allOut)
    let candidates = selectLocalGuiHerdrClients(
        userProcs: userProcs,
        allAncestors: allAncestors,
        selfPid: getpid()
    )

    let targets = candidates.filter { proc in
        verifyKernelHerdrProcess(pid: proc.pid, expectedUid: uid)
    }

    if targets.isEmpty {
        logLine("[\(reason)] no local GUI herdr TUI clients attached")
        return
    }

    var detached: [String] = []
    var failed: [String] = []
    for proc in targets {
        let desc = "pid=\(proc.pid) tty=\(proc.tty) cmd=\(proc.command)"
        if dryRun {
            detached.append(desc)
            continue
        }
        // Final kernel check right before signaling to eliminate PID-reuse TOCTOU.
        guard verifyKernelHerdrProcess(pid: proc.pid, expectedUid: uid) else {
            continue
        }
        if Darwin.kill(proc.pid, SIGTERM) == 0 {
            detached.append(desc)
        } else {
            let err = errno
            if err != ESRCH {
                failed.append("\(desc) errno=\(err)")
            }
        }
    }

    let verb = dryRun ? "[dry-run] would SIGTERM" : "sent SIGTERM to"
    logLine("[\(reason)] \(verb) \(detached.count) local herdr client(s): \(detached.joined(separator: "; "))")
    if !failed.isEmpty {
        logLine("[\(reason)] failed: \(failed.joined(separator: "; "))")
    }
}

func acquireLockFile(_ path: String) -> Int32 {
    let url = URL(fileURLWithPath: path)
    let parentDir = url.deletingLastPathComponent()
    try? FileManager.default.createDirectory(
        at: parentDir,
        withIntermediateDirectories: true,
        attributes: [.posixPermissions: 0o700]
    )

    let fd = Darwin.open(path, O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, S_IRUSR | S_IWUSR)
    if fd < 0 {
        let err = errno
        fputs("herdr-lock-screen-detach: failed to open lock file '\(path)' (errno=\(err))\n", stderr)
        exit(1)
    }
    if bsdFlock(fd, LOCK_EX | LOCK_NB) != 0 {
        let err = errno
        Darwin.close(fd)
        if err == EWOULDBLOCK || err == EAGAIN {
            logLine("lock busy at \(path); exiting with code \(exitCodeLockBusy) for clean handover")
            exit(exitCodeLockBusy)
        }
        fputs("herdr-lock-screen-detach: flock failed on '\(path)' (errno=\(err))\n", stderr)
        exit(1)
    }
    _ = Darwin.ftruncate(fd, 0)
    let meta = "pid=\(getpid())\nppid=\(getppid())\nstarted=\(timestampNow())\n"
    _ = meta.withCString { ptr in
        Darwin.write(fd, ptr, strlen(ptr))
    }
    return fd
}

final class LockScreenDetachObserver: NSObject {
    private var lastTrigger: Date = .distantPast
    private let debounceSeconds: TimeInterval
    private let dryRun: Bool
    var powerRootPort: io_connect_t = 0

    init(dryRun: Bool, debounceSeconds: TimeInterval) {
        self.dryRun = dryRun
        self.debounceSeconds = debounceSeconds
    }

    @objc func handleScreenLocked(_ notification: Notification) {
        trigger(reason: "screenIsLocked")
    }

    func handleWillSleep(notificationID: Int) {
        defer {
            if powerRootPort != 0 {
                IOAllowPowerChange(powerRootPort, notificationID)
            }
        }
        trigger(reason: "willSleep")
    }

    func handleCanSystemSleep(notificationID: Int) {
        if powerRootPort != 0 {
            IOAllowPowerChange(powerRootPort, notificationID)
        }
    }

    private func trigger(reason: String) {
        let now = Date()
        if now.timeIntervalSince(lastTrigger) < debounceSeconds {
            return
        }
        lastTrigger = now
        detachLocalHerdrClients(reason: reason, dryRun: dryRun)
    }
}

private func powerCallback(
    refCon: UnsafeMutableRawPointer?,
    service: io_service_t,
    messageType: UInt32,
    messageArgument: UnsafeMutableRawPointer?
) {
    guard let refCon = refCon else { return }
    let observer = Unmanaged<LockScreenDetachObserver>.fromOpaque(refCon).takeUnretainedValue()
    let notificationID = Int(bitPattern: messageArgument)
    switch messageType {
    case kIOMsgCanSystemSleep:
        observer.handleCanSystemSleep(notificationID: notificationID)
    case kIOMsgSystemWillSleep:
        observer.handleWillSleep(notificationID: notificationID)
    default:
        break
    }
}

func runSelfTests() -> Int32 {
    let shouldMatch = [
        "herdr",
        "/opt/homebrew/bin/herdr",
        "herdr --session work",
        "herdr -s work --config /tmp/c.toml",
        "herdr --remote box-a",
        "herdr --remote-keybindings local",
        "herdr --remote-keybindings=remote --session dev",
        "herdr --machine lab",
        "herdr session attach dev",
    ]
    for cmd in shouldMatch {
        if !isInteractiveHerdrTuiCommand(cmd) {
            fputs("FAIL: expected match for '\(cmd)'\n", stderr)
            return 1
        }
    }

    let shouldExclude = [
        "/opt/homebrew/bin/herdr server",
        "herdr --session work server",
        "herdr --remote-keybindings local server",
        "/opt/homebrew/bin/herdr remote-client-bridge --idle-timeout-v1",
        "herdr agent wait w1:p1",
        "herdr pane send-text w1:p1 hi",
        "herdr api ping",
        "herdr plugin list",
        "herdr status",
        "herdr --version",
        "herdr --help",
        "/Applications/Herdr.app/Contents/MacOS/herdr-app",
    ]
    for cmd in shouldExclude {
        if isInteractiveHerdrTuiCommand(cmd) {
            fputs("FAIL: expected exclude for '\(cmd)'\n", stderr)
            return 1
        }
    }

    let ancestors: [pid_t: (ppid: pid_t, comm: String)] = [
        1: (0, "/sbin/launchd"),
        100: (1, "/Applications/Ghostty.app/Contents/MacOS/ghostty"),
        101: (100, "-zsh"),
        102: (101, "/opt/homebrew/bin/herdr"),
        200: (1, "/usr/libexec/sshd-session"),
        201: (200, "-zsh"),
        202: (201, "/opt/homebrew/bin/herdr"),
        250: (1, "/opt/homebrew/bin/mosh-server"),
        251: (250, "-zsh"),
        252: (251, "/opt/homebrew/bin/herdr"),
        300: (102, "/opt/homebrew/bin/herdr"),
    ]
    let procs: [ProcEntry] = [
        ProcEntry(pid: 102, ppid: 101, tty: "ttys001", command: "/opt/homebrew/bin/herdr"),
        ProcEntry(pid: 202, ppid: 201, tty: "ttys002", command: "/opt/homebrew/bin/herdr"),
        ProcEntry(pid: 252, ppid: 251, tty: "ttys003", command: "/opt/homebrew/bin/herdr"),
        ProcEntry(pid: 300, ppid: 102, tty: "??", command: "/opt/homebrew/bin/herdr server"),
    ]
    let selected = selectLocalGuiHerdrClients(userProcs: procs, allAncestors: ancestors, selfPid: 999)
    guard selected.count == 1 && selected[0].pid == 102 else {
        fputs("FAIL: expected only pid 102, got \(selected.map(\.pid))\n", stderr)
        return 1
    }

    // Kernel verification must reject non-herdr processes (including our own PID).
    if verifyKernelHerdrProcess(pid: getpid(), expectedUid: getuid()) {
        fputs("FAIL: verifyKernelHerdrProcess unexpectedly matched self PID\n", stderr)
        return 1
    }

    print("herdr-lock-screen-detach self-test OK (classifier, kernel proc_pidpath, remote-keybindings & SSH/Mosh checks passed)")
    return 0
}

func printUsage() {
    print("""
    herdr-lock-screen-detach v\(versionString)
    Usage: herdr-lock-screen-detach [options]

      --daemon              Watch macOS Lock Screen & IOKit sleep events (default)
      --once                Run one detach sweep immediately and exit
      --dry-run             Log matched clients without sending SIGTERM
      --self-test           Run built-in unit tests for classifier, kernel & ancestor checks
      --lock-file <path>    Acquire single-instance flock with O_NOFOLLOW (exits \(exitCodeLockBusy) if busy)
      --watch-parent        Exit cleanly on stdin pipe EOF or parent exit (SIGKILL-safe; for piped supervisors)
      --debounce-ms <ms>    Minimum interval between detach sweeps (default: 1500)
      --no-sleep            Disable IOKit system-sleep watcher (watch Lock Screen only)
      --version             Print version and exit
      --help                Show this help text
    """)
}

struct CliOptions {
    var dryRun = false
    var runOnce = false
    var runSelfTest = false
    var watchParent = false
    var watchSleep = true
    var debounceMs = 1500
    var lockFile: String? = nil
}

func parseCliArgs(_ args: [String]) -> CliOptions {
    var opts = CliOptions()
    var i = 0
    while i < args.count {
        let arg = args[i]
        switch arg {
        case "--help", "-h":
            printUsage()
            exit(0)
        case "--version", "-V":
            print("herdr-lock-screen-detach \(versionString)")
            exit(0)
        case "--self-test":
            opts.runSelfTest = true
        case "--dry-run":
            opts.dryRun = true
        case "--once":
            opts.runOnce = true
        case "--daemon":
            opts.runOnce = false
        case "--watch-parent":
            opts.watchParent = true
        case "--no-sleep":
            opts.watchSleep = false
        case "--lock-file":
            guard i + 1 < args.count else {
                fputs("herdr-lock-screen-detach: --lock-file requires a path\n", stderr)
                exit(2)
            }
            i += 1
            opts.lockFile = args[i]
        case "--debounce-ms":
            guard i + 1 < args.count, let ms = Int(args[i + 1]), ms >= 0 else {
                fputs("herdr-lock-screen-detach: --debounce-ms requires a non-negative integer\n", stderr)
                exit(2)
            }
            i += 1
            opts.debounceMs = ms
        default:
            fputs("herdr-lock-screen-detach: unknown argument '\(arg)'\n", stderr)
            exit(2)
        }
        i += 1
    }
    return opts
}

let cli = parseCliArgs(Array(CommandLine.arguments.dropFirst()))

if cli.runSelfTest {
    exit(runSelfTests())
}

if cli.runOnce {
    detachLocalHerdrClients(reason: "manual", dryRun: cli.dryRun)
    exit(0)
}

var lockFd: Int32 = -1
if let lockPath = cli.lockFile {
    lockFd = acquireLockFile(lockPath)
}

let initialPpid = getppid()
if cli.watchParent && initialPpid <= 1 {
    logLine("parent already gone before startup (ppid=\(initialPpid)); exiting cleanly")
    exit(0)
}

// Keep strong references to all DispatchSources for process lifetime.
var retainedSources: [AnyObject] = []

func installShutdownSources(watchParent: Bool, initialPpid: pid_t) {
    Darwin.signal(SIGTERM, SIG_IGN)
    Darwin.signal(SIGINT, SIG_IGN)

    let sigTerm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
    sigTerm.setEventHandler {
        logLine("received SIGTERM; exiting cleanly")
        exit(0)
    }
    sigTerm.resume()
    retainedSources.append(sigTerm)

    let sigInt = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
    sigInt.setEventHandler {
        logLine("received SIGINT; exiting cleanly")
        exit(0)
    }
    sigInt.resume()
    retainedSources.append(sigInt)

    guard watchParent else { return }

    // 1. Kernel pipe-EOF monitor: fires immediately even if parent is SIGKILLed.
    let flags = Darwin.fcntl(STDIN_FILENO, F_GETFL, 0)
    if flags >= 0 {
        _ = Darwin.fcntl(STDIN_FILENO, F_SETFL, flags | O_NONBLOCK)
    }
    let stdinSrc = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: .main)
    stdinSrc.setEventHandler {
        var buf = [UInt8](repeating: 0, count: 64)
        let n = Darwin.read(STDIN_FILENO, &buf, buf.count)
        if n == 0 {
            logLine("parent stdin closed (EOF); exiting cleanly")
            exit(0)
        } else if n < 0 {
            let err = errno
            if err != EAGAIN && err != EWOULDBLOCK && err != EINTR {
                logLine("parent stdin read error (errno=\(err)); exiting cleanly")
                exit(0)
            }
        }
    }
    stdinSrc.resume()
    retainedSources.append(stdinSrc)

    // 2. Belt-and-suspenders kqueue EVFILT_PROC NOTE_EXIT monitor on initial parent PID.
    let procSrc = DispatchSource.makeProcessSource(
        identifier: initialPpid,
        eventMask: .exit,
        queue: .main
    )
    procSrc.setEventHandler {
        logLine("parent process (pid=\(initialPpid)) exited; exiting cleanly")
        exit(0)
    }
    procSrc.resume()
    retainedSources.append(procSrc)
    // Close startup TOCTOU window: parent may have exited before kqueue armed.
    if getppid() != initialPpid {
        logLine("parent process (pid=\(initialPpid)) already exited during startup; exiting cleanly")
        exit(0)
    }
}

// Never die on SIGPIPE if host closes stdout pipe during reload/teardown.
Darwin.signal(SIGPIPE, SIG_IGN)
installShutdownSources(watchParent: cli.watchParent, initialPpid: initialPpid)

let observer = LockScreenDetachObserver(
    dryRun: cli.dryRun,
    debounceSeconds: TimeInterval(cli.debounceMs) / 1000.0
)

DistributedNotificationCenter.default().addObserver(
    observer,
    selector: #selector(LockScreenDetachObserver.handleScreenLocked(_:)),
    name: NSNotification.Name("com.apple.screenIsLocked"),
    object: nil
)

var notifyPortRef: IONotificationPortRef?
var notifierObject: io_object_t = 0
var sleepRegistered = false

if cli.watchSleep {
    let refCon = Unmanaged.passUnretained(observer).toOpaque()
    let rootPort = IORegisterForSystemPower(refCon, &notifyPortRef, powerCallback, &notifierObject)
    if rootPort != 0, let port = notifyPortRef {
        observer.powerRootPort = rootPort
        let runLoopSource = IONotificationPortGetRunLoopSource(port).takeUnretainedValue()
        CFRunLoopAddSource(CFRunLoopGetMain(), runLoopSource, .defaultMode)
        sleepRegistered = true
    } else {
        logLine("warning: IORegisterForSystemPower failed; continuing with Lock Screen observer only")
    }
}

let eventsDesc = sleepRegistered ? "com.apple.screenIsLocked & IOKit willSleep" : "com.apple.screenIsLocked"
let lockDesc = cli.lockFile ?? "none"
logLine("started (pid=\(getpid()), ppid=\(initialPpid), dry_run=\(cli.dryRun), watch_parent=\(cli.watchParent), lock=\(lockDesc)); watching \(eventsDesc)")

CFRunLoopRun()
