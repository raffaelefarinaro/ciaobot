import AppKit
import CiaobotWidgetData
import Darwin
import Foundation

/// The 1.x takeover, driven by the app (#3129 S7). `ciao mac-takeover` does the
/// work and journals every step; this file only asks for it in order, shows the
/// one question the plan calls for, trashes what the engine offers after
/// re-checking each path, and rolls back when the bundled engine is not proven
/// healthy. It never touches launchd, a plist or a workspace itself.
///
/// The one rule that governs every failure: a lost or unreadable answer never
/// means "nothing happened". After `apply` the state is unknown until the
/// journal says otherwise, so the app asks `plan` again and follows that.
///
/// This file does not name the bundled engine type: AppDelegate hands over a
/// command-line builder, so every flow here runs against fakes in tests.

/// The live label of the 1.x service. Only a DEBUG launch may name another one.
enum TakeoverLabel {
    static let live = "com.ciao.server"
}

/// One `mac-takeover` invocation: the bundled launcher, its arguments and environment.
struct TakeoverCommandLine: Equatable {
    let executable: URL
    let arguments: [String]
    let environment: [String: String]
    let workingDirectory: URL
}

/// The JSON of `ciao mac-takeover plan --json` (snake_case on the wire).
struct TakeoverPlan: Decodable, Equatable {
    struct Candidate: Decodable, Equatable {
        let path: String
        let proof: String
    }

    let action: String
    let reason: String
    let label: String
    let plist: String
    let plistSha256: String
    let workspace: String
    let runtimeRoot: String
    let port: Int
    let programKind: String
    let oldVersion: String
    let oldRunning: Bool
    /// Chats an old engine would interrupt. `-1` on a resume whose old engine
    /// answers but whose chats cannot be counted: the app asks without a number.
    let activeChats: Int
    let trash: [Candidate]
    let leftInPlace: [String]
    let droppedEnv: [String]
    let resumeId: String
    /// What to do next, for the refusals that carry it (absent from older engines).
    let advice: String?
    let upgradeToken: String?

    /// A resume can restore a workspace backed up by an earlier launch.
    var mayCopyWorkspace: Bool {
        action == "resume" || (action == "takeover" && upgradeToken?.isEmpty == false)
    }

    var refusalAdvice: String {
        switch reason {
        case "engine_too_old", "unfinished_migration", "service_missing":
            return TakeoverCopy.cleanedAdvice(advice)
        default: return ""
        }
    }

    static func decode(_ data: Data) -> TakeoverPlan? {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return try? decoder.decode(TakeoverPlan.self, from: data)
    }
}

/// The JSON of `apply`, `finish` and `rollback`: `ok`, and on a refusal the
/// reason, id and journal state. `finish` adds the Trash offer and what stays.
/// An error document from the engine has no `ok`, so it does not decode: that
/// answer is treated as lost, like a timeout.
struct TakeoverAnswer: Decodable, Equatable {
    let ok: Bool
    let reason: String?
    let id: String?
    let state: String?
    let message: String?
    let trash: [TakeoverPlan.Candidate]?
    let leftInPlace: [String]?

    static func decode(_ data: Data) -> TakeoverAnswer? {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return try? decoder.decode(TakeoverAnswer.self, from: data)
    }
}

/// Runs one `mac-takeover` command and returns its exit status and stdout.
protocol TakeoverRunning: AnyObject {
    func run(_ arguments: [String], allowBackup: Bool) async throws -> (status: Int32, json: Data)
}

/// Moves one item to the Trash (`FileManager.trashItem` in production).
protocol Trashing: AnyObject {
    func trash(_ url: URL) throws -> URL?
}

/// The part of the engine supervisor the takeover drives.
@MainActor
protocol TakeoverEngine: AnyObject {
    var state: EngineState { get }
    func start()
    func stop(grace: TimeInterval, completion: @escaping () -> Void)
}

extension EngineSupervisor: TakeoverEngine {}

/// The per-command limits. Each is above the engine's own worst case for that
/// command: apply and rollback each may wait out a 45 s teardown, a 60 s
/// bootstrap wait and the launchctl calls between them. Allow time to copy,
/// verify or restore backups even on a resume, which has no upgrade token.
enum TakeoverTimeouts {
    // The first plan must inspect the workspace before it knows whether it
    // needs upgrading. Ordinary apply/rollback retain their existing limits.
    static let plan: TimeInterval = 300
    static let apply: TimeInterval = 180
    static let finish: TimeInterval = 30
    static let rollback: TimeInterval = 180
    static let backup: TimeInterval = 900
    /// Between SIGTERM and SIGKILL when a command's process group is reaped.
    static let reapGrace: TimeInterval = 2
    /// How long a command may keep running after it closed its stdout before its
    /// process group is SIGKILLed and the command reaped.
    static let exitGrace: TimeInterval = 5

    static func forCommand(_ arguments: [String], allowBackup: Bool = false) -> TimeInterval {
        switch arguments.first {
        case "apply": return allowBackup ? backup : apply
        case "rollback": return allowBackup ? backup : rollback
        case "finish": return allowBackup && !arguments.contains("--done") ? backup : finish
        default: return plan
        }
    }
}

/// Ends one command's process group past its limit: SIGTERM, then SIGKILL after
/// the reap grace. The SIGKILL is the dangerous step, because the group id is
/// only ours until the leader is reaped. `finish()` is called once the leader
/// has exited and before it is reaped; it takes the same lock as every signal,
/// so no signal can be sent after it returns.
final class ProcessGroupWatchdog {
    typealias Send = (pid_t, Int32) -> Void
    typealias Schedule = (TimeInterval, @escaping () -> Void) -> Void

    private let pid: pid_t
    private let grace: TimeInterval
    private let send: Send
    private let lock = NSLock()
    private var finished = false

    init(pid: pid_t, grace: TimeInterval = TakeoverTimeouts.reapGrace, send: @escaping Send = { _ = killpg($0, $1) }) {
        self.pid = pid
        self.grace = grace
        self.send = send
    }

    /// Schedules SIGTERM to the group after `timeout`, and SIGKILL `grace` later.
    /// The scheduler must defer the callback: the grace timer is armed under the lock.
    func arm(after timeout: TimeInterval, schedule: @escaping Schedule = { delay, fire in
        DispatchQueue.global().asyncAfter(deadline: .now() + delay) { fire() }
    }) {
        schedule(timeout) { [self] in
            lock.lock()
            defer { lock.unlock() }
            guard !finished else { return }
            send(pid, SIGTERM)
            schedule(grace) { [self] in forceKill() }
        }
    }

    /// The command has ended on its own: no signal is sent from now on.
    func finish() {
        lock.lock()
        finished = true
        lock.unlock()
    }

    /// SIGKILL to the group, unless the command has already finished.
    func forceKill() {
        lock.lock()
        defer { lock.unlock() }
        guard !finished else { return }
        send(pid, SIGKILL)
    }
}

/// Runs the takeover command as its own process group: stdout is the JSON
/// answer and stderr is discarded. A command that runs past its limit has its
/// whole group ended (SIGTERM, then SIGKILL), because the launcher is a shell
/// wrapper whose child engine would otherwise survive `terminate()`.
final class FoundationTakeoverRunner: TakeoverRunning {
    private let commandLine: ([String]) -> TakeoverCommandLine
    private let timeout: ([String], Bool) -> TimeInterval
    private let exitWait: TimeInterval

    init(
        commandLine: @escaping ([String]) -> TakeoverCommandLine,
        timeout: @escaping ([String], Bool) -> TimeInterval = TakeoverTimeouts.forCommand,
        exitWait: TimeInterval = TakeoverTimeouts.exitGrace
    ) {
        self.commandLine = commandLine
        self.timeout = timeout
        self.exitWait = exitWait
    }

    func run(_ arguments: [String], allowBackup: Bool = false) async throws -> (status: Int32, json: Data) {
        let line = commandLine(arguments)
        let limit = timeout(arguments, allowBackup)
        let wait = exitWait
        return try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                do {
                    continuation.resume(returning: try Self.runGroup(line, timeout: limit, exitWait: wait))
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    /// Spawns the command as the leader of a new process group, reads stdout to
    /// its end, and ends the group if the read is still blocked after `timeout`.
    /// The group stays armed after end of file until the leader has exited, and
    /// the watchdog is settled before the leader is reaped, so a group signal
    /// can never reach a reused pid.
    static func runGroup(
        _ line: TakeoverCommandLine, timeout: TimeInterval, exitWait: TimeInterval
    ) throws -> (status: Int32, json: Data) {
        var fds: [Int32] = [-1, -1]
        guard pipe(&fds) == 0 else { throw posixFailure() }
        // Both ends are close-on-exec, so a child that another thread spawns while
        // this command runs cannot inherit the write end and hold the read open.
        for fd in fds where fcntl(fd, F_SETFD, FD_CLOEXEC) != 0 {
            let failure = posixFailure()
            fds.forEach { close($0) }
            throw failure
        }

        // Darwin types both spawn structs as opaque pointers, so they start as nil.
        // The child is given stdin from /dev/null, stdout as the pipe and stderr
        // discarded; the pipe ends need no explicit close, they are close-on-exec.
        var actions: posix_spawn_file_actions_t?
        posix_spawn_file_actions_init(&actions)
        defer { posix_spawn_file_actions_destroy(&actions) }
        posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0)
        posix_spawn_file_actions_adddup2(&actions, fds[1], 1)
        posix_spawn_file_actions_addopen(&actions, 2, "/dev/null", O_WRONLY, 0)
        posix_spawn_file_actions_addchdir_np(&actions, line.workingDirectory.path)

        var attributes: posix_spawnattr_t?
        posix_spawnattr_init(&attributes)
        defer { posix_spawnattr_destroy(&attributes) }
        // The child starts with every signal at its default and an empty mask, so
        // a disposition inherited from this process cannot stop the group's SIGTERM.
        var defaults = sigset_t()
        sigfillset(&defaults)
        var unmasked = sigset_t()
        sigemptyset(&unmasked)
        posix_spawnattr_setsigdefault(&attributes, &defaults)
        posix_spawnattr_setsigmask(&attributes, &unmasked)
        // Every descriptor the app holds closes in the child except the ones the
        // file actions give it. The close-on-exec pipe ends below are a second guard.
        let flags = POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_CLOEXEC_DEFAULT
        posix_spawnattr_setflags(&attributes, Int16(flags))
        posix_spawnattr_setpgroup(&attributes, 0)

        let argv: [UnsafeMutablePointer<CChar>?] = ([line.executable.path] + line.arguments).map { strdup($0) } + [nil]
        let envp: [UnsafeMutablePointer<CChar>?] = line.environment.map { strdup("\($0.key)=\($0.value)") } + [nil]
        defer {
            argv.forEach { free($0) }
            envp.forEach { free($0) }
        }

        var pid: pid_t = 0
        let spawned = posix_spawn(&pid, line.executable.path, &actions, &attributes, argv, envp)
        close(fds[1])
        guard spawned == 0 else {
            close(fds[0])
            throw POSIXError(POSIXErrorCode(rawValue: spawned) ?? .EIO)
        }

        let reader = FileHandle(fileDescriptor: fds[0], closeOnDealloc: true)
        let watchdog = ProcessGroupWatchdog(pid: pid)
        watchdog.arm(after: timeout)
        let data = reader.readDataToEndOfFile()
        // End of file means the command closed its stdout, not that it has exited.
        // The group stays armed until the leader has exited.
        awaitExit(pid, watchdog: watchdog, within: exitWait)
        // Settled before the leader is reaped: no group signal can follow the reap.
        watchdog.finish()

        var status: Int32 = 0
        while waitpid(pid, &status, 0) == -1 && errno == EINTR {}
        let exit: Int32 = (status & 0x7f) == 0 ? (status >> 8) & 0xff : 128 + (status & 0x7f)
        return (exit, data)
    }

    /// Returns once the leader has exited, leaving it unreaped, so its pid and
    /// process group are still ours. It polls for `exitWait`; then the group is
    /// SIGKILLed under the watchdog's lock and the wait becomes blocking.
    static func awaitExit(_ pid: pid_t, watchdog: ProcessGroupWatchdog, within exitWait: TimeInterval) {
        let deadline = Date().addingTimeInterval(exitWait)
        while !leaderExited(pid, blocking: false) {
            if Date() >= deadline {
                watchdog.forceKill()
                _ = leaderExited(pid, blocking: true)
                return
            }
            usleep(10_000)
        }
    }

    /// `waitid` with WNOWAIT: the leader is observed, never reaped. A wait that
    /// fails for any reason but EINTR reads as exited, so no signal is sent to a
    /// pid that may no longer be the leader's.
    private static func leaderExited(_ pid: pid_t, blocking: Bool) -> Bool {
        var info = siginfo_t()
        let options = WEXITED | WNOWAIT | (blocking ? 0 : WNOHANG)
        while true {
            if waitid(P_PID, id_t(pid), &info, options) == 0 {
                return blocking || info.si_pid == pid
            }
            if errno != EINTR { return true }
        }
    }

    private static func posixFailure() -> Error {
        POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
}

/// The real Trash: `FileManager.trashItem`, which never deletes outright.
final class FileManagerTrashing: Trashing {
    func trash(_ url: URL) throws -> URL? {
        var resulting: NSURL?
        try FileManager.default.trashItem(at: url, resultingItemURL: &resulting)
        return resulting as URL?
    }
}

/// The refusal codes the app acts on, in one table that mirrors the codes
/// `ciao/mac_takeover.py` returns. Change the engine's codes and this table together.
enum TakeoverRefusal {
    /// The plan's verdicts on the old install that a retry cannot change. Only these
    /// persist the external choice. Codes that can be transient races (a login
    /// race with the old LaunchAgent, an unmounted volume, a lock owner not yet
    /// written) are not listed here, and neither is any unknown code.
    static let deliberate: Set<String> = [
        "downgrade", "engine_too_old", "custom_data_location", "port_mismatch",
        "legacy_desktop", "unknown_program", "no_workspace",
    ]
    /// The app cannot tell what the engine did: the plan or the apply answer was lost.
    static let stateUnknown: Set<String> = ["plan_failed", "resume_unreadable", "state_unknown"]
    /// Apply refusals that come before anything is stopped, so the old engine still runs.
    static let beforeStop: Set<String> = ["backup_unusable", "plist_changed", "sha_mismatch"]
    /// Proofs that the bundled engine failed after the old service was stopped. A
    /// rollback that completes after one of these persists the external choice.
    static let bundledFailure: Set<String> = ["engine_not_ready", "not_healthy"]
}

/// The fixed copy the connection screen shows for each takeover outcome.
enum TakeoverCopy {
    static var rolledBack: String { tr("Ciaobot could not finish moving into the app, so your existing Ciaobot was restarted unchanged. Use Ciaobot on This Mac to try again.") }
    static var connected: String { tr("You are connected to your existing Ciaobot as before.") }
    static var rollbackFailed: String { tr("Keep your existing installation and any backups in place. Contact support for help recovering your workspace.") }
    static var stateUnknown: String { tr("Ciaobot could not confirm whether the move finished. Keep your existing installation and any backups in place. Use Ciaobot on This Mac to check again.") }
    static var checkFailed: String { tr("Ciaobot couldn’t verify the installation or any previous upgrade. Keep your existing installation and backups in place.") }
    /// A refusal that changed nothing and that a later try may get past.
    static var retry: String { tr("Ciaobot could not be moved into the app just now. Your existing Ciaobot was not changed. Use Ciaobot on This Mac to try again.") }
    /// The journal says the move had already completed before this apply.
    static var alreadyCompleted: String { tr("The move into the app had already completed.") }
    /// The old install's definition changed while its service was stopped. The
    /// rollback cannot restore it and the move cannot be resumed, so nothing here
    /// offers to continue: the user restores or reinstalls the old install.
    static var plistChangedWhileStopped: String { tr("Your previous Ciaobot was changed while it was stopped, so it could not be restored. Reinstall or restore your previous Ciaobot, or contact support. Your workspace data was not deleted.") }
    /// The old service is still running and its definition changed before the move began.
    static var plistChangedWhileRunning: String { tr("Your existing Ciaobot changed while the move was starting, so the move did not go ahead. Use Ciaobot on This Mac to try again.") }
    /// The old install's Trash step had been offered and the bundled engine did not come up.
    static var movedNotReady: String { tr("Ciaobot moved into the app but could not start, and your existing Ciaobot can no longer be restored. Nothing was deleted. Use Ciaobot on This Mac to try again.") }
    /// An older install is still on this Mac but its background service definition
    /// is gone, so it cannot be moved, and setup did not start over it. The card's
    /// next step names the leftovers (`serviceMissingNextStep`).
    static var serviceMissing: String { tr("An older Ciaobot is installed on this Mac, but its background service is missing, so it could not be moved into the app and setup did not start over it. Reinstall it with the Ciaobot 1.10.0 installer and open it once, then use Ciaobot on This Mac to try again. Nothing was changed.") }
    /// The next step when the engine named no leftovers (an older engine's plan).
    static var serviceMissingFallback: String { tr("To start fresh instead, uninstall the old Ciaobot first, then use Ciaobot on This Mac.") }
    /// The engine's advice can name several paths; anything longer is cut.
    static let adviceLimit = 1200

    /// Limit scalars, not graphemes (one grapheme can contain unbounded marks).
    static func cleanedAdvice(_ advice: String?) -> String {
        guard let advice else { return "" }
        var result = String.UnicodeScalarView()
        for scalar in advice.unicodeScalars {
            let printable: Unicode.Scalar = CharacterSet.newlines.contains(scalar) || scalar == "\t" ? " " : scalar
            guard !CharacterSet.controlCharacters.contains(printable),
                  !result.isEmpty || !CharacterSet.whitespaces.contains(printable) else { continue }
            if result.count == adviceLimit { return String(result) + "…" }
            result.append(printable)
        }
        return String(result).trimmingCharacters(in: .whitespaces)
    }

    /// The user stopped Ciaobot on This Mac after the Trash step was offered: the
    /// move is not finished, and no engine is started until the next start
    /// resumes it.
    static var cancelledPastTrash: String { tr("Ciaobot moved into the app but did not start, because you stopped Ciaobot on this Mac. Your existing Ciaobot can no longer be restored. Nothing was deleted. Start Ciaobot on This Mac to continue.") }

    static func refused(code: String) -> String {
        switch code {
        case "downgrade":
            return tr("The Ciaobot on this Mac is newer than this app's engine, so it stays in place.")
        case "engine_too_old":
            return tr("Your existing installation stays in place.")
        case "custom_data_location":
            return tr("Your Ciaobot data is kept in a custom location that the app cannot move. The existing Ciaobot stays in place.")
        case "port_mismatch":
            return tr("The existing Ciaobot uses a port the app cannot take over. It stays in place.")
        case "legacy_desktop", "unknown_program":
            return tr("The existing Ciaobot was installed in a way the app cannot take over. It stays in place.")
        case "no_workspace":
            return tr("The existing Ciaobot's data could not be found by this app. It stays in place.")
        case "unfinished_migration":
            return tr("Ciaobot paused the move to protect your workspace.")
        case "legacy_upgrade_failed":
            return tr("Use Ciaobot on This Mac to retry after resolving the issue. If it persists, contact support.")
        case "upgrade_confirmation_required":
            return tr("Your setup or active chats changed. Use Ciaobot on This Mac to review the upgrade again.")
        case "service_missing":
            return serviceMissing
        case "already_settled":
            return alreadyCompleted
        case "plist_changed":
            return plistChangedWhileRunning
        case "plist_changed_stopped":
            return plistChangedWhileStopped
        case "moved_not_ready":
            return movedNotReady
        case "cancelled_past_trash":
            return cancelledPastTrash
        default:
            return retry
        }
    }

    static var doneTitle: String { tr("Ciaobot now runs inside this app") }

    /// The completed move names the old install the engine left untouched
    /// (in practice the checkout its LaunchAgent still points at).
    static func doneNotice(left: [String]) -> String {
        if left.count == 1 { return tr("Your old install at {path} was left untouched.", ["path": left[0]]) }
        return tr("Your old install was left untouched: {paths}", ["paths": left.joined(separator: ", ")])
    }

    /// The notice for an outcome, or nil when the screen says nothing.
    static func notice(for outcome: EngineTakeover.Outcome) -> String? {
        switch outcome {
        case .notNeeded, .deferred:
            return nil
        case .done(let left):
            guard !left.isEmpty else { return nil }
            return doneNotice(left: left)
        case .refused(let code, let origin, _):
            let text: String
            if code == "rollback_failed" || code == "rollback_unconfirmed" {
                text = rollbackFailed
            } else if code == "plan_failed" {
                text = checkFailed
            } else if TakeoverRefusal.stateUnknown.contains(code) {
                text = stateUnknown
            } else {
                text = refused(code: code)
            }
            return withConnection(text, origin)
        case .rolledBack("legacy_upgrade_failed", let origin, _):
            return withConnection(tr("Ciaobot restored your previous setup."), origin)
        case .rolledBack(_, let origin, _):
            return withConnection(rolledBack, origin)
        }
    }

    private static func withConnection(_ text: String, _ origin: Origin?) -> String {
        origin == nil ? text : text + " " + connected
    }
}

/// Moves the old install into the app. Call `runIfNeeded()` before the local
/// engine starts. Every outcome says what the app should do next, and only
/// `notNeeded` and `done` leave the engine running.
@MainActor
final class EngineTakeover: ObservableObject {
    enum Outcome {
        /// No old install. The engine was started.
        case notNeeded
        /// The engine owns the workspace; `left` are 1.x items that stay in place.
        case done(left: [String])
        /// The user said Later, chats were running with no window to ask in, or
        /// the user stopped Ciaobot on This Mac first. The old engine stays; the saved mode
        /// is kept so the next launch asks again.
        case deferred(origin: Origin?)
        /// The plan or the apply refused, or the answer was lost and nothing was
        /// journalled. The old engine is as it was.
        /// `advice` is a display-only next step from the engine.
        case refused(code: String, oldOrigin: Origin?, advice: String = "")
        /// The old install was restored after the bundled engine failed, or the
        /// user stopped Ciaobot on This Mac mid-move. The old service is back.
        case rolledBack(code: String, oldOrigin: Origin?, message: String = "")
    }

    struct Settled {
        let serial: Int
        /// The run that produced the outcome. A connection screen ignores a
        /// settled run older than the current one (a replay from before a switch).
        let generation: Int
        let outcome: Outcome
    }

    /// Set when a takeover settles. A connection screen that appears later still reads it.
    @Published private(set) var settled: Settled?
    @Published private(set) var checkStatus: String?
    /// A login check found an upgrade but had no window for consent. Never
    /// retain the token: opening the window must get a fresh plan and count.
    private(set) var awaitingUpgradeWindow = false

    func checkPendingUpgrade() {
        guard awaitingUpgradeWindow, !isRunning, windowVisible() else { return }
        startLocal()
    }

    /// How long the bundled engine may take to report ready (matches the supervisor's own bound).
    nonisolated static let readyTimeout: TimeInterval = 90
    nonisolated static let pollInterval: TimeInterval = 0.25
    nonisolated static let stopGrace: TimeInterval = 20

    /// Counts runs. The latest run's `settled.generation` equals it once that run settles.
    private(set) var generation = 0

    private let runner: TakeoverRunning
    private let supervisor: TakeoverEngine
    private let trashing: Trashing
    private let home: EngineHome
    private let scope: [String]
    private let confirmMove: @MainActor (Confirmation) -> Bool
    private let windowVisible: @MainActor () -> Bool
    private let probe: (Origin) async -> Bool
    /// The saved hosts. A completed takeover drops the ones that point at the
    /// engine it moved, which the bundled engine now serves as This Mac.
    private let hosts: HostListStoring?
    private let readyTimeout: TimeInterval
    private let pollInterval: TimeInterval
    private var inFlight: Task<Outcome, Never>?
    private var cancelledGeneration: Int?
    private var serial = 0

    /// `labelOverride` (DEBUG only) names a test label; the plan and apply then
    /// read the isolated LaunchAgents folder under `home`. nil in every release build.
    init(
        runner: TakeoverRunning,
        supervisor: TakeoverEngine,
        trash: Trashing,
        home: EngineHome,
        labelOverride: String?,
        confirmMove: @escaping @MainActor (Confirmation) -> Bool = { $0.present() },
        windowVisible: @escaping @MainActor () -> Bool,
        readyTimeout: TimeInterval = EngineTakeover.readyTimeout,
        pollInterval: TimeInterval = EngineTakeover.pollInterval,
        probe: @escaping (Origin) async -> Bool = EngineTakeover.probeOrigin,
        hosts: HostListStoring? = nil
    ) {
        self.hosts = hosts
        self.runner = runner
        self.supervisor = supervisor
        self.trashing = trash
        self.home = home
        if let labelOverride {
            let agents = home.home.appendingPathComponent("Library/LaunchAgents", isDirectory: true)
            scope = ["--label", labelOverride, "--launch-agents-dir", agents.path]
        } else {
            scope = []
        }
        self.confirmMove = confirmMove
        self.windowVisible = windowVisible
        self.readyTimeout = readyTimeout
        self.pollInterval = pollInterval
        self.probe = probe
    }

    /// Whether a run is in flight.
    var isRunning: Bool { inFlight != nil }

    /// Runs the takeover check once. A second call while one is running joins it,
    /// unless that run was cancelled: then the new run starts after it settles.
    @discardableResult
    func runIfNeeded() async -> Outcome {
        if let inFlight, !isCancelled(generation) { return await inFlight.value }
        return await beginRun().value
    }

    /// Starts the takeover check without waiting for it. The run's generation is
    /// taken on this turn, not a hop later, so a cancel() that follows at once
    /// applies to this run and a run cancelled before it cannot settle as current.
    func startLocal() {
        if inFlight != nil, !isCancelled(generation) { return }
        _ = beginRun()
    }

    /// Takes the next generation and starts its task. Synchronous, so the
    /// generation and `inFlight` are set before any caller can run again.
    private func beginRun() -> Task<Outcome, Never> {
        let previous = inFlight
        awaitingUpgradeWindow = false
        generation += 1
        let run = generation
        let task = Task { () -> Outcome in
            if let previous { _ = await previous.value }
            let outcome = await self.perform(run)
            self.settle(run, outcome)
            return outcome
        }
        inFlight = task
        return task
    }

    private func settle(_ run: Int, _ outcome: Outcome) {
        checkStatus = nil
        if generation == run { inFlight = nil }
        serial += 1
        settled = Settled(serial: serial, generation: run, outcome: outcome)
    }

    /// The user stopped Ciaobot on This Mac (the Servers page's Stop) while a run
    /// is in flight. Moving the window to another server does not cancel: the run
    /// finishes in the background. Nothing new starts: a run that has not applied yet defers, and
    /// one that has applied is rolled back, so the old install is never left half-moved.
    func cancel() {
        guard inFlight != nil else { return }
        cancelledGeneration = generation
    }

    private func isCancelled(_ run: Int) -> Bool { cancelledGeneration == run }

    // MARK: Flow

    private func perform(_ run: Int) async -> Outcome {
        checkStatus = ConnectionResult.checkingTitle
        guard let plan = await readPlan() else {
            // Plan is read-only, but an earlier unfinished journal may be what it
            // could not read, so the state is not known.
            return .refused(code: "plan_failed", oldOrigin: nil)
        }
        switch plan.action {
        case "none":
            guard !isCancelled(run) else { return .deferred(origin: nil) }
            supervisor.start()
            return .notNeeded
        case "refuse":
            return .refused(code: plan.reason, oldOrigin: oldOrigin(plan), advice: plan.refusalAdvice)
        case "takeover", "resume":
            // Chats running, or an old engine whose chats cannot be counted (-1):
            // asked once in a window the user can see. With no window (a login
            // launch) the move waits, silently. A resume gets the same question,
            // because its old engine may still be serving chats.
            var approvedToken: String?
            if plan.action == "takeover", let token = plan.upgradeToken, !token.isEmpty {
                guard token.utf8.count == 64, token.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else {
                    return .refused(code: "plan_failed", oldOrigin: oldOrigin(plan))
                }
                guard !isCancelled(run) else { return .deferred(origin: oldOrigin(plan)) }
                guard windowVisible() else {
                    awaitingUpgradeWindow = true
                    return .deferred(origin: oldOrigin(plan))
                }
                guard confirmMove(Confirmation(activeChats: plan.activeChats, upgradeFrom: plan.oldVersion)) else {
                    return .deferred(origin: oldOrigin(plan))
                }
                approvedToken = token
                checkStatus = tr("Backing up and upgrading Ciaobot…")
            } else if plan.activeChats != 0 {
                guard !isCancelled(run), windowVisible(), confirmMove(Confirmation(activeChats: plan.activeChats)) else {
                    return .deferred(origin: oldOrigin(plan))
                }
            }
            guard !isCancelled(run) else { return .deferred(origin: oldOrigin(plan)) }
            return await move(plan, run: run, approvedToken: approvedToken)
        default:
            return .refused(code: "unknown_action", oldOrigin: nil)
        }
    }

    private func move(_ plan: TakeoverPlan, run: Int, approvedToken: String?) async -> Outcome {
        let expect: String
        if plan.action == "resume" {
            // The plan does not carry the hash of a resumed takeover; the
            // journal the engine wrote for it does.
            guard let sha = journalSha(id: plan.resumeId) else {
                return .refused(code: "resume_unreadable", oldOrigin: nil)
            }
            expect = sha
        } else {
            expect = plan.plistSha256
        }
        let upgrade = approvedToken.map { ["--upgrade-token", $0] } ?? []
        let arguments = ["apply", "--json", "--expect-sha256", expect] + upgrade + scope
        guard let applied = await call(arguments, allowBackup: plan.mayCopyWorkspace) else {
            // Lost, timed out or unreadable: the engine may have moved already.
            return await stateUnknown(plan, run: run)
        }
        guard applied.ok else { return await refusedApply(applied, plan: plan, run: run) }
        guard let id = applied.id, !id.isEmpty else { return await stateUnknown(plan, run: run) }

        // A cancel after apply still ends in a safe state: the bundled engine is
        // not started, and the old service comes back.
        guard !isCancelled(run) else { return await rollBack(id: id, plan: plan, code: "cancelled", run: run) }
        return await bundledTakeover(id: id, plan: plan, run: run, pastTrash: false)
    }

    /// Starts the bundled engine, proves it, then closes the move: finish, Trash
    /// what the engine offers, record it, close. A failure before a finish answer
    /// rolls back, unless the journal already handed out its Trash list
    /// (`pastTrash`): then the old install cannot be restored, the bundled engine
    /// is the only way forward, and a failure is reported as such.
    private func bundledTakeover(id: String, plan: TakeoverPlan, run: Int, pastTrash: Bool) async -> Outcome {
        // A user who stopped This Mac is not given a local engine back; the next
        // start's resume finishes the move. This is not a bundled-engine failure,
        // so it gets its own code and copy.
        if pastTrash, isCancelled(run) { return .refused(code: "cancelled_past_trash", oldOrigin: nil) }
        if plan.mayCopyWorkspace { checkStatus = tr("Verifying Ciaobot and your workspace…") }
        supervisor.start()
        guard await awaitRunning(run), readyWorkspaceMatches(plan) else {
            return await bundledFailed(id: id, plan: plan, run: run, code: "engine_not_ready", pastTrash: pastTrash)
        }
        guard let found = await finishAnswer(id: id, allowBackup: plan.mayCopyWorkspace) else {
            return await bundledFailed(id: id, plan: plan, run: run, code: "not_healthy", pastTrash: pastTrash)
        }

        var left = found.leftInPlace ?? []
        let entries = trashOffered(found.trash ?? [], plan: plan, left: &left)
        writeTrashRecord(id: id, entries: entries)
        // The journal closes only after the trashing, so a crash in between
        // leaves it open and the next launch resumes instead of forgetting.
        // If this record is not written, the journal stays healthy and the next
        // launch's resume finishes it with nothing left to trash.
        if await call(["finish", "--json", "--id", id, "--done"])?.ok != true {
            NSLog("Ciaobot takeover: the finish record was not written; the next launch closes the takeover.")
        }
        // The old engine's origin is This Mac now. A host saved for it would list
        // every chat twice, so it is not offered again.
        hosts?.removeLoopbackHosts(ports: [plan.port])
        return .done(left: left)
    }

    /// An apply answer that is `ok: false`. What it means depends on how far the
    /// journal got, so it is read, not assumed.
    private func refusedApply(_ answer: TakeoverAnswer, plan: TakeoverPlan, run: Int) async -> Outcome {
        let code = answer.reason ?? "takeover_failed"
        let message = code == "legacy_upgrade_failed" ? TakeoverCopy.cleanedAdvice(answer.message) : ""
        guard let id = answer.id, !id.isEmpty else {
            // Nothing was journalled, so the old install is as the plan saw it.
            return .refused(code: code, oldOrigin: oldOrigin(plan), advice: message)
        }
        switch answer.state {
        case "rolled_back":
            // The engine already restored the old service and said so.
            return .rolledBack(code: code, oldOrigin: restoredOrigin(plan), message: message)
        case "finished":
            // Settled by someone else; there is nothing left to undo or to move.
            return .refused(code: "already_settled", oldOrigin: nil)
        case "started" where TakeoverRefusal.beforeStop.contains(code) && plan.oldRunning:
            // Refused before the old engine was touched, and it still answers.
            // Without a running old engine the stop may have happened already
            // (a watchdog ended apply after the unload), so that case rolls back.
            return .refused(code: code, oldOrigin: oldOrigin(plan))
        case "stopping" where code == "plist_changed":
            // The definition changed under a move that had already stopped the old
            // service. The plan says whether that service runs again (a login, or
            // the stop never took). If it does, the app connects to it. If not, no
            // rollback is attempted: it refuses a changed definition, so the old
            // install needs restoring by hand.
            if plan.oldRunning { return .refused(code: "plist_changed", oldOrigin: oldOrigin(plan)) }
            return .refused(code: "plist_changed_stopped", oldOrigin: nil)
        default:
            return await rollBack(id: id, plan: plan, code: code, run: run, message: message)
        }
    }

    /// The apply answer was lost. The journal decides what happened: the plan is
    /// asked again, and a resumable journal is rolled back. The bundled engine is
    /// never started on this path.
    private func stateUnknown(_ plan: TakeoverPlan, run: Int) async -> Outcome {
        await stopEngine()
        guard let again = await readPlan() else {
            return .refused(code: "state_unknown", oldOrigin: nil)
        }
        switch again.action {
        case "resume":
            return await rollBack(id: again.resumeId, plan: again, code: "takeover_failed", run: run)
        case "refuse":
            return .refused(code: again.reason, oldOrigin: oldOrigin(again), advice: again.refusalAdvice)
        case "takeover", "none":
            // Nothing is journalled: a plain refusal is the true answer.
            return .refused(code: "takeover_failed", oldOrigin: oldOrigin(again))
        default:
            return .refused(code: "state_unknown", oldOrigin: nil)
        }
    }

    /// Stops the bundled engine, then restores the old service. The old origin is
    /// reported when the engine says the old one is back; when the rollback itself
    /// fails, the origin is reported only if it answers now. A rollback the engine
    /// refuses with `trash_offered` is not a failure to restore: the Trash list was
    /// already handed out, so the old install cannot be made whole, and the bundled
    /// engine is taken forward instead.
    private func rollBack(id: String, plan: TakeoverPlan, code: String, run: Int, message: String = "") async -> Outcome {
        if plan.mayCopyWorkspace { checkStatus = tr("Restoring your previous setup…") }
        await stopEngine()
        // A lost answer is asked once more, as finish is. Still lost, the state is
        // unknown: the next launch's resume repairs it, and nothing was trashed,
        // since the Trash step runs only after a finish answer.
        let arguments = ["rollback", "--json", "--id", id]
        let allowBackup = plan.mayCopyWorkspace
        var answered = await call(arguments, allowBackup: allowBackup)
        if answered == nil { answered = await call(arguments, allowBackup: allowBackup) }
        // Apply guidance may recommend retrying. Only a confirmed restoration
        // makes that guidance safe to surface.
        guard let answer = answered else {
            return .refused(code: "rollback_unconfirmed", oldOrigin: nil)
        }
        if answer.ok {
            return .rolledBack(code: code, oldOrigin: restoredOrigin(plan), message: message)
        }
        if answer.reason == "trash_offered" {
            return await bundledTakeover(id: id, plan: plan, run: run, pastTrash: true)
        }
        let detail = answer.reason == "workspace_restore_failed"
            ? tr("Ciaobot could not restore the workspace backup.")
            : ""
        return .refused(code: "rollback_failed", oldOrigin: await answeringOrigin(restoredOrigin(plan)), advice: detail)
    }

    /// A bundled-engine failure before the finish is answered. Past the Trash
    /// point nothing can be rolled back: the engine is stopped and the move is
    /// reported as not ready, to be taken up again.
    private func bundledFailed(id: String, plan: TakeoverPlan, run: Int, code: String, pastTrash: Bool) async -> Outcome {
        guard pastTrash else { return await rollBack(id: id, plan: plan, code: code, run: run) }
        await stopEngine()
        return .refused(code: "moved_not_ready", oldOrigin: nil)
    }

    /// The finish answer. A lost, unreadable or timed-out answer is asked once
    /// more before anything is concluded: finish is idempotent through the
    /// journal (what was already trashed drops out, and a repeated offer is
    /// re-checked here). A refusal (`ok: false`) is an answer and is not retried.
    private func finishAnswer(id: String, allowBackup: Bool) async -> TakeoverAnswer? {
        let arguments = ["finish", "--json", "--id", id]
        var answer = await call(arguments, allowBackup: allowBackup)
        if answer == nil { answer = await call(arguments, allowBackup: allowBackup) }
        guard let answer, answer.ok else { return nil }
        return answer
    }

    // MARK: Engine

    private func stopEngine() async {
        await withCheckedContinuation { continuation in
            supervisor.stop(grace: Self.stopGrace) { continuation.resume() }
        }
    }

    private func awaitRunning(_ run: Int) async -> Bool {
        let deadline = Date().addingTimeInterval(readyTimeout)
        while true {
            if isCancelled(run) { return false }
            switch supervisor.state {
            case .running:
                return true
            case .failed, .portInUse:
                return false
            case .stopped, .starting, .stopping:
                break
            }
            if Date() >= deadline { return false }
            try? await Task.sleep(nanoseconds: UInt64(pollInterval * 1_000_000_000))
        }
    }

    /// The running engine's ready record must name the plan's workspace and the
    /// pid the supervisor is watching. The engine writes the resolved workspace
    /// path, the plan carries the one the plist names, so both are resolved.
    private func readyWorkspaceMatches(_ plan: TakeoverPlan) -> Bool {
        guard case .running(_, let pid, _) = supervisor.state,
              let data = try? Data(contentsOf: home.readyRecord),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let workspace = object["workspace"] as? String,
              let readyPID = object["pid"] as? Int else { return false }
        return readyPID == Int(pid) && Self.resolved(workspace) == Self.resolved(plan.workspace)
    }

    // MARK: Trash

    struct TrashEntry: Equatable {
        let path: String
        let trashedTo: String?
        let error: String?
    }

    /// Trashes what the engine offered, after re-checking each path here. A
    /// path that fails the check, or cannot be trashed, stays in place and is
    /// reported through `left`; nothing is deleted outright.
    private func trashOffered(
        _ offered: [TakeoverPlan.Candidate], plan: TakeoverPlan, left: inout [String]
    ) -> [TrashEntry] {
        var entries: [TrashEntry] = []
        var seen = Set<String>()
        for candidate in offered where seen.insert(candidate.path).inserted {
            guard let url = trashable(candidate.path, plan: plan) else {
                left.append(candidate.path)
                continue
            }
            do {
                let resulting = try trashing.trash(url)
                entries.append(TrashEntry(path: url.path, trashedTo: resulting?.path, error: nil))
            } catch {
                entries.append(TrashEntry(path: url.path, trashedTo: nil, error: error.localizedDescription))
                left.append(url.path)
            }
        }
        return entries
    }

    /// Absolute, inside the home folder, and neither the workspace or runtime
    /// root, nor inside or above either, with symlinks resolved on both sides.
    /// The candidate itself may be a symlink (the shim is one), so it is checked
    /// with lstat: a dangling link is still there to be trashed. The engine
    /// checked this too; the app checks again before it trashes anything.
    func trashable(_ path: String, plan: TakeoverPlan) -> URL? {
        guard path.hasPrefix("/") else { return nil }
        // The lexical path is the one that is trashed, so every check is made on it.
        // Where the kernel would resolve the candidate's parent to a different
        // place (a `..` after a symlink), the two readings disagree and the
        // candidate stays in place.
        let lexical = Self.standard(path)
        guard let onDisk = Self.realParent(path), onDisk == Self.realParent(lexical) else { return nil }
        let resolvedPath = Self.resolved(lexical)
        guard lexical.hasPrefix(Self.standard(home.home.path) + "/"),
              resolvedPath.hasPrefix(Self.resolved(home.home.path) + "/") else { return nil }
        for guarded in [plan.workspace, plan.runtimeRoot] where !guarded.isEmpty {
            for other in [Self.standard(guarded), Self.resolved(guarded)]
            where Self.overlaps(lexical, other) || Self.overlaps(resolvedPath, other) {
                return nil
            }
        }
        var status = stat()
        guard lstat(lexical, &status) == 0 else { return nil }
        return URL(fileURLWithPath: lexical)
    }

    private func writeTrashRecord(id: String, entries: [TrashEntry]) {
        let records: [[String: Any]] = entries.map { entry in
            [
                "path": entry.path,
                "trashed_to": entry.trashedTo as Any? ?? NSNull(),
                "error": entry.error as Any? ?? NSNull(),
            ]
        }
        guard let data = try? JSONSerialization.data(withJSONObject: records, options: [.prettyPrinted, .sortedKeys]) else {
            return
        }
        let url = home.takeoverDir.appendingPathComponent(id, isDirectory: true)
            .appendingPathComponent("trash.json")
        try? data.write(to: url, options: .atomic)
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }

    // MARK: Helpers

    private func readPlan() async -> TakeoverPlan? {
        guard let result = try? await runner.run(["plan", "--json"] + scope, allowBackup: false) else { return nil }
        return TakeoverPlan.decode(result.json)
    }

    private func call(_ arguments: [String], allowBackup: Bool = false) async -> TakeoverAnswer? {
        guard let result = try? await runner.run(arguments, allowBackup: allowBackup) else { return nil }
        return TakeoverAnswer.decode(result.json)
    }

    private func journalSha(id: String) -> String? {
        guard !id.isEmpty, !id.contains("/"), !id.hasPrefix(".") else { return nil }
        let journal = home.takeoverDir.appendingPathComponent(id, isDirectory: true)
            .appendingPathComponent("journal.json")
        guard let data = try? Data(contentsOf: journal),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let sha = object["plist_sha256"] as? String, !sha.isEmpty else { return nil }
        return sha
    }

    /// Where the old engine serves while the old install is still in place.
    private func oldOrigin(_ plan: TakeoverPlan) -> Origin? {
        guard plan.oldRunning else { return nil }
        return Origin("http://127.0.0.1:\(plan.port)")
    }

    /// Where the old engine serves once a rollback has proven it back.
    private func restoredOrigin(_ plan: TakeoverPlan) -> Origin? {
        Origin("http://127.0.0.1:\(plan.port)")
    }

    private func answeringOrigin(_ candidate: Origin?) async -> Origin? {
        guard let candidate, await probe(candidate) else { return nil }
        return candidate
    }

    /// One credential-free status request to the origin, through the app's own probe.
    static func probeOrigin(_ origin: Origin) async -> Bool {
        await withCheckedContinuation { continuation in
            Probe().check(origin) { continuation.resume(returning: $0) }
        }
    }

    /// Whether a refusal code persists the external choice.
    static func isDeliberateRefusal(_ code: String) -> Bool {
        TakeoverRefusal.deliberate.contains(code)
    }

    /// Whether a settled outcome persists the external choice, so the next launch
    /// does not try the move again. Only the plan's deliberate verdicts on the old
    /// install do, and so does a rollback that completed after the bundled engine
    /// failed (the user retries through Use Ciaobot on This Mac). Every other
    /// outcome keeps the saved local choice.
    static func savesExternalChoice(_ outcome: Outcome) -> Bool {
        switch outcome {
        case .refused(let code, _, _):
            // The old install changed while stopped: the move cannot resume, and a
            // launch that tries again would only repeat the same refusal.
            return isDeliberateRefusal(code) || code == "plist_changed_stopped"
        case .rolledBack(let code, _, _): return TakeoverRefusal.bundledFailure.contains(code)
        case .notNeeded, .done, .deferred: return false
        }
    }

    /// Launches in a row that end rolled back by an engine-level refusal before the
    /// external choice is persisted. The second one persists it, so a launch does
    /// not bounce the old engine again; Use Ciaobot on This Mac retries.
    static let rolledBackStreakLimit = 2

    /// The streak after an outcome, and whether the saved choice must now persist
    /// external. Only a rollback that does not persist by itself counts (a
    /// bundled-engine failure already does), and a cancel is a user choice, not a
    /// refusal. A completed takeover resets the streak; any other outcome leaves it.
    static func rolledBackStreak(after outcome: Outcome, previous: Int) -> (count: Int, persistsExternal: Bool) {
        switch outcome {
        case .done:
            return (0, false)
        case .rolledBack(let code, _, _) where code != "cancelled" && !savesExternalChoice(outcome):
            let count = previous + 1
            return (count, count >= rolledBackStreakLimit)
        case .rolledBack, .refused, .notNeeded, .deferred:
            return (previous, false)
        }
    }

    /// The directory a path's parent really is, with symlinks resolved by the
    /// kernel: a `..` after a symlink goes to the target's parent. nil when the
    /// parent does not exist or the path has no parent component.
    private static func realParent(_ path: String) -> String? {
        guard let slash = path.lastIndex(of: "/") else { return nil }
        let parent = slash == path.startIndex ? "/" : String(path[..<slash])
        guard let resolvedPointer = realpath(parent, nil) else { return nil }
        defer { free(resolvedPointer) }
        return String(cString: resolvedPointer)
    }

    /// Standardized, symlinks left as they are: what the candidate is called on disk.
    private static func standard(_ path: String) -> String {
        URL(fileURLWithPath: path).standardizedFileURL.path
    }

    /// Standardized with every symlink resolved: where the path really is.
    static func resolved(_ path: String) -> String {
        URL(fileURLWithPath: path).resolvingSymlinksInPath().standardizedFileURL.path
    }

    /// True when the two paths are the same, or one lies inside the other.
    private static func overlaps(_ a: String, _ b: String) -> Bool {
        a == b || a.hasPrefix(b + "/") || b.hasPrefix(a + "/")
    }

    struct Confirmation {
        let activeChats: Int
        let title: String
        let body: String
        let confirm: String

        init(activeChats: Int, upgradeFrom version: String? = nil) {
            self.activeChats = activeChats
            let warning: String
            switch activeChats {
            case 0: warning = ""
            case 1: warning = tr("This will interrupt 1 active chat.")
            case 2...: warning = tr("This will interrupt {n} active chats.", ["n": activeChats])
            default: warning = tr("Any active chats will be interrupted.")
            }
            if let version {
                let safe = version.range(of: #"^1\.[0-9]{1,2}\.[0-9]{1,3}\z"#, options: .regularExpression) != nil
                title = safe ? tr("Upgrade Ciaobot {version}?", ["version": version]) : tr("Upgrade Ciaobot on this Mac?")
                confirm = tr("Upgrade now")
                body = tr("Ciaobot will back up your workspace, move your setup into this app and verify that it works. If the upgrade fails, Ciaobot will try to restore your previous setup.\n\nYou don’t need to download another version first.")
                    + (warning.isEmpty ? "" : "\n\n" + warning)
            } else {
                title = tr("Move Ciaobot into the app now?")
                confirm = tr("Move Now")
                body = warning + " " + tr("Your workspaces, chats, schedules and settings stay where they are.")
            }
        }

        @MainActor func present() -> Bool {
            EngineLifecycle.presentConfirmation(title: title, body: body, confirm: confirm, cancel: tr("Later"))
        }
    }

    #if DEBUG
    /// `CIAOBOT_MAC_TEST_TAKEOVER_LABEL`: a test label for the takeover command.
    /// Compiled out of release builds. Only a plain label, and never the live one.
    static func testLabel(environment: [String: String]) -> String? {
        guard let raw = environment["CIAOBOT_MAC_TEST_TAKEOVER_LABEL"], !raw.isEmpty,
              raw.count <= 128, raw != TakeoverLabel.live,
              raw.allSatisfy({ ($0.isASCII && ($0.isLetter || $0.isNumber)) || $0 == "." || $0 == "-" || $0 == "_" })
        else { return nil }
        return raw
    }
    #endif
}
