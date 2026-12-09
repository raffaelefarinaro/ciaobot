import XCTest
import AppKit
import SwiftUI
import Network

@testable import CiaobotMac

// MARK: - Fakes (own file copies, like every suite here)

/// Records what the supervisor asked instead of running any process.
private final class LifecycleProcesses: EngineProcessRunning {
    var onExit: ((Int32, Int32) -> Void)?
    var spawns: [(launch: BundledEngineLaunch, log: URL)] = []
    var terminated: [Int32] = []
    var terminateKeepsAlive = false
    var killed: [Int32] = []
    var alive: [Int32: EngineProcessInfo] = [:]
    var nextPID: Int32 = 5000
    var testTLSIdentity: LocalEngineTLSIdentity?
    func tlsIdentity(_ pid: Int32) -> LocalEngineTLSIdentity? {
        testTLSIdentity?.pid == pid ? testTLSIdentity : nil
    }

    func spawn(_ launch: BundledEngineLaunch, log: URL) throws -> Int32 {
        spawns.append((launch, log))
        nextPID += 1
        return nextPID
    }
    func terminate(_ pid: Int32) { terminated.append(pid); if !terminateKeepsAlive { alive[pid] = nil } }
    func kill(_ pid: Int32) { killed.append(pid); alive[pid] = nil }
    func inspect(_ pid: Int32) -> EngineProcessInfo? { alive[pid] }
}

private final class LifecycleIdentity: EngineIdentityChecking {
    var answer: EngineIdentity?
    func identity(of origin: Origin, completion: @escaping (EngineIdentity?) -> Void) {
        completion(answer)
    }
}

/// A clock and scheduler in one: `advance` moves time and runs what falls due.
private final class LifecycleTime {
    var now = Date(timeIntervalSince1970: 1_800_000_000)
    private var queue: [(due: Date, work: () -> Void)] = []

    func schedule(_ delay: TimeInterval, _ work: @escaping () -> Void) {
        queue.append((now.addingTimeInterval(delay), work))
    }

    func advance(_ seconds: TimeInterval, step: TimeInterval = 0.25) {
        let end = now.addingTimeInterval(seconds)
        while now < end {
            now = min(now.addingTimeInterval(step), end)
            while let index = queue.firstIndex(where: { $0.due <= now }) {
                queue.remove(at: index).work()
            }
        }
    }
}

/// Records the confirmations and decides. No test shows a modal alert.
@MainActor
private final class LifecycleDialogSpy {
    private(set) var titles: [String] = []
    private(set) var bodies: [String] = []
    var result = false

    func present(_ dialog: EngineQuitDialog) -> Bool {
        titles.append(dialog.title)
        bodies.append(dialog.body)
        return result
    }
}

/// Holds the blockers completions so a test can release them: a deferred
/// terminate must wait for the fetch exactly like the real one does.
private final class LifecycleBlockers: RestartBlockersFetching {
    private(set) var identities: [LocalEngineTLSIdentity] = []
    var answer: Int?
    private var completions: [(Int?) -> Void] = []

    func activeChats(of identity: LocalEngineTLSIdentity, completion: @escaping (Int?) -> Void) {
        identities.append(identity)
        completions.append(completion)
    }

    func answerAll() {
        let answer = answer
        completions.forEach { $0(answer) }
        completions = []
    }
}

private final class LifecycleMenuBar: MenuBarControlling {
    private(set) var quittingCount = 0
    func start() {}
    func stop() {}
    func setQuittingTitle() { quittingCount += 1 }
    private(set) var localModes: [Bool] = []
    func setLocalEngineMode(_ local: Bool) { localModes.append(local) }
}

/// A window double that records close without performing it: the login-launch
/// close must reach this window, and no test orders a real one in.
@MainActor
private final class LifecycleSpyWindow: NSWindow {
    private(set) var closeCount = 0

    override func close() {
        closeCount += 1
    }
}

/// A menu-bar item double, like the one in `MenuBarTests`.
@MainActor
private final class LifecycleStatusItem: MenuBarStatusItem {
    var title: String?
    var image: NSImage?
    var toolTip: String?
    var menu: NSMenu?
    var isVisible = false
    private(set) var removeCount = 0

    func remove() { removeCount += 1 }
}

@MainActor
private final class LifecycleStatusItemFactory: StatusItemFactory {
    private(set) var items: [LifecycleStatusItem] = []

    func makeStatusItem(length: CGFloat) -> MenuBarStatusItem {
        let item = LifecycleStatusItem()
        items.append(item)
        return item
    }
}

private final class LifecycleEraser: WebsiteDataStoreErasing {
    func remove(identifier: UUID, completion: @escaping (Error?) -> Void) {
        completion(nil)
    }
}

/// An answer without contacting anything.
private final class LifecycleProbe: ProbeChecking {
    func check(_ origin: Origin, completion: @escaping (Bool) -> Void) {
        completion(true)
    }
}

// MARK: - Apple-event construction

/// Builds the events `EngineLifecycle` decides on. Constructed descriptors are
/// the unit-test stand-in for real launch and quit events; no test launches an
/// app or a login item.
private func appleEvent(_ classID: FourCharCode, _ eventID: FourCharCode) -> NSAppleEventDescriptor {
    NSAppleEventDescriptor(
        eventClass: classID,
        eventID: eventID,
        targetDescriptor: NSAppleEventDescriptor.null(),
        returnID: AEReturnID(kAutoGenerateReturnID),
        transactionID: AETransactionID(kAnyTransactionID)
    )
}

private func quitEvent(reason: OSType?) -> NSAppleEventDescriptor {
    let event = appleEvent(kCoreEventClass, kAEQuitApplication)
    if let reason {
        event.setAttribute(NSAppleEventDescriptor(enumCode: reason), forKeyword: kAEQuitReason)
    }
    return event
}

private func launchEvent(propDataKeyword: AEKeyword?) -> NSAppleEventDescriptor {
    let event = appleEvent(kCoreEventClass, kAEOpenApplication)
    if let propDataKeyword {
        event.setParam(NSAppleEventDescriptor(enumCode: propDataKeyword), forKeyword: keyAEPropData)
    }
    return event
}

/// The presenter double, like the one in `LocalEngineWiringTests`.
@MainActor
private final class LifecycleMainWindowPresenter: MainWindowPresenting {
    private(set) var presentCount = 0
    @discardableResult func present() -> Bool { presentCount += 1; return true }
}

// MARK: - Tests

@MainActor
final class EngineLifecycleTests: XCTestCase {
    private var tmp: URL!
    private var home: EngineHome!
    private var engineRoot: URL!
    private let processes = LifecycleProcesses()
    private let identity = LifecycleIdentity()
    private let time = LifecycleTime()
    private var suiteName = ""
    private var defaults: UserDefaults!
    private var lastServer: UserDefaultsLastServerStore!
    private var hostStore: UserDefaultsHostListStore!
    private let dialogs = LifecycleDialogSpy()
    private let blockers = LifecycleBlockers()
    private var replies: [Bool] = []
    private let menuBar = LifecycleMenuBar()

    override func setUpWithError() throws {
        tmp = FileManager.default.temporaryDirectory
            .appendingPathComponent("EngineLifecycleTests-\(UUID().uuidString)", isDirectory: true)
        let physical = tmp.resolvingSymlinksInPath()
        try FileManager.default.createDirectory(at: physical, withIntermediateDirectories: true)
        tmp = physical
        home = EngineHome(home: tmp.appendingPathComponent("home", isDirectory: true))
        try FileManager.default.createDirectory(at: home.stateDir, withIntermediateDirectories: true)
        engineRoot = tmp.appendingPathComponent("Ciaobot.app/Contents/Resources/engine", isDirectory: true)
        suiteName = IsolatedDefaults.makeName("EngineLifecycle")
        defaults = UserDefaults(suiteName: suiteName)
        defaults.removePersistentDomain(forName: suiteName)
        lastServer = UserDefaultsLastServerStore(defaults: defaults)
        hostStore = UserDefaultsHostListStore(defaults: defaults, lastServer: lastServer)
        replies = []
    }

    override func tearDownWithError() throws {
        IsolatedDefaults.remove(suiteName)
        defaults = nil
        lastServer = nil
        hostStore = nil
        try? FileManager.default.removeItem(at: tmp)
    }

    // MARK: Pure facts

    func testQuitReasonForEverySessionEndingCode() {
        for reason in [kAELogOut, kAEReallyLogOut, kAEShowRestartDialog, kAERestart, kAEShowShutdownDialog, kAEShutDown] {
            XCTAssertEqual(EngineLifecycle.quitReason(quitEvent(reason: reason)), .system, "\(reason)")
        }
    }

    func testAQuitWithoutAReasonOrEventIsAUserQuit() {
        XCTAssertEqual(EngineLifecycle.quitReason(quitEvent(reason: nil)), .user,
                       "the tray and the app menu send no Apple event")
        XCTAssertEqual(EngineLifecycle.quitReason(nil), .user)
        // An unrelated value is not one of the session-ending reasons.
        XCTAssertEqual(EngineLifecycle.quitReason(quitEvent(reason: kAEQuitAll)), .user)
        // A reason only counts on a quit event.
        XCTAssertEqual(EngineLifecycle.quitReason(launchEvent(propDataKeyword: nil)), .user)
    }

    func testLoginLaunchDetection() {
        XCTAssertTrue(EngineLifecycle.isLoginLaunch(launchEvent(propDataKeyword: keyAELaunchedAsLogInItem)))
        // A plain launch, an unrelated key, another event, and no event at all.
        XCTAssertFalse(EngineLifecycle.isLoginLaunch(launchEvent(propDataKeyword: nil)))
        XCTAssertFalse(EngineLifecycle.isLoginLaunch(launchEvent(propDataKeyword: keyAELaunchedAsServiceItem)))
        XCTAssertFalse(EngineLifecycle.isLoginLaunch(quitEvent(reason: nil)))
        XCTAssertFalse(EngineLifecycle.isLoginLaunch(nil))
    }

    func testQuitMessageCopyForNilZeroAndThreeBlockers() {
        let base = "This also stops Ciaobot on this Mac: chats, schedules and access from your phone pause until you open Ciaobot again."
        let none = EngineLifecycle.quitMessage(blockers: nil)
        XCTAssertEqual(none.title, "Quit Ciaobot?")
        XCTAssertEqual(none.body, base)
        XCTAssertEqual(EngineLifecycle.quitMessage(blockers: 0).body, base, "zero blockers add nothing")
        // restart_blockers also counts open questions, permissions and
        // background agents, so the copy never claims a chat count.
        let suffix = " Chats or background work are still running and will be interrupted."
        XCTAssertEqual(EngineLifecycle.quitMessage(blockers: 3).body, base + suffix)
        XCTAssertEqual(EngineLifecycle.quitMessage(blockers: 1).body, base + suffix)
    }

    func testAnUpdateInstallIsItsOwnQuitReason() {
        XCTAssertEqual(EngineLifecycle.quitReason(nil, updateInstall: true), .update)
        XCTAssertEqual(EngineLifecycle.quitReason(quitEvent(reason: nil), updateInstall: true), .update)
        XCTAssertEqual(EngineLifecycle.quitReason(nil, updateInstall: false), .user)
    }

    func testTerminationPlanTable() {
        let running = EngineState.running(origin: Origin("https://127.0.0.1:8778")!, pid: 5, startupID: "x")
        // No supervisor, or an engine that is not running: leave at once.
        for state in [nil, EngineState.stopped, EngineState.failed("boom"), EngineState.portInUse(8443)] as [EngineState?] {
            XCTAssertEqual(EngineLifecycle.terminationPlan(engineState: state, quitReason: .user), .terminateNow)
        }
        // A stop already in progress is joined, never restarted or skipped.
        XCTAssertEqual(EngineLifecycle.terminationPlan(engineState: .stopping, quitReason: .user),
                       .stopThenTerminate(grace: 35))
        // A system quit of a starting or running engine stops it and never asks.
        XCTAssertEqual(EngineLifecycle.terminationPlan(engineState: .starting, quitReason: .system),
                       .stopThenTerminate(grace: 20))
        XCTAssertEqual(EngineLifecycle.terminationPlan(engineState: running, quitReason: .system),
                       .stopThenTerminate(grace: 20))
        // A user quit of a starting or running engine asks first.
        XCTAssertEqual(EngineLifecycle.terminationPlan(engineState: .starting, quitReason: .user), .confirm)
        XCTAssertEqual(EngineLifecycle.terminationPlan(engineState: running, quitReason: .user), .confirm)
        // An update install stops a starting or running engine with the full
        // quit grace, and never asks.
        XCTAssertEqual(EngineLifecycle.terminationPlan(engineState: .starting, quitReason: .update),
                       .stopThenTerminate(grace: 35))
        XCTAssertEqual(EngineLifecycle.terminationPlan(engineState: running, quitReason: .update),
                       .stopThenTerminate(grace: 35))
        XCTAssertEqual(EngineLifecycle.terminationPlan(engineState: .stopped, quitReason: .update), .terminateNow)
    }

    func testThisMacEnabledFollowsTheStoredChoiceElseTheMode() {
        XCTAssertTrue(EngineLifecycle.thisMacEnabled(saved: nil, mode: .local), "an existing local install keeps its engine")
        XCTAssertFalse(EngineLifecycle.thisMacEnabled(saved: nil, mode: .external), "an existing external install starts nothing new")
        XCTAssertTrue(EngineLifecycle.thisMacEnabled(saved: true, mode: .external))
        XCTAssertFalse(EngineLifecycle.thisMacEnabled(saved: false, mode: .external))
        XCTAssertFalse(EngineLifecycle.thisMacEnabled(saved: false, mode: .local))
    }

    func testTheLaunchStartsTheEngineInLocalModeOrWhileEnabledAndRunnable() {
        XCTAssertTrue(EngineLifecycle.startsEngineAtLaunch(mode: .local, enabled: false, canRun: false),
                      "local mode always starts (a missing engine reports its failure)")
        XCTAssertTrue(EngineLifecycle.startsEngineAtLaunch(mode: .external, enabled: true, canRun: true))
        XCTAssertFalse(EngineLifecycle.startsEngineAtLaunch(mode: .external, enabled: true, canRun: false))
        XCTAssertFalse(EngineLifecycle.startsEngineAtLaunch(mode: .external, enabled: false, canRun: true))
    }

    func testTheStopConfirmationCopyFollowsTheQuitDialogRules() {
        let quiet = EngineLifecycle.stopMessage(blockers: 0)
        XCTAssertEqual(quiet.title, "Stop Ciaobot on This Mac?")
        XCTAssertEqual(quiet.body, "Chats and schedules on this Mac stop until you start it again.")
        XCTAssertEqual(EngineLifecycle.stopMessage(blockers: nil).body, quiet.body, "no count says nothing about work")
        XCTAssertEqual(EngineLifecycle.stopMessage(blockers: 2).body,
                       "Chats and schedules on this Mac stop until you start it again. Chats or background work are still running and will be interrupted.")
    }

    func testTheThisMacRowOffersStopOnlyInTheBackgroundAndStartWhileDown() {
        let running = EngineState.running(origin: Origin("https://127.0.0.1:8778")!, pid: 5, startupID: "x")
        XCTAssertEqual(ThisMacEngineRow.actions(state: running, current: false), [.stop])
        XCTAssertEqual(ThisMacEngineRow.actions(state: .starting, current: false), [.stop])
        XCTAssertEqual(ThisMacEngineRow.actions(state: running, current: true), [], "the current server stops by quitting")
        XCTAssertEqual(ThisMacEngineRow.actions(state: .starting, current: true), [])
        for state in [EngineState.stopped, .failed("boom"), .portInUse(8443)] {
            XCTAssertEqual(ThisMacEngineRow.actions(state: state, current: false), [.start])
        }
        XCTAssertEqual(ThisMacEngineRow.actions(state: .stopping, current: false), [], "nothing while a stop drains")

        XCTAssertEqual(ThisMacEngineRow.subtitle(state: running), "Running in the background")
        XCTAssertEqual(ThisMacEngineRow.subtitle(state: .stopped), "Stopped")
        XCTAssertEqual(ThisMacEngineRow.subtitle(state: .starting), "Starting…")
        XCTAssertEqual(ThisMacEngineRow.subtitle(state: .failed("Engine exited\nagain")), "Engine exited again")
        XCTAssertEqual(ThisMacEngineRow.subtitle(state: .portInUse(8443)), "Stopped: port 8443 is in use")
        XCTAssertEqual(ThisMacEngineRow.stopTitle, "Stop Ciaobot on This Mac…")
        XCTAssertEqual(ThisMacEngineRow.startTitle, "Start Ciaobot on This Mac")
    }

    func testBlockersParseCountsAndRefusesEverythingElse() {
        XCTAssertEqual(RestartBlockersProbe.activeChats(
            status: 200,
            data: Data(#"{"restart_blockers":[{"chat_id":"a"},{"chat_id":"b"},{"chat_id":"c"}]}"#.utf8)
        ), 3)
        XCTAssertEqual(RestartBlockersProbe.activeChats(status: 200, data: Data(#"{"restart_blockers":[]}"#.utf8)), 0)
        // Anything else is no count, not zero.
        XCTAssertNil(RestartBlockersProbe.activeChats(status: 404, data: Data(#"{"restart_blockers":[]}"#.utf8)))
        XCTAssertNil(RestartBlockersProbe.activeChats(status: 200, data: Data("not json".utf8)))
        XCTAssertNil(RestartBlockersProbe.activeChats(status: 200, data: Data(#"{"restart_blockers":42}"#.utf8)))
        XCTAssertNil(RestartBlockersProbe.activeChats(status: 200, data: Data(#"{"other":[]}"#.utf8)))
        let oversized = Data(count: RestartBlockersProbe.maximumResponseBytes + 1)
        XCTAssertNil(RestartBlockersProbe.activeChats(status: 200, data: oversized), "an oversized body is no count")
    }

    // MARK: Helpers for the delegate

    private func makeSupervisor() -> EngineSupervisor {
        EngineSupervisor(
            engine: BundledEngine(root: engineRoot),
            home: home,
            processes: processes,
            identity: identity,
            environment: ["PATH": "/usr/bin"],
            clock: { [time] in time.now },
            schedule: { [time] delay, work in time.schedule(delay, work) }
        )
    }

    private func writeReady(pid: Int32, port: Int = 8777, tlsPort: Int = 8778, startupID: String = "abc123") throws {
        let json = #"{"schema":1,"pid":\#(pid),"port":\#(port),"tls_port":\#(tlsPort),"startup_id":"\#(startupID)","workspace":"/w","bootstrap":false}"#
        try json.write(to: home.readyRecord, atomically: true, encoding: .utf8)
        processes.testTLSIdentity = LocalEngineTLSIdentity(pid: pid, startupID: startupID, port: tlsPort,
                                                           sha256: String(repeating: "a", count: 64))
    }

    /// Brings the fake engine to `running` and returns its pid.
    private func bringUp(_ supervisor: EngineSupervisor, port: Int = 8777) throws -> Int32 {
        supervisor.start()
        let pid = processes.nextPID
        try writeReady(pid: pid, port: port)
        identity.answer = EngineIdentity(pid: pid, startupID: "abc123")
        time.advance(0.5)
        return pid
    }

    /// Brings the fake engine into `portInUse`: it started, found the port
    /// held, and exited 69.
    private func collidePort(_ supervisor: EngineSupervisor) -> Int32 {
        supervisor.start()
        let pid = processes.nextPID
        processes.onExit?(pid, 69)
        return pid
    }

    private func makeDelegate(
        mode: EngineMode,
        supervisor: EngineSupervisor? = nil,
        modeStore: EngineModeStoring = TransientEngineModeStore(),
        stopDialog: (@MainActor (EngineQuitDialog) -> Bool)? = nil,
        launchEvent: (() -> NSAppleEventDescriptor?)? = nil,
        mainWindow: (@MainActor () -> NSWindow?)? = nil,
        quitDialog: (@MainActor (EngineQuitDialog) -> Bool)? = nil,
        updateQuit: UpdateQuitIntent? = nil,
        loginCloseSchedule: LoginLaunchWindowCloser.Schedule? = nil,
        launched: Bool = false
    ) -> AppDelegate {
        let delegate = AppDelegate(
            session: AppSessionStatus(),
            presenter: LifecycleMainWindowPresenter(),
            makeMenuBar: { _, _, _, _ in self.menuBar },
            engineMode: modeStore,
            mode: mode,
            supervisor: supervisor,
            lastServer: lastServer,
            hostStore: hostStore,
            launchEvent: launchEvent ?? { nil },
            mainWindow: mainWindow,
            quitDialog: quitDialog ?? { [dialogs] dialog in dialogs.present(dialog) },
            restartBlockers: blockers,
            stopDialog: stopDialog ?? { [dialogs] dialog in dialogs.present(dialog) },
            engineCanRun: true,
            replyToTerminate: { [self] terminate in replies.append(terminate) },
            updateQuit: updateQuit,
            loginCloseSchedule: loginCloseSchedule
        )
        // The tray surfaces are handed over at launch; a started app runs no
        // second engine (a running or starting supervisor ignores `start()`).
        if launched {
            delegate.applicationDidFinishLaunching(Notification(name: NSApplication.didFinishLaunchingNotification))
        }
        return delegate
    }

    /// The terminate reply for a delegate call, as AppKit would consume it.
    private func shouldTerminate(_ delegate: AppDelegate) -> NSApplication.TerminateReply {
        delegate.applicationShouldTerminate(NSApplication.shared)
    }

    /// The engine alone decides the quit: with the window on another server
    /// and This Mac running in the background, a quit still asks and drains.
    func testAQuitWithTheEngineRunningBehindAnotherServerAsksAndDrains() throws {
        let supervisor = makeSupervisor()
        let pid = try bringUp(supervisor)
        dialogs.result = true
        blockers.answer = 0
        let delegate = makeDelegate(mode: .external, supervisor: supervisor)

        XCTAssertEqual(shouldTerminate(delegate), .terminateLater)
        blockers.answerAll()
        XCTAssertEqual(dialogs.titles, ["Quit Ciaobot?"])
        XCTAssertEqual(processes.terminated, [pid], "a confirmed quit stops the background engine")
        XCTAssertEqual(replies, [])
        processes.onExit?(pid, 0)
        XCTAssertEqual(replies, [true])
    }

    /// Another server in the window and no engine running: nothing to stop.
    func testAQuitWithNoEngineRunningTerminatesNowWithoutAsking() {
        let delegate = makeDelegate(mode: .external, supervisor: makeSupervisor())
        XCTAssertEqual(shouldTerminate(delegate), .terminateNow)
        XCTAssertEqual(dialogs.titles, [])
        XCTAssertEqual(processes.terminated, [])
    }

    // MARK: Launch (This Mac enabled)

    func testTheLaunchStartsTheEngineBehindAnotherServerWhenThisMacIsEnabled() {
        let store = TransientEngineModeStore()
        store.mode = .external
        store.thisMacEnabled = true
        _ = makeDelegate(mode: .external, supervisor: makeSupervisor(), modeStore: store, launched: true)
        XCTAssertEqual(processes.spawns.count, 1, "an enabled This Mac runs while the window shows another server")
    }

    func testTheLaunchLeavesADisabledOrUnsetThisMacStoppedBehindAnotherServer() {
        let stopped = TransientEngineModeStore()
        stopped.mode = .external
        stopped.thisMacEnabled = false
        _ = makeDelegate(mode: .external, supervisor: makeSupervisor(), modeStore: stopped, launched: true)
        XCTAssertEqual(processes.spawns.count, 0, "an explicit Stop survives the relaunch")

        let legacy = TransientEngineModeStore()
        legacy.mode = .external
        _ = makeDelegate(mode: .external, supervisor: makeSupervisor(), modeStore: legacy, launched: true)
        XCTAssertEqual(processes.spawns.count, 0, "an external install from before the choice starts nothing new")
    }

    func testTheLaunchStillStartsTheEngineInLocalModeWithTheChoiceUnset() {
        let legacy = TransientEngineModeStore()
        legacy.mode = .local
        let delegate = makeDelegate(mode: .local, supervisor: makeSupervisor(), modeStore: legacy, launched: true)
        XCTAssertEqual(processes.spawns.count, 1)
        XCTAssertTrue(delegate.thisMacEnabled, "unset follows local mode")
        XCTAssertNil(legacy.thisMacEnabled, "the launch records nothing")
    }

    // MARK: Stop and Start on the Servers page

    func testStopAsksWithTheBlockerLineAndAConfirmedStopDisablesThisMac() throws {
        let supervisor = makeSupervisor()
        let pid = try bringUp(supervisor)
        let store = TransientEngineModeStore()
        store.mode = .external
        store.thisMacEnabled = true
        blockers.answer = 2
        dialogs.result = false
        let delegate = makeDelegate(mode: .external, supervisor: supervisor, modeStore: store)
        let engine = try XCTUnwrap(delegate.thisMac)

        engine.requestStop()
        XCTAssertEqual(blockers.identities.count, 1, "the count comes from the engine's own route")
        blockers.answerAll()
        XCTAssertEqual(dialogs.titles, ["Stop Ciaobot on This Mac?"])
        XCTAssertTrue(dialogs.bodies.first?.hasSuffix(" Chats or background work are still running and will be interrupted.") ?? false)
        XCTAssertEqual(processes.terminated, [], "Cancel stops nothing")
        XCTAssertEqual(store.thisMacEnabled, true)

        dialogs.result = true
        engine.requestStop()
        blockers.answerAll()
        XCTAssertEqual(processes.terminated, [pid], "a confirmed Stop drains the engine")
        XCTAssertEqual(store.thisMacEnabled, false, "and This Mac stays off")
        XCTAssertFalse(delegate.thisMacEnabled)
        processes.onExit?(pid, 0)
        XCTAssertEqual(supervisor.state, .stopped)
        XCTAssertEqual(replies, [], "a Stop is not a quit")
    }

    func testStopIsNotOfferedForAStoppedEngineAndStartEnablesAndStartsIt() throws {
        let supervisor = makeSupervisor()
        let store = TransientEngineModeStore()
        store.mode = .external
        store.thisMacEnabled = false
        let delegate = makeDelegate(mode: .external, supervisor: supervisor, modeStore: store)
        let engine = try XCTUnwrap(delegate.thisMac)

        engine.requestStop()
        XCTAssertEqual(dialogs.titles, [], "nothing to stop")

        engine.start()
        XCTAssertEqual(store.thisMacEnabled, true)
        XCTAssertEqual(processes.spawns.count, 1)
        engine.start()
        XCTAssertEqual(processes.spawns.count, 1, "a starting engine is not started twice")
    }

    /// A user quit of a running local engine: the count is fetched, the one
    /// confirmation decides, and a confirmed quit stops the engine and leaves
    /// only after it has exited.
    func testAUserQuitOfARunningEngineAsksAndStopsAfterTheConfirm() throws {
        let supervisor = makeSupervisor()
        let pid = try bringUp(supervisor)
        dialogs.result = true
        blockers.answer = 3
        let delegate = makeDelegate(mode: .local, supervisor: supervisor, launched: true)

        XCTAssertEqual(shouldTerminate(delegate), .terminateLater, "the confirmation defers termination")
        XCTAssertEqual(blockers.identities.count, 1, "the fetch starts with the terminate request")
        blockers.answerAll()
        XCTAssertEqual(dialogs.titles, ["Quit Ciaobot?"])
        XCTAssertTrue(dialogs.bodies.first?.hasSuffix(" Chats or background work are still running and will be interrupted.") ?? false,
                      "the dialog says work is still running")
        XCTAssertEqual(blockers.identities.compactMap { $0.origin?.canonicalKey }, ["https://127.0.0.1:8778"],
                       "the count comes from the engine's own origin")
        XCTAssertEqual(processes.terminated, [pid], "a confirmed quit SIGTERMs the engine")
        XCTAssertEqual(menuBar.quittingCount, 1, "the tray shows the stopping line")
        XCTAssertEqual(replies, [], "no reply before the engine is gone")
        processes.onExit?(pid, 0)
        XCTAssertEqual(replies, [true], "the app leaves only after the drain")
    }

    /// **Cancel** keeps the engine and the choice: no stop, a false reply, and
    /// a second quit that starts a fresh flow.
    func testACancelledQuitStopsNothingAndLeavesTheFlowFresh() throws {
        let supervisor = makeSupervisor()
        let pid = try bringUp(supervisor)
        dialogs.result = false
        blockers.answer = 2
        let delegate = makeDelegate(mode: .local, supervisor: supervisor)

        XCTAssertEqual(shouldTerminate(delegate), .terminateLater)
        blockers.answerAll()
        XCTAssertEqual(dialogs.titles.count, 1)
        XCTAssertEqual(processes.terminated, [], "cancel never stops the engine")
        XCTAssertEqual(replies, [false])
        XCTAssertEqual(supervisor.state,
                       EngineState.running(origin: Origin("https://127.0.0.1:8778")!, pid: pid, startupID: "abc123"),
                       "the engine keeps draining nothing; it runs on")

        // The cancellation reset the flow, so a second quit is a fresh one.
        XCTAssertEqual(shouldTerminate(delegate), .terminateLater)
        blockers.answerAll()
        XCTAssertEqual(dialogs.titles.count, 2)
        XCTAssertEqual(blockers.identities.count, 2)
        XCTAssertEqual(replies, [false, false])
        XCTAssertEqual(processes.terminated, [])
    }

    /// The plan's mutation target: a system quit skips the alert entirely and
    /// still stops the engine, replying true when it is gone.
    func testASystemQuitSkipsTheDialogAndStopsTheEngine() throws {
        let supervisor = makeSupervisor()
        let pid = try bringUp(supervisor)
        let reason = quitEvent(reason: kAELogOut)
        let delegate = makeDelegate(mode: .local, supervisor: supervisor, launchEvent: { reason }, launched: true)

        XCTAssertEqual(shouldTerminate(delegate), .terminateLater)
        XCTAssertEqual(dialogs.titles, [], "logout, restart and shutdown never ask")
        XCTAssertEqual(blockers.identities, [])
        XCTAssertEqual(processes.terminated, [pid])
        XCTAssertEqual(menuBar.quittingCount, 1)
        XCTAssertEqual(replies, [])
        processes.onExit?(pid, 0)
        XCTAssertEqual(replies, [true])
    }

    /// A quit while an earlier stop (a mode switch, or a previous confirmed
    /// quit) is still draining joins it: the app leaves when the drain
    /// finishes, never before, and asks nothing.
    func testAQuitDuringAStopInFlightJoinsIt() throws {
        let supervisor = makeSupervisor()
        let pid = try bringUp(supervisor)
        supervisor.stop(grace: 35) {}
        guard case .stopping = supervisor.state else {
            return XCTFail("expected stopping")
        }
        let delegate = makeDelegate(mode: .local, supervisor: supervisor, launched: true)
        XCTAssertEqual(shouldTerminate(delegate), .terminateLater)
        XCTAssertEqual(dialogs.titles, [], "there is nothing left to ask about")
        XCTAssertEqual(blockers.identities, [])
        XCTAssertEqual(processes.terminated, [pid], "a joined stop sends no second SIGTERM")
        XCTAssertEqual(menuBar.quittingCount, 1)
        processes.onExit?(pid, 0)
        XCTAssertEqual(replies, [true])
    }

    /// A confirmed quit of an engine that refuses to drain: SIGTERM first, the
    /// SIGKILL only after the 35 s grace, then the reply.
    func testAResistingEngineIsKilledOnlyAfterTheGrace() throws {
        let supervisor = makeSupervisor()
        let pid = try bringUp(supervisor)
        dialogs.result = true
        blockers.answer = nil
        let delegate = makeDelegate(mode: .local, supervisor: supervisor)

        XCTAssertEqual(shouldTerminate(delegate), .terminateLater)
        blockers.answerAll()
        XCTAssertEqual(dialogs.titles.count, 1, "a failed count still asks")
        XCTAssertEqual(processes.terminated, [pid])
        time.advance(20)
        XCTAssertEqual(processes.killed, [], "SIGTERM drains first: nothing is killed at 20 s")
        time.advance(15)
        XCTAssertEqual(processes.killed, [pid], "the grace ends with SIGKILL")
        XCTAssertEqual(replies, [])
        time.advance(5)
        XCTAssertEqual(replies, [true], "the stop always ends, so the app leaves")
    }

    /// A quit of an engine that is not running needs no ask and no stop.
    func testAQuitOfAStoppedEngineLeavesAtOnce() {
        let delegate = makeDelegate(mode: .local, supervisor: makeSupervisor())
        XCTAssertEqual(shouldTerminate(delegate), .terminateNow)
        XCTAssertEqual(dialogs.titles, [])
        XCTAssertEqual(blockers.identities, [])
        XCTAssertEqual(replies, [])
    }

    /// `portInUse` is the same: the engine this app owns is gone, and the
    /// process holding the port is not ours to stop.
    func testAQuitOfAPortInUseEngineLeavesAtOnce() {
        let supervisor = makeSupervisor()
        _ = collidePort(supervisor)
        guard case .portInUse = supervisor.state else {
            return XCTFail("expected portInUse")
        }
        dialogs.result = true
        let delegate = makeDelegate(mode: .local, supervisor: supervisor)

        XCTAssertEqual(shouldTerminate(delegate), .terminateNow)
        XCTAssertEqual(dialogs.titles, [])
        XCTAssertEqual(processes.terminated, [])
    }

    /// A second terminate request while the first one is deferred waits: no
    /// second fetch, and the single dialog decides both.
    func testASecondQuitWhileDeferredMakesNoSecondDialog() throws {
        let supervisor = makeSupervisor()
        let pid = try bringUp(supervisor)
        dialogs.result = true
        blockers.answer = 1
        let delegate = makeDelegate(mode: .local, supervisor: supervisor)

        XCTAssertEqual(shouldTerminate(delegate), .terminateLater)
        XCTAssertEqual(shouldTerminate(delegate), .terminateLater)
        XCTAssertEqual(blockers.identities.count, 1, "one fetch at a time")
        blockers.answerAll()
        XCTAssertEqual(dialogs.titles.count, 1)
        XCTAssertEqual(processes.terminated, [pid])
        processes.onExit?(pid, 0)
        XCTAssertEqual(replies, [true])
    }

    // MARK: Login launch

    /// A login launch closes the main window once SwiftUI has created it; an
    /// ordinary launch leaves it alone.
    func testALoginLaunchClosesTheMainWindowAndAnOrdinaryLaunchDoesNot() {
        let window = makeSpyWindow()
        let login = launchEvent(propDataKeyword: keyAELaunchedAsLogInItem)
        let delegate = makeDelegate(mode: .external,
                                    launchEvent: { login },
                                    mainWindow: { [weak window] in window })

        delegate.applicationWillFinishLaunching(Notification(name: NSApplication.willFinishLaunchingNotification))
        delegate.applicationDidFinishLaunching(Notification(name: NSApplication.didFinishLaunchingNotification))
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        XCTAssertEqual(window.closeCount, 1, "a login launch opens no main window")

        let ordinary = makeDelegate(mode: .external,
                                    launchEvent: { nil },
                                    mainWindow: { [weak window] in window })
        ordinary.applicationWillFinishLaunching(Notification(name: NSApplication.willFinishLaunchingNotification))
        ordinary.applicationDidFinishLaunching(Notification(name: NSApplication.didFinishLaunchingNotification))
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        XCTAssertEqual(window.closeCount, 1, "an ordinary launch leaves the window alone")
    }

    /// The fact is read in `applicationWillFinishLaunching`, where the launch
    /// Apple event is still current: a delegate that skipped that callback must
    /// not close anything.
    func testTheLoginLaunchFactIsReadAtWillFinishLaunching() {
        let window = makeSpyWindow()
        let login = launchEvent(propDataKeyword: keyAELaunchedAsLogInItem)
        let delegate = makeDelegate(mode: .external,
                                    launchEvent: { login },
                                    mainWindow: { [weak window] in window })

        delegate.applicationDidFinishLaunching(Notification(name: NSApplication.didFinishLaunchingNotification))
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        XCTAssertEqual(window.closeCount, 0)
    }

    /// The engine starts with no window: a login launch only skips the window,
    /// never the local mode's engine (S5b behaviour kept).
    func testALoginLaunchInLocalModeStillStartsTheEngine() throws {
        let login = launchEvent(propDataKeyword: keyAELaunchedAsLogInItem)
        let window = makeSpyWindow()
        let supervisor = makeSupervisor()
        let delegate = makeDelegate(mode: .local, supervisor: supervisor,
                                    launchEvent: { login }, mainWindow: { [weak window] in window })

        delegate.applicationWillFinishLaunching(Notification(name: NSApplication.willFinishLaunchingNotification))
        delegate.applicationDidFinishLaunching(Notification(name: NSApplication.didFinishLaunchingNotification))
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))

        XCTAssertEqual(processes.spawns.count, 1, "the engine starts regardless")
        XCTAssertEqual(processes.spawns.first?.launch.arguments, ["run", "--app-engine"])
        XCTAssertEqual(window.closeCount, 1)
    }

    private func makeSpyWindow() -> LifecycleSpyWindow {
        let window = LifecycleSpyWindow(
            contentRect: NSRect(x: 0, y: 0, width: 10, height: 10),
            styleMask: .borderless, backing: .buffered, defer: false
        )
        window.identifier = MainWindowPresenter.mainWindowIdentifier
        return window
    }

    // MARK: Mode switch

    private func makeLocalView(
        supervisor: EngineSupervisor,
        modeStore: EngineModeStoring
    ) -> ConnectionView {
        ConnectionView(
            probe: LifecycleProbe(),
            signIn: SessionSignIn(
                registry: SessionStoreRegistry(fileURL: FileManager.default.temporaryDirectory
                    .appendingPathComponent("EngineLifecycle-Registry-\(UUID().uuidString).json")),
                eraser: LifecycleEraser(),
                persistentAvailable: false
            ),
            session: AppSessionStatus(),
            lastServer: lastServer,
            hostStore: hostStore,
            supervisor: supervisor,
            engineMode: .local,
            modeStore: modeStore
        )
    }

    /// Change Server in local mode leaves This Mac without asking: the external
    /// choice is saved, the engine keeps running and This Mac stays enabled.
    func testChangeServerInLocalModeKeepsTheEngineRunningAndAsksNothing() throws {
        let supervisor = makeSupervisor()
        let pid = try bringUp(supervisor)
        let store = TransientEngineModeStore()
        store.mode = .local
        let view = makeLocalView(supervisor: supervisor, modeStore: store)

        view.connectToAnotherServer()
        XCTAssertEqual(store.mode, .external)
        XCTAssertEqual(store.thisMacEnabled, true, "This Mac keeps running in the background")
        XCTAssertEqual(processes.terminated, [], "leaving This Mac never stops the engine")
        XCTAssertEqual(dialogs.titles, [], "and never asks")
        XCTAssertEqual(supervisor.state,
                       EngineState.running(origin: Origin("https://127.0.0.1:8778")!, pid: pid, startupID: "abc123"))
        XCTAssertEqual(view.localConnectionPhase, .idle)
    }

    // MARK: Tray (local engine)

    private func makeController(
        status: AppSessionStatus,
        supervisor: EngineSupervisor? = nil,
        thisMacEnabled: @escaping () -> Bool = { false },
        localEngineMode: Bool = false
    ) -> MenuBarController {
        MenuBarController(
            status: status,
            statusItemFactory: LifecycleStatusItemFactory(),
            openWindow: {},
            quit: {},
            changeHost: {},
            engineSupervisor: supervisor,
            thisMacEnabled: thisMacEnabled,
            localEngineMode: localEngineMode
        )
    }

    /// While the quit path stops the engine, the tray shows the fixed stopping
    /// line — the real entry title AppKit draws — and connection updates
    /// cannot overwrite it mid-drain.
    func testTheQuittingTitleHoldsThroughConnectionUpdates() {
        let status = AppSessionStatus()
        status.reportConnected(Origin("http://127.0.0.1:8777")!)
        let controller = makeController(status: status)
        controller.start()
        XCTAssertEqual(controller.currentTitle, "Connected to http://127.0.0.1:8777")
        XCTAssertEqual(controller.menu?.items.first?.title, "Connected to http://127.0.0.1:8777")

        controller.setQuittingTitle()
        XCTAssertEqual(controller.currentTitle, "Stopping Ciaobot…")
        XCTAssertEqual(controller.menu?.items.first?.title, "Stopping Ciaobot…")

        status.reportDisconnected()
        XCTAssertEqual(controller.menu?.items.first?.title, "Stopping Ciaobot…",
                       "the immediate connection update keeps the line")
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        XCTAssertEqual(controller.currentTitle, "Stopping Ciaobot…", "the drain keeps the stopping line")
        XCTAssertEqual(controller.menu?.items.first?.title, "Stopping Ciaobot…",
                       "the deferred rebuild keeps the line AppKit draws")

        // A stopped and restarted item shows the connection line again.
        controller.stop()
        controller.start()
        XCTAssertEqual(controller.currentTitle, "Not connected")
    }

    /// The restart row exists exactly while the local engine is down, and
    /// clicking it starts the engine again.
    func testTheRestartRowAppearsOnlyWhenTheEngineIsStopped() throws {
        let supervisor = makeSupervisor()
        let controller = makeController(status: AppSessionStatus(), supervisor: supervisor, thisMacEnabled: { true })
        controller.start()

        // Running: no row.
        _ = try bringUp(supervisor)
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        XCTAssertNil(controller.menu?.deepRow(withTitle: MenuBarController.engineStoppedRowTitle))

        // portInUse: the row is there and restarts the engine on click.
        _ = collidePort(supervisor)
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        let row = controller.menu?.deepRow(withTitle: MenuBarController.engineStoppedRowTitle)
        XCTAssertEqual(row?.isEnabled, true)
        let spawnsBefore = processes.spawns.count
        controller.restartEngine(row)
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        XCTAssertEqual(processes.spawns.count, spawnsBefore + 1, "the row starts the engine again")

        // The respawned child becomes ready, so the row goes away again.
        let respawned = processes.nextPID
        try writeReady(pid: respawned)
        identity.answer = EngineIdentity(pid: respawned, startupID: "abc123")
        time.advance(0.6)
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        XCTAssertEqual(supervisor.state,
                       EngineState.running(origin: Origin("https://127.0.0.1:8778")!, pid: respawned, startupID: "abc123"))
        XCTAssertNil(controller.menu?.deepRow(withTitle: MenuBarController.engineStoppedRowTitle),
                     "the row goes when the engine runs again")

        // A copy of the running engine that dies while an unrelated process
        // holds its record cannot be replaced: the supervisor fails, and the
        // row is there too.
        processes.alive[respawned] = EngineProcessInfo(parentPID: 42, path: nil)
        processes.onExit?(respawned, 1)
        time.advance(2)
        guard case .failed = supervisor.state else {
            return XCTFail("expected failed after the unexpected exit")
        }
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        XCTAssertNotNil(controller.menu?.deepRow(withTitle: MenuBarController.engineStoppedRowTitle))
    }

    /// A tray without a supervisor never shows the restart row.
    func testAnExternalTrayHasNoRestartRow() {
        let controller = makeController(status: AppSessionStatus())
        controller.start()
        XCTAssertNil(controller.menu?.deepRow(withTitle: MenuBarController.engineStoppedRowTitle))
    }

    /// In local mode the change-server row works before a connection exists,
    /// because it switches the engine mode itself; external mode keeps its
    /// shipped availability.
    func testTheChangeServerRowIsAvailableBeforeAConnectionOnlyInLocalMode() throws {
        do {
            let controller = makeController(status: AppSessionStatus(), localEngineMode: false)
            controller.start()
            let row = try XCTUnwrap(controller.menu?.deepRow(withTitle: MenuBarController.changeHostTitle))
            XCTAssertFalse(row.isEnabled)
            XCTAssertNil(row.target)
        }
        do {
            let controller = makeController(status: AppSessionStatus(), localEngineMode: true)
            controller.start()
            let row = try XCTUnwrap(controller.menu?.deepRow(withTitle: MenuBarController.changeHostTitle))
            XCTAssertTrue(row.isEnabled)
            XCTAssertTrue(row.target === controller)
            XCTAssertEqual(row.toolTip, "Connect to another server; Ciaobot on this Mac keeps running in the background.")
        }
    }

    // MARK: Reply ordering (AppKit ignores a reply sent before .terminateLater returns)

    /// Spins the main queue so a deferred reply can land.
    private func settle() {
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
    }

    /// A starting engine with **Cancel**: the dialog answers synchronously, so
    /// the reply must still come after `.terminateLater` was returned, and the
    /// flow must be reusable afterwards.
    func testAStartingEngineCancelRepliesOnlyAfterTheReturn() {
        let supervisor = makeSupervisor()
        supervisor.start()
        XCTAssertEqual(supervisor.state, .starting)
        dialogs.result = false
        let delegate = makeDelegate(mode: .local, supervisor: supervisor)

        XCTAssertEqual(shouldTerminate(delegate), .terminateLater)
        XCTAssertEqual(replies, [], "a reply before the return value would be ignored by AppKit")
        settle()
        XCTAssertEqual(replies, [false])

        XCTAssertEqual(shouldTerminate(delegate), .terminateLater, "the cancel reset the flow")
        XCTAssertEqual(dialogs.titles.count, 2)
        XCTAssertEqual(replies, [false], "the second reply has not been sent yet")
        settle()
        XCTAssertEqual(replies, [false, false])
    }

    /// A stop that completes inline (an orphan that is already gone, so there
    /// is no child to wait for) must reply only after the return as well.
    func testAStopThatFinishesInlineRepliesOnlyAfterTheReturn() throws {
        let orphan: Int32 = 7777
        try writeReady(pid: orphan)
        processes.alive[orphan] = EngineProcessInfo(parentPID: 1, path: engineRoot.path + "/bin/python")
        processes.terminateKeepsAlive = true
        let supervisor = makeSupervisor()
        supervisor.start()
        XCTAssertEqual(supervisor.state, .starting, "reaping the orphan")
        processes.alive[orphan] = nil   // gone by the time the quit's stop looks
        let reason = quitEvent(reason: kAELogOut)
        let delegate = makeDelegate(mode: .local, supervisor: supervisor, launchEvent: { reason })

        XCTAssertEqual(shouldTerminate(delegate), .terminateLater)
        XCTAssertEqual(replies, [], "the inline completion must not reply before the return")
        settle()
        XCTAssertEqual(replies, [true])
        XCTAssertEqual(dialogs.titles, [])
    }

    /// With no supervisor there is nothing to stop and nothing to reply to:
    /// the app returns `.terminateNow` directly.
    func testLocalModeWithoutASupervisorTerminatesNowWithoutAReply() {
        let delegate = makeDelegate(mode: .local, supervisor: nil)
        XCTAssertEqual(shouldTerminate(delegate), .terminateNow)
        settle()
        XCTAssertEqual(replies, [])
        XCTAssertEqual(dialogs.titles, [])
    }

    /// A deferred reply that comes later (the drain) is sent at once, not hopped.
    func testAReplyAfterTheDrainIsNotDelayedByAHop() throws {
        let supervisor = makeSupervisor()
        let pid = try bringUp(supervisor)
        let reason = quitEvent(reason: kAELogOut)
        let delegate = makeDelegate(mode: .local, supervisor: supervisor, launchEvent: { reason })
        XCTAssertEqual(shouldTerminate(delegate), .terminateLater)
        processes.onExit?(pid, 0)
        XCTAssertEqual(replies, [true], "outside the delegate call the reply is immediate")
    }

    // MARK: Update-driven quit

    /// Sparkle's immediate install terminates the app: no dialog may stand in
    /// front of it, and the engine still drains before the reply.
    func testAnUpdateInstallTerminateShowsNoDialogAndDrainsTheEngine() throws {
        let supervisor = makeSupervisor()
        let pid = try bringUp(supervisor)
        dialogs.result = false   // would cancel the quit if it were asked
        let updateQuit = UpdateQuitIntent()
        let delegate = makeDelegate(mode: .local, supervisor: supervisor, updateQuit: updateQuit, launched: true)

        updateQuit.beginInstall(drained: true)
        XCTAssertEqual(shouldTerminate(delegate), .terminateLater)
        XCTAssertEqual(dialogs.titles, [], "an update-driven quit never asks")
        XCTAssertEqual(blockers.identities, [])
        XCTAssertEqual(processes.terminated, [pid])
        processes.onExit?(pid, 0)
        XCTAssertEqual(replies, [true])
    }

    /// An update quit gives the engine the full 35 s grace, not the 20 s system
    /// grace: nothing is killed at 25 s, and the SIGKILL comes at 35 s.
    func testAnUpdateInstallQuitGivesTheEngineTheFullGrace() throws {
        let supervisor = makeSupervisor()
        let pid = try bringUp(supervisor)
        let updateQuit = UpdateQuitIntent()
        let delegate = makeDelegate(mode: .local, supervisor: supervisor, updateQuit: updateQuit, launched: true)

        updateQuit.beginInstall(drained: true)
        XCTAssertEqual(shouldTerminate(delegate), .terminateLater)
        time.advance(25)
        XCTAssertEqual(processes.killed, [], "an update quit is not cut short at the 20 s system grace")
        time.advance(10)
        XCTAssertEqual(processes.killed, [pid], "the grace ends at 35 s")
    }

    /// Sparkle's own "Install and Relaunch" raises the update reason with no
    /// drain, so the running engine's chats are not drained and the quit asks.
    func testARelaunchWithoutADrainStillAsksAboutRunningChats() throws {
        let supervisor = makeSupervisor()
        _ = try bringUp(supervisor)
        dialogs.result = false
        let updateQuit = UpdateQuitIntent()
        let delegate = makeDelegate(mode: .local, supervisor: supervisor, updateQuit: updateQuit)

        updateQuit.beginInstall(drained: false)
        XCTAssertEqual(shouldTerminate(delegate), .terminateLater)
        blockers.answerAll()

        XCTAssertEqual(dialogs.titles.count, 1, "no drain held the chats, so the quit asks")
        XCTAssertEqual(replies, [false], "the user cancelled the quit")
    }

    /// A quit cancelled while Sparkle's install is raised abandons that install:
    /// the update flag ends, and the gate's held drain is released through the
    /// updater's hook, so a later quit asks again.
    func testACancelledQuitAbandonsARaisedInstall() throws {
        let supervisor = makeSupervisor()
        _ = try bringUp(supervisor)
        dialogs.result = false
        let updateQuit = UpdateQuitIntent()
        var released = 0
        updateQuit.onAbandon = { released += 1 }
        let delegate = makeDelegate(mode: .local, supervisor: supervisor, updateQuit: updateQuit)

        // A user quit asks first; the gate raises its install while the chat
        // count is read; then the user cancels the dialog.
        XCTAssertEqual(shouldTerminate(delegate), .terminateLater)
        updateQuit.beginInstall(drained: true)
        blockers.answerAll()

        XCTAssertEqual(replies, [false])
        XCTAssertFalse(updateQuit.installing, "the install will not run, so the flag ends")
        XCTAssertEqual(released, 1, "the gate's drain is released once")
    }

    /// The supervisor reads as the update gate expects: only a running engine
    /// has a port, a starting or stopping one is transitioning, and anything
    /// this app does not own is external.
    func testTheUpdateGateReadsTheSupervisorAsExternalRunningOrTransitioning() throws {
        let supervisor = makeSupervisor()
        XCTAssertEqual(supervisor.updateLocalState, .external)

        supervisor.start()
        XCTAssertEqual(supervisor.updateLocalState, .transitioning, "a starting engine is not idle")

        let pid = processes.nextPID
        try writeReady(pid: pid)
        identity.answer = EngineIdentity(pid: pid, startupID: "abc123")
        time.advance(0.5)
        XCTAssertEqual(supervisor.updateLocalState, .running(port: 8777))

        supervisor.stop(grace: 35) {}
        XCTAssertEqual(supervisor.updateLocalState, .transitioning, "a stopping engine is not idle")
    }

    /// Without the update flag the same running engine asks (control for the test above).
    func testWithoutTheUpdateFlagTheSameQuitAsks() throws {
        let supervisor = makeSupervisor()
        _ = try bringUp(supervisor)
        dialogs.result = false
        let delegate = makeDelegate(mode: .local, supervisor: supervisor, updateQuit: UpdateQuitIntent())
        XCTAssertEqual(shouldTerminate(delegate), .terminateLater)
        blockers.answerAll()
        XCTAssertEqual(dialogs.titles.count, 1)
    }

    /// The gate raises the flag before it runs Sparkle's handler, and only on
    /// the deferred turn. With no engine running the install needs no drain.
    func testTheInstallDelegateRaisesTheFlagBeforeSparkleTerminates() {
        let updateQuit = UpdateQuitIntent()
        var deferred: (() -> Void)?
        let delegate = ClientUpdateInstallDelegate(
            makeGate: { owner in
                UpdateInstallGate(
                    localState: { .external },
                    drainer: ScriptedEngineDrainer(),
                    owner: owner,
                    willInstall: { updateQuit.beginInstall(drained: true) },
                    schedule: { _, work in deferred = work }
                )
            },
            updateQuit: updateQuit
        )
        var flagWhenSparkleTerminated: Bool?
        XCTAssertTrue(delegate.takeControl(owner: "sparkle-1.2.3") { flagWhenSparkleTerminated = updateQuit.installing })
        XCTAssertFalse(updateQuit.installing, "nothing is raised before the deferred turn")
        deferred?()
        XCTAssertEqual(flagWhenSparkleTerminated, true)
    }

    // MARK: Stop joins

    /// A second stop joins the first: no second SIGTERM and the SIGKILL
    /// deadline of the first stop is not pushed back.
    func testAJoinedStopKeepsTheFirstStopsKillDeadline() throws {
        let supervisor = makeSupervisor()
        let pid = try bringUp(supervisor)
        var completions = 0
        supervisor.stop(grace: 35) { completions += 1 }
        time.advance(30)
        supervisor.stop(grace: 35) { completions += 1 }
        XCTAssertEqual(processes.terminated, [pid], "no second SIGTERM on join")
        time.advance(5)
        XCTAssertEqual(processes.killed, [pid], "the first deadline still applies")
        time.advance(5)
        XCTAssertEqual(completions, 2, "both callers are released")
    }

    // MARK: Blockers probe state

    // MARK: Login launch window

    private func manualSchedule() -> (LoginLaunchWindowCloser.Schedule, () -> Bool) {
        final class Box { var work: [@MainActor () -> Void] = [] }
        let box = Box()
        let schedule: LoginLaunchWindowCloser.Schedule = { _, work in box.work.append(work) }
        // Runs one pending retry; false when none is pending.
        let step: () -> Bool = {
            guard !box.work.isEmpty else { return false }
            let next = box.work.removeFirst()
            MainActor.assumeIsolated { next() }
            return true
        }
        return (schedule, step)
    }

    /// The scene window appears late: the closer retries until it exists, closes it once and stops.
    func testTheLoginCloserRetriesUntilALateWindowExists() {
        let window = makeSpyWindow()
        var calls = 0
        let (schedule, step) = manualSchedule()
        let closer = LoginLaunchWindowCloser(window: { calls += 1; return calls > 3 ? window : nil }, schedule: schedule)
        closer.start()
        XCTAssertEqual(window.closeCount, 0)
        while step() {}
        XCTAssertEqual(window.closeCount, 1, "closed exactly once")
        XCTAssertEqual(calls, 4, "no polling after the close")
        XCTAssertTrue(closer.closed)
    }

    /// A window that never appears is given up on, bounded.
    func testTheLoginCloserGivesUpAfterTheBound() {
        var calls = 0
        let (schedule, step) = manualSchedule()
        let closer = LoginLaunchWindowCloser(window: { calls += 1; return nil }, schedule: schedule)
        closer.start()
        while step() {}
        XCTAssertEqual(calls, LoginLaunchWindowCloser.maximumAttempts)
        XCTAssertFalse(closer.closed)
    }

    /// Through the delegate: a login launch whose window shows up only after
    /// several turns still gets closed.
    func testALoginLaunchClosesAWindowThatAppearsLate() {
        let window = makeSpyWindow()
        let login = launchEvent(propDataKeyword: keyAELaunchedAsLogInItem)
        var calls = 0
        let (schedule, step) = manualSchedule()
        let delegate = makeDelegate(mode: .external, launchEvent: { login },
                                    mainWindow: { calls += 1; return calls > 2 ? window : nil },
                                    loginCloseSchedule: schedule)
        delegate.applicationWillFinishLaunching(Notification(name: NSApplication.willFinishLaunchingNotification))
        delegate.applicationDidFinishLaunching(Notification(name: NSApplication.didFinishLaunchingNotification))
        while step() {}
        XCTAssertEqual(window.closeCount, 1)
    }

    // MARK: Use Ciaobot on This Mac

    private func makeExternalView(
        supervisor: EngineSupervisor?,
        modeStore: EngineModeStoring,
        hostIsArm64: Bool = true,
        engineMode: EngineMode = .external,
        onModeChange: @escaping @MainActor (EngineMode) -> Void = { _ in }
    ) -> ConnectionView {
        ConnectionView(
            probe: LifecycleProbe(),
            signIn: SessionSignIn(
                registry: SessionStoreRegistry(fileURL: FileManager.default.temporaryDirectory
                    .appendingPathComponent("EngineLifecycle-Registry-\(UUID().uuidString).json")),
                eraser: LifecycleEraser(),
                persistentAvailable: false
            ),
            session: AppSessionStatus(),
            lastServer: lastServer,
            hostStore: hostStore,
            supervisor: supervisor,
            engineMode: engineMode,
            modeStore: modeStore,
            onModeChange: onModeChange,
            hostIsArm64: hostIsArm64
        )
    }

    /// A failed startup probe names the bundled engine as the other way forward
    /// only when the screen actually offers it.
    func testStartupFailureNamesUseThisMacOnlyWhenItIsOffered() {
        let store = TransientEngineModeStore()
        store.mode = .external
        let offered = makeExternalView(supervisor: makeSupervisor(), modeStore: store)
        XCTAssertTrue(offered.offersThisMac)
        XCTAssertTrue(ConnectionView.startupFailureText(offersThisMac: offered.offersThisMac)
            .contains("or use Ciaobot on This Mac"))

        let plain = makeExternalView(supervisor: nil, modeStore: store)
        XCTAssertFalse(plain.offersThisMac)
        XCTAssertEqual(ConnectionView.startupFailureText(offersThisMac: plain.offersThisMac),
                       "Could not verify the server’s startup response. Check the address and try again.")
    }

    func testUseThisMacSwitchesToLocalAndStartsTheEngine() {
        let store = TransientEngineModeStore()
        store.mode = .external
        store.rolledBackTakeovers = 2
        var changes: [EngineMode] = []
        let view = makeExternalView(supervisor: makeSupervisor(), modeStore: store) { changes.append($0) }

        XCTAssertTrue(view.offersThisMac)
        view.useThisMac()
        XCTAssertEqual(store.mode, .local)
        XCTAssertEqual(store.thisMacEnabled, true, "using This Mac enables it")
        XCTAssertEqual(store.rolledBackTakeovers, 0, "a mode pick starts a fresh streak")
        XCTAssertEqual(changes, [.local])
        XCTAssertEqual(processes.spawns.count, 1, "the supervisor starts after the mode is saved")
    }

    func testUseThisMacIsHiddenAndInertOnIntelMissingEngineAndLocalMode() {
        let store = TransientEngineModeStore()
        store.mode = .external
        let intel = makeExternalView(supervisor: makeSupervisor(), modeStore: store, hostIsArm64: false)
        XCTAssertFalse(intel.offersThisMac)
        intel.useThisMac()

        let noEngine = EngineSupervisor(engine: nil, home: home, processes: processes, identity: identity)
        let missing = makeExternalView(supervisor: noEngine, modeStore: store)
        XCTAssertFalse(missing.offersThisMac)
        missing.useThisMac()

        let local = makeExternalView(supervisor: makeSupervisor(), modeStore: store, engineMode: .local)
        XCTAssertFalse(local.offersThisMac, "already local")

        let none = makeExternalView(supervisor: nil, modeStore: store)
        XCTAssertFalse(none.offersThisMac)

        XCTAssertEqual(store.mode, .external)
        XCTAssertEqual(processes.spawns.count, 0)
    }

    /// The tray's This Mac row runs the screen's own start: the mode is saved,
    /// then the supervisor starts, exactly as the button does.
    func testTheTrayThisMacRowRunsTheSameStartAsTheButton() {
        let store = TransientEngineModeStore()
        store.mode = .external
        var changes: [EngineMode] = []
        let view = makeExternalView(supervisor: makeSupervisor(), modeStore: store) { changes.append($0) }

        view.switchServer(to: .thisMac)

        XCTAssertEqual(store.mode, .local)
        XCTAssertEqual(changes, [.local])
        XCTAssertEqual(processes.spawns.count, 1)
    }

    /// An in-session switch reaches the delegate and the tray, and the engine
    /// it left behind still drains on quit.
    func testAnInSessionModeSwitchUpdatesTheDelegateAndTheTray() throws {
        let supervisor = makeSupervisor()
        _ = try bringUp(supervisor)
        let store = TransientEngineModeStore()
        store.mode = .local
        let delegate = makeDelegate(mode: .local, supervisor: supervisor, modeStore: store, launched: true)
        let view = makeExternalView(supervisor: supervisor, modeStore: store, engineMode: .local) {
            delegate.modeDidChange($0)
        }

        view.connectToAnotherServer()
        XCTAssertEqual(delegate.mode, .external)
        XCTAssertEqual(menuBar.localModes, [false])
        XCTAssertEqual(processes.terminated, [], "the engine keeps running")
        XCTAssertTrue(delegate.thisMacEnabled)
        // The engine still runs in the background, so the quit asks.
        XCTAssertEqual(shouldTerminate(delegate), .terminateLater)
        blockers.answerAll()
        XCTAssertEqual(dialogs.titles, ["Quit Ciaobot?"])
    }

    /// The restart row follows the engine, not the window's server: an enabled
    /// engine that lost its port shows it while the window shows another
    /// server; a stopped (disabled) This Mac does not.
    func testTheTrayRestartRowFollowsTheEngineNotTheWindow() {
        let supervisor = makeSupervisor()
        _ = collidePort(supervisor)
        var enabled = true
        let controller = makeController(status: AppSessionStatus(), supervisor: supervisor,
                                        thisMacEnabled: { enabled }, localEngineMode: false)
        controller.start()
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        let row = controller.menu?.deepRow(withTitle: MenuBarController.engineStoppedRowTitle)
        XCTAssertNotNil(row, "an external window still shows the engine's restart row")

        enabled = false
        controller.setLocalEngineMode(true)
        XCTAssertNil(controller.menu?.deepRow(withTitle: MenuBarController.engineStoppedRowTitle),
                     "a disabled This Mac has no restart row, even in local mode")
        let spawns = processes.spawns.count
        controller.restartEngine(row)
        XCTAssertEqual(processes.spawns.count, spawns, "a stale row cannot start a disabled engine")
    }

    /// Back to This Mac while its engine runs in the background: the window
    /// connects to the running engine at once; nothing is started again.
    func testUseThisMacReconnectsToTheRunningEngine() throws {
        let supervisor = makeSupervisor()
        _ = try bringUp(supervisor)
        let store = TransientEngineModeStore()
        store.mode = .external
        store.thisMacEnabled = true
        let session = AppSessionStatus()
        let hooks = ConnectionViewTestHooks()
        let view = ConnectionView(
            probe: LifecycleProbe(),
            signIn: SessionSignIn(
                registry: SessionStoreRegistry(fileURL: FileManager.default.temporaryDirectory
                    .appendingPathComponent("EngineLifecycle-Registry-\(UUID().uuidString).json")),
                eraser: LifecycleEraser(),
                persistentAvailable: false
            ),
            session: session, lastServer: lastServer, hostStore: hostStore,
            supervisor: supervisor, engineMode: .external, modeStore: store, testHooks: hooks, hostIsArm64: true)
        let hostingView = NSHostingView(rootView: view)
        hostingView.frame = NSRect(x: 0, y: 0, width: 800, height: 600)
        let window = NSWindow(contentRect: hostingView.frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = hostingView
        hostingView.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        defer { window.orderOut(nil); window.close() }

        try XCTUnwrap(hooks.useThisMac)()
        XCTAssertEqual(store.mode, .local)
        XCTAssertEqual(processes.spawns.count, 1, "the running engine is reused")
        XCTAssertEqual(try XCTUnwrap(hooks.localConnectionPhase)(), .connected(Origin("https://127.0.0.1:8778")!),
                       "connected straight to the running identity")
        XCTAssertEqual(session.currentOrigin?.canonicalKey, "https://127.0.0.1:8778")
        XCTAssertEqual(processes.terminated, [])
    }
}

private extension NSMenu {
    /// Searches the whole tree, like the helper in `MenuBarTests`.
    func deepRow(withTitle title: String) -> NSMenuItem? {
        if let item = item(withTitle: title) { return item }
        for item in items {
            if let submenu = item.submenu, let found = submenu.deepRow(withTitle: title) {
                return found
            }
        }
        return nil
    }
}
