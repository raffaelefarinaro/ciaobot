import XCTest
import CiaobotWidgetData
import AppKit
import SwiftUI
@testable import CiaobotMac

/// #3129 S5b: local mode is wired into the app. The app delegate starts the
/// engine at launch in local mode and never in external mode, the connection
/// view serves the engine screen without same-Mac discovery or a saved-origin
/// auto connect, and the DEBUG launch overrides stay pure and fail closed.
@MainActor
private final class StubMainWindowPresenter: MainWindowPresenting {
    private(set) var presentCount = 0
    @discardableResult func present() -> Bool { presentCount += 1; return true }
}

@MainActor
private final class StubMenuBarController: MenuBarControlling {
    private(set) var startCount = 0
    private(set) var stopCount = 0
    private(set) var quittingCount = 0
    func start() { startCount += 1 }
    func stop() { stopCount += 1 }
    func setQuittingTitle() { quittingCount += 1 }
    private(set) var localModes: [Bool] = []
    func setLocalEngineMode(_ local: Bool) { localModes.append(local) }
}

/// Records what the supervisor asked instead of running any process.
private final class CountingEngineProcesses: EngineProcessRunning {
    var onExit: ((Int32, Int32) -> Void)?
    private(set) var spawns: [(launch: BundledEngineLaunch, log: URL)] = []
    private(set) var terminated: [Int32] = []
    private(set) var killed: [Int32] = []

    func spawn(_ launch: BundledEngineLaunch, log: URL) throws -> Int32 {
        spawns.append((launch, log))
        return 5100
    }
    func terminate(_ pid: Int32) { terminated.append(pid) }
    func kill(_ pid: Int32) { killed.append(pid) }
    func inspect(_ pid: Int32) -> EngineProcessInfo? { nil }
}

private final class StubIdentity: EngineIdentityChecking {
    func identity(of origin: Origin, completion: @escaping (EngineIdentity?) -> Void) {
        completion(nil)
    }
}

/// The connection probe of `ConnectionRememberingTests`: an answer without
/// contacting anything.
private final class StubProbe: ProbeChecking {
    private let responds: Bool
    private(set) var checked: [Origin] = []

    init(responds: Bool) { self.responds = responds }

    func check(_ origin: Origin, completion: @escaping (Bool) -> Void) {
        checked.append(origin)
        completion(responds)
    }
}

/// A probe whose answers the test releases one at a time, so a probe can be
/// in flight while the engine publishes another origin.
private final class DeferredProbe: ProbeChecking {
    private(set) var checked: [Origin] = []
    private var completions: [(Bool) -> Void] = []

    func check(_ origin: Origin, completion: @escaping (Bool) -> Void) {
        checked.append(origin)
        completions.append(completion)
    }

    func answer(_ index: Int, ok: Bool) { completions[index](ok) }
}

@MainActor
final class LocalEngineWiringTests: XCTestCase {
    private var suiteName = ""
    private var defaults: UserDefaults!
    private var lastServer: UserDefaultsLastServerStore!
    private var hostStore: UserDefaultsHostListStore!
    private var localSessionRegistry: SessionStoreRegistry!

    override func setUp() {
        super.setUp()
        suiteName = IsolatedDefaults.makeName("LocalEngineWiring")
        defaults = UserDefaults(suiteName: suiteName)
        defaults.removePersistentDomain(forName: suiteName)
        lastServer = UserDefaultsLastServerStore(defaults: defaults)
        hostStore = UserDefaultsHostListStore(defaults: defaults, lastServer: lastServer)
    }

    override func tearDown() {
        IsolatedDefaults.remove(suiteName)
        defaults = nil
        lastServer = nil
        hostStore = nil
        super.tearDown()
    }

    private func makeTempDirectory(_ label: String) throws -> URL {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("LocalEngineWiring-\(label)-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: url.resolvingSymlinksInPath(), withIntermediateDirectories: true)
        return url
    }

    private func makeDelegate(
        mode: EngineMode?,
        processes: CountingEngineProcesses,
        home: URL
    ) -> AppDelegate {
        AppDelegate(
            session: AppSessionStatus(),
            presenter: StubMainWindowPresenter(),
            makeMenuBar: { _, _, _, _ in StubMenuBarController() },
            mode: mode,
            supervisor: EngineSupervisor(
                engine: BundledEngine(root: home.appendingPathComponent("engine")),
                home: EngineHome(home: home),
                processes: processes,
                identity: StubIdentity(),
                environment: ["PATH": "/usr/bin"]
            )
        )
    }

    // MARK: Mode resolution

    /// The saved choice wins, an Intel host or a remote last connection is
    /// external, and a fixture launch (`CIAOBOT_MAC_TEST_ORIGIN` or an
    /// auto-connect request) never runs the bundled engine.
    func testLaunchEngineModeTable() {
        let local = Origin("http://127.0.0.1:8443")
        let remote = Origin("https://ciaobot.example.com")
        XCTAssertEqual(AppDelegate.launchEngineMode(saved: nil, lastOrigin: nil, addressedTestLaunch: false), .local)
        XCTAssertEqual(AppDelegate.launchEngineMode(saved: nil, lastOrigin: local, addressedTestLaunch: false), .local)
        XCTAssertEqual(AppDelegate.launchEngineMode(saved: nil, lastOrigin: remote, addressedTestLaunch: false), .external)
        XCTAssertEqual(AppDelegate.launchEngineMode(saved: nil, lastOrigin: local, addressedTestLaunch: true), .external,
                       "a fixture launch never owns the engine")
        XCTAssertEqual(AppDelegate.launchEngineMode(saved: "local", lastOrigin: remote, addressedTestLaunch: false), .local,
                       "a saved choice wins")
        XCTAssertEqual(AppDelegate.launchEngineMode(saved: "external", lastOrigin: local, addressedTestLaunch: false), .external)
        XCTAssertEqual(AppDelegate.launchEngineMode(saved: "local", lastOrigin: nil, addressedTestLaunch: true), .external,
                       "an addressed fixture launch stays external even with a saved local mode")
        XCTAssertEqual(AppDelegate.launchEngineMode(saved: "external", lastOrigin: nil, addressedTestLaunch: true), .external)
    }

    // MARK: The app delegate starts (only) a local engine

    func testLocalModeStartsTheEngineAtLaunch() throws {
        let home = try makeTempDirectory("home-local")
        let processes = CountingEngineProcesses()
        let delegate = makeDelegate(mode: .local, processes: processes, home: home)
        XCTAssertEqual(delegate.mode, .local)

        delegate.applicationDidFinishLaunching(
            Notification(name: NSApplication.didFinishLaunchingNotification)
        )

        XCTAssertEqual(processes.spawns.count, 1, "Local mode starts the app-owned engine at launch, not from a view.")
        XCTAssertEqual(processes.spawns.first?.launch.arguments, ["run", "--app-engine"])
        XCTAssertEqual(processes.spawns.first?.log, EngineHome(home: home).logFile)
    }

    func testExternalModeNeverStartsTheEngineAtLaunch() throws {
        let home = try makeTempDirectory("home-external")
        let processes = CountingEngineProcesses()
        let delegate = makeDelegate(mode: .external, processes: processes, home: home)
        XCTAssertEqual(delegate.mode, .external)

        delegate.applicationDidFinishLaunching(
            Notification(name: NSApplication.didFinishLaunchingNotification)
        )

        XCTAssertTrue(processes.spawns.isEmpty, "External mode must never start the app-owned engine.")
        XCTAssertTrue(processes.terminated.isEmpty)
        XCTAssertTrue(processes.killed.isEmpty)
    }

    /// The initializer without an engine injection resolves to external, so an
    /// ordinary test launch runs nothing regardless of this Mac's facts.
    func testTheTestInitializerDefaultsToExternalMode() {
        let delegate = AppDelegate(
            session: AppSessionStatus(),
            presenter: StubMainWindowPresenter(),
            makeMenuBar: { _, _, _, _ in StubMenuBarController() }
        )
        XCTAssertEqual(delegate.mode, .external)
        XCTAssertNil(delegate.supervisor, "The test initializer runs no engine unless one is injected.")
    }

    // MARK: ConnectionView in local mode

    func testLocalModeHasNoSavedOriginAutoConnect() throws {
        let remote = try XCTUnwrap(Origin("https://remote.example.com"))
        lastServer.remember(remote)

        let local = ConnectionView(lastServer: lastServer, hostStore: hostStore, engineMode: .local)
        XCTAssertNil(local.autoConnectTarget,
                     "The running engine's own origin connects the session; a saved server must not.")
        let external = ConnectionView(lastServer: lastServer, hostStore: hostStore, engineMode: .external)
        XCTAssertEqual(external.autoConnectTarget?.canonicalKey, remote.canonicalKey,
                       "External keeps its saved-origin launch behaviour.")
    }

    // MARK: The running origin connects, and reconnects when it changes

    func testRunningOriginConnectsWithoutBeingSaved() throws {
        let probe = StubProbe(responds: true)
        let session = AppSessionStatus()
        let hooks = ConnectionViewTestHooks()
        let view = try makeLocalView(probe: probe, session: session, testHooks: hooks)
        let (_, window) = mount(view)
        defer { window.orderOut(nil); window.close() }
        XCTAssertTrue(localSessionRegistry.isAvailable, "Registry URL: \(String(describing: localSessionRegistry.fileURL)); reason: \(String(describing: localSessionRegistry.storageUnavailableReason))")

        let origin = Origin("https://127.0.0.1:8778")!
        try XCTUnwrap(hooks.connectRunningEngine)(origin, testTLSIdentity(origin))

        XCTAssertTrue(probe.checked.isEmpty, "The supervisor already verified the candidate with its pipe pin.")
        XCTAssertEqual(session.currentOrigin, origin)
        XCTAssertTrue(view.persistenceAvailableForTesting)
        XCTAssertEqual(session.dataStore?.isPersistent, true)
        XCTAssertNotNil(localSessionRegistry.identifierIfPresent(for: .localEngine),
                        "Local HTTPS persistence follows the verified candidate even though the address field starts as HTTP.")
        XCTAssertNil(lastServer.savedOrigin, "The engine's ephemeral loopback origin is not a saved server.")
        XCTAssertTrue(hostStore.hosts.isEmpty, "...and not a saved host.")
    }

    func testWidgetColdLaunchSurvivesFirstLocalIdentityOnly() throws {
        let session = AppSessionStatus()
        let hooks = ConnectionViewTestHooks()
        let origin = try XCTUnwrap(Origin("https://127.0.0.1:8778"))
        let targets = AppShareTargets(session: session, hosts: hostStore, localAvailable: true, ownPorts: { [8778] })
        let (_, window) = mount(try makeLocalView(probe: StubProbe(responds: true), session: session, testHooks: hooks))
        defer { window.orderOut(nil); window.close() }
        session.openQuickAction(.voice, server: WidgetServerChoice.thisMac.id, targets: targets, deadline: .now + .seconds(15))
        let pending = try XCTUnwrap(session.quickActionID)
        let connect = try XCTUnwrap(hooks.connectRunningEngine)
        connect(origin, testTLSIdentity(origin, startupID: "one"))
        XCTAssertEqual(session.quickActionID, pending)
        connect(origin, testTLSIdentity(origin, startupID: "two"))
        XCTAssertNil(session.quickActionID)
    }

    func testARepeatedRunningOriginKeepsTheSession() throws {
        let probe = StubProbe(responds: true)
        let session = AppSessionStatus()
        let hooks = ConnectionViewTestHooks()
        let (_, window) = mount(try makeLocalView(probe: probe, session: session, testHooks: hooks))
        defer { window.orderOut(nil); window.close() }
        let origin = try XCTUnwrap(Origin("https://127.0.0.1:8778"))

        let connect = try XCTUnwrap(hooks.connectRunningEngine)
        connect(origin, testTLSIdentity(origin, startupID: "one"))
        connect(origin, testTLSIdentity(origin, startupID: "two"))

        XCTAssertTrue(probe.checked.isEmpty)
        XCTAssertEqual(session.currentOrigin, origin, "The session stays.")
    }

    func testAChangedRunningOriginReplacesTheSession() throws {
        let probe = StubProbe(responds: true)
        let session = AppSessionStatus()
        let hooks = ConnectionViewTestHooks()
        let (_, window) = mount(try makeLocalView(probe: probe, session: session, testHooks: hooks))
        defer { window.orderOut(nil); window.close() }
        let first = try XCTUnwrap(Origin("https://127.0.0.1:8778"))
        let second = try XCTUnwrap(Origin("https://127.0.0.1:9002"))

        let connect = try XCTUnwrap(hooks.connectRunningEngine)
        connect(first, testTLSIdentity(first))
        XCTAssertEqual(session.currentOrigin, first)
        let firstStore = localSessionRegistry.identifierIfPresent(for: .localEngine)
        connect(second, testTLSIdentity(second))
        XCTAssertEqual(session.currentOrigin, second)
        XCTAssertEqual(localSessionRegistry.identifierIfPresent(for: .localEngine), firstStore,
                       "Port rotation reuses the app-owned store namespace.")
    }

    /// A probe for the old origin is in flight when the engine publishes a new
    /// one: the stale answer must not win.
    func testAnOriginPublishedDuringAnInFlightProbeIsNotLost() throws {
        let probe = DeferredProbe()
        let session = AppSessionStatus()
        let view = try makeLocalView(probe: probe, session: session)
        let old = try XCTUnwrap(Origin("https://127.0.0.1:8778"))
        let new = try XCTUnwrap(Origin("https://127.0.0.1:9002"))
        let model = LocalConnectionModel()
        XCTAssertEqual(model.engineRunning(old), [.probe(old)])
        XCTAssertEqual(model.engineRunning(new), [])
        XCTAssertEqual(model.probeFinished(old, ok: true), [.probe(new)], "The stale origin never establishes.")
        XCTAssertEqual(model.probeFinished(new, ok: true), [.establish(new)])
    }

    // MARK: Failure is a state, not a retry trigger

    func testAFailedProbeShowsFailureAndDoesNotRetryByItself() throws {
        let probe = StubProbe(responds: false)
        _ = try makeLocalView(probe: probe)
        let origin = try XCTUnwrap(Origin("https://127.0.0.1:8778"))
        let model = LocalConnectionModel()
        _ = model.engineRunning(origin)
        _ = model.probeFinished(origin, ok: false)
        guard case .failed(let failed, let message) = model.phase else { return XCTFail("a failed probe is visible") }
        XCTAssertEqual(failed, origin)
        XCTAssertFalse(message.isEmpty)
        XCTAssertEqual(model.engineRunning(origin), [], "No automatic retry loop.")
    }

    func testManualRetryIsBounded() throws {
        let origin = try XCTUnwrap(Origin("https://127.0.0.1:8778"))
        let model = LocalConnectionModel()
        _ = model.engineRunning(origin)
        _ = model.probeFinished(origin, ok: false)
        for attempt in 1...LocalConnectionModel.maxManualRetries {
            XCTAssertEqual(model.retry(engineOrigin: origin), [.probe(origin)], "retry \(attempt)")
            _ = model.probeFinished(origin, ok: false)
        }
        XCTAssertFalse(model.canRetry)
        XCTAssertEqual(model.retry(engineOrigin: origin), [], "No retry past the bound.")
    }

    func testAWebViewFailureBecomesAFailureStateWithoutReconnecting() throws {
        let origin = try XCTUnwrap(Origin("https://127.0.0.1:8778"))
        let model = LocalConnectionModel()
        _ = model.engineRunning(origin)
        XCTAssertEqual(model.probeFinished(origin, ok: true), [.establish(origin)])
        XCTAssertEqual(model.sessionFailed("load failed"), [.dropSession])
        XCTAssertEqual(model.phase, .failed(origin: origin, message: "load failed"))
        XCTAssertEqual(model.engineRunning(origin), [], "Re-appearing with the same origin does not loop.")
        let moved = try XCTUnwrap(Origin("https://127.0.0.1:9002"))
        XCTAssertEqual(model.engineRunning(moved), [.probe(moved)], "A moved engine is a new attempt.")
    }

    func testModelReplacesAndKeepsSessions() throws {
        let a = try XCTUnwrap(Origin("https://127.0.0.1:8778"))
        let b = try XCTUnwrap(Origin("https://127.0.0.1:9002"))
        let model = LocalConnectionModel()
        XCTAssertEqual(model.engineRunning(a), [.probe(a)])
        _ = model.probeFinished(a, ok: true)
        XCTAssertEqual(model.engineRunning(a), [], "the same origin keeps the session")
        XCTAssertEqual(model.engineRunning(b), [.dropSession, .probe(b)], "a changed origin replaces it")
    }

    // MARK: Status screen mapping

    func testStatusScreenButtonsFollowTheState() throws {
        let origin = try XCTUnwrap(Origin("https://127.0.0.1:8778"))
        let all = LocalEnginePresentation.allActions
        func make(_ engine: EngineState, _ phase: LocalConnectionModel.Phase = .idle, retry: Bool = true) -> LocalEnginePresentation {
            LocalEnginePresentation.make(engine: engine, connection: phase, canRetry: retry)
        }
        XCTAssertEqual(make(.starting).actions, [])
        XCTAssertTrue(make(.starting).showsProgress)
        XCTAssertEqual(make(.stopped).actions, [])
        XCTAssertEqual(make(.stopping).actions, [])
        XCTAssertEqual(make(.failed("boom")).actions, all)
        XCTAssertEqual(make(.failed("boom")).message, "boom")
        XCTAssertEqual(make(.portInUse(8443)).actions, all)
        XCTAssertTrue(make(.portInUse(8443)).message.contains("8443"))
        let running = EngineState.running(origin: origin, pid: 1, startupID: "x")
        XCTAssertEqual(make(running, .probing(origin)).actions, [])
        XCTAssertEqual(make(running, .failed(origin: origin, message: "no answer")).actions, all)
        XCTAssertEqual(make(running, .failed(origin: origin, message: "no answer")).message, "no answer")
        XCTAssertEqual(make(running, .failed(origin: origin, message: "no answer"), retry: false).actions,
                       [.showLog, .connectElsewhere], "Try Again goes away when the bound is used")
        XCTAssertTrue(LocalEnginePresentation.engineIsDown(.failed("x")))
        XCTAssertTrue(LocalEnginePresentation.engineIsDown(.portInUse(1)))
        XCTAssertFalse(LocalEnginePresentation.engineIsDown(running))
        XCTAssertFalse(LocalEnginePresentation.engineIsDown(.starting))
        XCTAssertEqual(LocalEnginePresentation.retry(engine: .failed("x")), .restartEngine)
        XCTAssertEqual(LocalEnginePresentation.retry(engine: .portInUse(1)), .startEngine)
        XCTAssertEqual(LocalEnginePresentation.retry(engine: running), .reconnect(origin))
        XCTAssertEqual(LocalEnginePresentation.retry(engine: .starting), .none)
    }

    // MARK: Connect to Another Server

    func testConnectToAnotherServerStopsTheEngineAndSavesExternal() throws {
        let home = try makeTempDirectory("home-connect-elsewhere")
        let processes = CountingEngineProcesses()
        let supervisor = EngineSupervisor(
            engine: BundledEngine(root: home.appendingPathComponent("engine")),
            home: EngineHome(home: home),
            processes: processes,
            identity: StubIdentity(),
            environment: ["PATH": "/usr/bin"]
        )
        supervisor.start()
        XCTAssertEqual(processes.spawns.count, 1)
        let store = TransientEngineModeStore()
        store.mode = .local
        let session = AppSessionStatus()
        let hooks = ConnectionViewTestHooks()
        let (view, window) = mount(ConnectionView(
            probe: StubProbe(responds: true), session: session,
            lastServer: lastServer, hostStore: hostStore,
            supervisor: supervisor, engineMode: .local, modeStore: store, testHooks: hooks))
        defer { window.orderOut(nil); window.close() }
        let origin = try XCTUnwrap(Origin("https://127.0.0.1:8778"))
        try XCTUnwrap(hooks.connectRunningEngine)(origin, testTLSIdentity(origin))
        XCTAssertNotNil(session.currentOrigin)

        try XCTUnwrap(hooks.connectToAnotherServer)()

        XCTAssertEqual(store.mode, .external, "The choice is saved for the next launch.")
        XCTAssertEqual(store.thisMacEnabled, true, "This Mac stays enabled.")
        XCTAssertEqual(processes.terminated, [], "The engine keeps running in the background.")
        XCTAssertNil(session.currentOrigin, "The local session is dropped.")
        XCTAssertEqual(try XCTUnwrap(hooks.localConnectionPhase)(), .idle)
    }

    // MARK: The 1.x takeover in the connection screen (S7)

    /// Answers the plan with `json` and nothing else; records each command.
    private final class PlanRunner: TakeoverRunning {
        let plan: String
        private(set) var commands: [[String]] = []
        var onPlan: (@Sendable () async -> Void)?

        init(plan: String) { self.plan = plan }

        func run(_ arguments: [String], allowBackup: Bool) async throws -> (status: Int32, json: Data) {
            commands.append(arguments)
            if arguments.first == "plan" {
                if let onPlan { await onPlan() }
                return (0, Data(plan.utf8))
            }
            return (0, Data("{}".utf8))
        }
    }

    private static func planJSON(action: String, reason: String = "", oldRunning: Bool = false) -> String {
        """
        {"action":"\(action)","reason":"\(reason)","label":"com.ciao.server","plist":"/x/com.ciao.server.plist",\
        "plist_sha256":"abc","workspace":"/x/ws","runtime_root":"/x/ws/.runtime","port":8443,\
        "program_kind":"installer_env","old_version":"1.10.0","old_running":\(oldRunning),"active_chats":0,\
        "trash":[],"left_in_place":[],"dropped_env":[],"resume_id":""}
        """
    }

    private func takeoverFixture(
        _ label: String, plan: String,
        windowVisible: @escaping @MainActor () -> Bool = { true },
        confirm: @escaping @MainActor (EngineTakeover.Confirmation) -> Bool = { _ in true }
    ) throws -> (takeover: EngineTakeover, runner: PlanRunner, supervisor: EngineSupervisor, processes: CountingEngineProcesses) {
        let home = try makeTempDirectory(label)
        let processes = CountingEngineProcesses()
        let supervisor = EngineSupervisor(
            engine: BundledEngine(root: home.appendingPathComponent("engine")),
            home: EngineHome(home: home),
            processes: processes,
            identity: StubIdentity(),
            environment: ["PATH": "/usr/bin"]
        )
        let runner = PlanRunner(plan: plan)
        let takeover = EngineTakeover(
            runner: runner, supervisor: supervisor, trash: NoTrashing(), home: EngineHome(home: home),
            labelOverride: nil, confirmMove: confirm, windowVisible: windowVisible,
            readyTimeout: 1, pollInterval: 0.01, probe: { _ in false }
        )
        return (takeover, runner, supervisor, processes)
    }

    private final class NoTrashing: Trashing {
        func trash(_ url: URL) throws -> URL? { XCTFail("nothing should be trashed here"); return nil }
    }

    /// A connection screen in local mode, with the saved choice in `store`.
    private func localView(store: TransientEngineModeStore, takeover: EngineTakeover? = nil) throws -> ConnectionView {
        let home = try makeTempDirectory("takeover-view")
        let supervisor = EngineSupervisor(
            engine: BundledEngine(root: home.appendingPathComponent("engine")),
            home: EngineHome(home: home),
            processes: CountingEngineProcesses(),
            identity: StubIdentity(),
            environment: ["PATH": "/usr/bin"]
        )
        return ConnectionView(
            probe: StubProbe(responds: true), session: AppSessionStatus(),
            lastServer: lastServer, hostStore: hostStore,
            supervisor: supervisor, takeover: takeover, engineMode: .local, modeStore: store)
    }

    private func savedLocal() -> TransientEngineModeStore {
        let store = TransientEngineModeStore()
        store.mode = .local
        return store
    }

    // MARK: Tray switch (probe-first)

    private final class SwitchNoErasing: WebsiteDataStoreErasing {
        func remove(identifier: UUID, completion: @escaping (Error?) -> Void) { completion(nil) }
    }

    /// A probe that records what happened before it answered, so a test can see
    /// whether the engine had already stopped at the moment of the check.
    private final class ObservingProbe: ProbeChecking {
        let answer: Bool
        let onCheck: () -> Void
        init(answer: Bool, onCheck: @escaping () -> Void) {
            self.answer = answer
            self.onCheck = onCheck
        }
        func check(_ origin: Origin, completion: @escaping (Bool) -> Void) {
            onCheck()
            completion(answer)
        }
    }

    private func switchView(
        probe: ProbeChecking,
        session: AppSessionStatus,
        supervisor: EngineSupervisor?,
        store: TransientEngineModeStore,
        takeover: EngineTakeover? = nil,
        engineMode: EngineMode,
        hostIsArm64: Bool = true
    ) throws -> ConnectionView {
        let registry = try makeTempDirectory("switch-registry").appendingPathComponent("registry.json")
        return ConnectionView(
            probe: probe,
            signIn: SessionSignIn(
                registry: SessionStoreRegistry(fileURL: registry),
                eraser: SwitchNoErasing(),
                persistentAvailable: false
            ),
            session: session, lastServer: lastServer, hostStore: hostStore,
            supervisor: supervisor, takeover: takeover, engineMode: engineMode, modeStore: store,
            hostIsArm64: hostIsArm64)
    }

    /// A running local engine (its spawn is counted) and a connected session on
    /// its loopback origin, as the running-origin watcher leaves them.
    private func runningLocal() throws -> (EngineSupervisor, CountingEngineProcesses, AppSessionStatus) {
        let home = try makeTempDirectory("switch-local")
        let processes = CountingEngineProcesses()
        let supervisor = EngineSupervisor(
            engine: BundledEngine(root: home.appendingPathComponent("engine")),
            home: EngineHome(home: home),
            processes: processes,
            identity: StubIdentity(),
            environment: ["PATH": "/usr/bin"]
        )
        supervisor.start()
        let session = AppSessionStatus()
        session.reportConnected(try XCTUnwrap(Origin("http://127.0.0.1:9000")))
        return (supervisor, processes, session)
    }

    /// Leaving local mode for a host that does not answer: the mode, the engine
    /// and the session stay as they were, and the reason is shown on the screen.
    func testAFailedProbeFromLocalChangesNothing() throws {
        let (supervisor, processes, session) = try runningLocal()
        let store = savedLocal()
        let remote = try XCTUnwrap(Origin("https://vps.example:8443"))
        let probe = StubProbe(responds: false)
        let view = try switchView(probe: probe, session: session, supervisor: supervisor, store: store,
                                  engineMode: .local)

        view.switchServer(to: .host(remote))

        XCTAssertEqual(probe.checked, [remote])
        XCTAssertEqual(store.mode, .local, "A host that does not answer keeps local mode")
        XCTAssertEqual(processes.terminated, [], "The engine is not stopped")
        XCTAssertEqual(session.currentOrigin?.canonicalKey, "http://127.0.0.1:9000", "The session is intact")
        XCTAssertNil(lastServer.savedOrigin, "A refused host is never remembered")
    }

    /// An answering host takes the window, and the engine on This Mac keeps
    /// running in the background, before and after the answer.
    func testASuccessfulProbeFromLocalSwitchesTheWindowAndKeepsTheEngineRunning() throws {
        let (supervisor, processes, session) = try runningLocal()
        let store = savedLocal()
        let remote = try XCTUnwrap(Origin("https://vps.example:8443"))
        var terminatedWhenChecked: Int?
        let probe = ObservingProbe(answer: true) {
            terminatedWhenChecked = processes.terminated.count
        }
        let view = try switchView(probe: probe, session: session, supervisor: supervisor, store: store,
                                  engineMode: .local)

        view.switchServer(to: .host(remote))

        XCTAssertEqual(terminatedWhenChecked, 0, "The engine keeps running while the host is probed")
        XCTAssertEqual(processes.terminated, [], "and after it answered")
        XCTAssertEqual(store.mode, .external)
        XCTAssertEqual(store.thisMacEnabled, true)
        XCTAssertEqual(session.currentOrigin?.canonicalKey, remote.canonicalKey)
    }

    /// The This Mac row starts the takeover check exactly once, through the same
    /// path as the button.
    func testTheThisMacRowStartsTheTakeoverOnce() throws {
        let fixture = try takeoverFixture("tray-this-mac", plan: Self.planJSON(action: "notNeeded"))
        let store = TransientEngineModeStore()
        store.mode = .external
        let session = AppSessionStatus()
        let view = try switchView(probe: StubProbe(responds: true), session: session,
                                  supervisor: fixture.supervisor, store: store,
                                  takeover: fixture.takeover, engineMode: .external)

        view.switchServer(to: .thisMac)

        XCTAssertEqual(fixture.takeover.generation, 1, "startLocal ran exactly once")
        XCTAssertEqual(store.mode, .local)
        XCTAssertEqual(store.thisMacEnabled, true)
    }

    /// A host switch from external mode probes and switches.
    func testAnExternalHostSwitchProbesTheHost() throws {
        let store = TransientEngineModeStore()
        store.mode = .external
        let remote = try XCTUnwrap(Origin("https://vps.example:8443"))
        let probe = StubProbe(responds: true)
        let view = try switchView(probe: probe, session: AppSessionStatus(), supervisor: nil,
                                  store: store, engineMode: .external)

        view.switchServer(to: .host(remote))

        XCTAssertEqual(probe.checked, [remote])
    }

    func testLaterKeepsTheSavedLocalChoice() throws {
        let store = savedLocal()
        try localView(store: store).applyTakeover(.deferred(origin: nil))
        XCTAssertEqual(store.mode, .local, "Later asks again on the next launch")
    }

    func testADeliberateRefusalSavesExternal() throws {
        for code in ["custom_data_location", "downgrade", "unknown_program"] {
            let store = savedLocal()
            try localView(store: store).applyTakeover(.refused(code: code, oldOrigin: nil))
            XCTAssertEqual(store.mode, .external, code)
        }
    }

    func testATransientOrUnknownFailureKeepsTheSavedLocalChoice() throws {
        let codes = [
            "plan_failed", "blockers_unavailable", "takeover_failed", "state_unknown", "rollback_failed", "sha_mismatch",
            "foreign_listener", "no_registry", "unknown_version", "moved_not_ready", "already_settled",
        ]
        for code in codes {
            let store = savedLocal()
            try localView(store: store).applyTakeover(.refused(code: code, oldOrigin: nil))
            XCTAssertEqual(store.mode, .local, "\(code) must not persist external")
        }
    }

    /// An install changed while stopped persists external, and the next launch
    /// reads that choice: the takeover is not run again, so the refusal is not repeated.
    func testPlistChangedWhileStoppedPersistsExternalSoTheNextLaunchDoesNotRetry() throws {
        let store = savedLocal()
        let outcome = EngineTakeover.Outcome.refused(code: "plist_changed_stopped", oldOrigin: nil)
        try localView(store: store).applyTakeover(outcome)
        XCTAssertEqual(store.mode, .external)
        XCTAssertEqual(TakeoverCopy.notice(for: outcome), TakeoverCopy.plistChangedWhileStopped)
        XCTAssertEqual(EngineMode.initial(saved: store.mode?.rawValue, lastOrigin: nil, hostIsArm64: true), .external)
    }

    /// The engine-level rollback is retried once: the first launch keeps the local
    /// choice, the second persists external and the next launch does not repeat it.
    func testTwoRolledBackLaunchesInARowPersistExternal() throws {
        let store = savedLocal()
        let rolled = EngineTakeover.Outcome.rolledBack(code: "old_engine_did_not_stop", oldOrigin: nil)
        try localView(store: store).applyTakeover(rolled)
        XCTAssertEqual(store.mode, .local)
        XCTAssertEqual(store.rolledBackTakeovers, 1)

        try localView(store: store).applyTakeover(rolled)
        XCTAssertEqual(store.mode, .external)
        XCTAssertEqual(store.rolledBackTakeovers, 2)
        XCTAssertTrue(TakeoverCopy.rolledBack.contains("Use Ciaobot on This Mac to try again"))
    }

    func testACompletedTakeoverResetsTheRolledBackStreak() throws {
        let store = savedLocal()
        store.rolledBackTakeovers = 1
        try localView(store: store).applyTakeover(.done(left: []))
        XCTAssertEqual(store.rolledBackTakeovers, 0)
        XCTAssertEqual(store.mode, .local)
    }

    func testConnectingToAnotherServerResetsTheRolledBackStreak() throws {
        let store = savedLocal()
        store.rolledBackTakeovers = 1
        try localView(store: store).connectToAnotherServer()
        XCTAssertEqual(store.rolledBackTakeovers, 0)
        XCTAssertEqual(store.mode, .external)
    }

    func testABundledFailureRollbackPersistsExternalSoTheUserRetriesFromThere() throws {
        for code in ["engine_not_ready", "not_healthy"] {
            let store = savedLocal()
            try localView(store: store).applyTakeover(.rolledBack(code: code, oldOrigin: nil))
            XCTAssertEqual(store.mode, .external, code)
        }
    }

    func testARolledBackOutcomeThatIsNotABundledFailureKeepsTheSavedLocalChoice() throws {
        for code in ["cancelled", "takeover_failed", "old_engine_did_not_start"] {
            let store = savedLocal()
            try localView(store: store).applyTakeover(.rolledBack(code: code, oldOrigin: nil))
            XCTAssertEqual(store.mode, .local, code)
        }
    }

    func testAReplayOfAnOlderRunIsIgnoredWhileTheScreenIsLocal() async throws {
        let fixture = try takeoverFixture("settled-replay", plan: Self.planJSON(action: "none"))
        _ = await fixture.takeover.runIfNeeded()
        _ = await fixture.takeover.runIfNeeded()
        XCTAssertEqual(fixture.takeover.generation, 2)
        let store = savedLocal()
        let view = try localView(store: store, takeover: fixture.takeover)

        view.applySettled(EngineTakeover.Settled(
            serial: 1, generation: 1, outcome: .refused(code: "custom_data_location", oldOrigin: nil)))
        XCTAssertEqual(store.mode, .local, "a replay of run 1 must not undo the current run")

        view.applySettled(EngineTakeover.Settled(
            serial: 2, generation: 2, outcome: .refused(code: "custom_data_location", oldOrigin: nil)))
        XCTAssertEqual(store.mode, .external, "the current run's outcome applies")
    }

    /// Moving the window to another server mid-check lets the takeover finish
    /// in the background: the engine it settles on starts behind the other
    /// server.
    func testLeavingLocalModeLetsAnInFlightTakeoverFinish() async throws {
        let fixture = try takeoverFixture("finish-on-switch", plan: Self.planJSON(action: "none"))
        let delegate = AppDelegate(
            session: AppSessionStatus(),
            presenter: StubMainWindowPresenter(),
            makeMenuBar: { _, _, _, _ in StubMenuBarController() },
            mode: .local,
            supervisor: fixture.supervisor,
            takeover: fixture.takeover
        )
        fixture.runner.onPlan = { @MainActor in delegate.modeDidChange(.external) }
        let outcome = await fixture.takeover.runIfNeeded()
        guard case .notNeeded = outcome else { return XCTFail("expected notNeeded, got \(outcome)") }
        XCTAssertEqual(delegate.mode, .external)
        XCTAssertEqual(fixture.processes.spawns.count, 1, "the engine starts in the background")
    }

    /// A takeover that settles after the window moved to another server never
    /// moves the window back or changes the saved choice: its outcome is not
    /// applied outside local mode.
    func testATakeoverOutcomeNeverYanksAnExternalWindow() throws {
        let store = TransientEngineModeStore()
        store.mode = .external
        let session = AppSessionStatus()
        let current = try XCTUnwrap(Origin("https://vps.example:8443"))
        session.reportConnected(current)
        let probe = StubProbe(responds: true)
        let view = try switchView(probe: probe, session: session, supervisor: nil, store: store, engineMode: .external)
        let old = try XCTUnwrap(Origin("http://127.0.0.1:8443"))
        for outcome: EngineTakeover.Outcome in [
            .deferred(origin: old), .refused(code: "custom_data_location", oldOrigin: old),
            .rolledBack(code: "engine_not_ready", oldOrigin: old), .done(left: []),
        ] {
            view.applyTakeover(outcome)
        }
        XCTAssertEqual(store.mode, .external)
        XCTAssertEqual(probe.checked, [], "no old origin is contacted")
        XCTAssertEqual(session.currentOrigin, current, "the window keeps the server the user chose")
    }

    func testTryAgainDoesNotStartTheEngineWhileATakeoverRuns() async throws {
        // A port held by another program makes Try Again start the engine again.
        let fixture = try takeoverFixture("try-again-during-takeover",
                                          plan: Self.planJSON(action: "refuse", reason: "downgrade"))
        fixture.supervisor.start()
        fixture.processes.onExit?(5100, EngineSupervisor.portInUseStatus)
        guard case .portInUse = fixture.supervisor.state else { return XCTFail("the fixture must hold the port") }
        let view = ConnectionView(
            probe: StubProbe(responds: true), session: AppSessionStatus(),
            lastServer: lastServer, hostStore: hostStore,
            supervisor: fixture.supervisor, takeover: fixture.takeover, engineMode: .local, modeStore: savedLocal())
        fixture.runner.onPlan = { try? await Task.sleep(nanoseconds: 300_000_000) }
        let running = Task { await fixture.takeover.runIfNeeded() }
        for _ in 0..<100 where !fixture.takeover.isRunning {
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTAssertTrue(fixture.takeover.isRunning)

        view.tryAgainLocal()

        XCTAssertEqual(fixture.processes.spawns.count, 1, "Try Again must not start a second engine during a takeover")
        _ = await running.value
        XCTAssertEqual(fixture.processes.spawns.count, 1, "a refused takeover starts nothing")
    }

    func testTheTakeoverWindowQuestionReadsTheMainWindowWhenItIsAsked() {
        var reads = 0
        let visible = AppDelegate.takeoverWindowVisible {
            reads += 1
            return nil
        }
        XCTAssertFalse(visible(), "no main window means nobody can be asked")
        XCTAssertEqual(reads, 1, "the window is read at the question, not captured earlier")
        XCTAssertFalse(visible())
        XCTAssertEqual(reads, 2)
    }

    func testLocalConnectionScreenAsksForDeferredLoginUpgradeOnFirstWindowFocus() async throws {
        var visible = false
        var questions: [String] = []
        let token = String(repeating: "d", count: 64)
        let plan = Self.planJSON(action: "takeover")
            .replacingOccurrences(of: "\"resume_id\":\"\"", with: "\"resume_id\":\"\",\"upgrade_token\":\"\(token)\"")
        let fixture = try takeoverFixture("login-upgrade", plan: plan, windowVisible: { visible }) {
            questions.append($0.confirm)
            return false
        }
        _ = await fixture.takeover.runIfNeeded()
        let store = savedLocal()
        let view = try localView(store: store, takeover: fixture.takeover)
        let hosting = NSHostingView(rootView: view)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 800, height: 600),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.contentView = hosting
        defer { window.contentView = nil }
        hosting.layoutSubtreeIfNeeded()
        XCTAssertTrue(questions.isEmpty)
        XCTAssertTrue(fixture.takeover.awaitingUpgradeWindow)
        visible = true
        NotificationCenter.default.post(name: NSWindow.didBecomeKeyNotification, object: window)
        XCTAssertTrue(fixture.takeover.isRunning)
        _ = await fixture.takeover.runIfNeeded()
        XCTAssertEqual(questions, ["Upgrade now"])
        XCTAssertEqual(fixture.runner.commands, [["plan", "--json"], ["plan", "--json"]])
        XCTAssertEqual(store.mode, .local)
    }

    func testAMainWindowThatIsNotOnScreenDoesNotCountAsVisible() {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 200, height: 120),
            styleMask: [.titled], backing: .buffered, defer: true
        )
        XCTAssertFalse(AppDelegate.takeoverWindowVisible { window }())
    }

    // MARK: The DEBUG launch overrides stay fail closed

    func testLaunchOverridesWithoutTheVariablesAreNil() throws {
        XCTAssertNil(TestLaunch.engineHome(environment: [:]))
        XCTAssertNil(TestLaunch.engineResources(environment: [:]))
        XCTAssertNil(TestLaunch.defaultsSuiteName(environment: [:]))
        XCTAssertEqual(TestLaunch.defaultsSuiteName(environment: ["CIAOBOT_MAC_TEST_DEFAULTS_SUITE": "suite"]), "suite")
        XCTAssertTrue(TestLaunch.addressed(environment: ["CIAOBOT_MAC_TEST_AUTOCONNECT": "1"]))
        XCTAssertFalse(TestLaunch.addressed(environment: [:]))
    }

    func testEnginePortOverrideIsStrictAndRangeChecked() {
        XCTAssertNil(TestLaunch.enginePort(environment: [:]))
        XCTAssertEqual(TestLaunch.enginePort(environment: ["CIAOBOT_MAC_TEST_ENGINE_PORT": "9100"]), 9100)
        XCTAssertEqual(TestLaunch.enginePort(environment: ["CIAOBOT_MAC_TEST_ENGINE_PORT": "1024"]), 1024)
        XCTAssertEqual(TestLaunch.enginePort(environment: ["CIAOBOT_MAC_TEST_ENGINE_PORT": "65535"]), 65535)
        for raw in ["", "1023", "65536", "0", "-9100", "+9100", " 9100", "9100 ", "91.0", "9e3", "abc", "٩١٠٠"] {
            XCTAssertNil(TestLaunch.enginePort(environment: ["CIAOBOT_MAC_TEST_ENGINE_PORT": raw]), raw)
        }
    }

    func testEngineHomeOverrideRequiresAnExistingAbsoluteDirectory() throws {
        let directory = try makeTempDirectory("engine-home")
        let environment = ["CIAOBOT_MAC_TEST_HOME": directory.resolvingSymlinksInPath().path]
        XCTAssertEqual(TestLaunch.engineHome(environment: environment)?.path,
                       directory.resolvingSymlinksInPath().path)
        for raw in ["", "relative/home", ".", "/private/tmp/LocalEngineWiring-missing-\(UUID().uuidString)"] {
            XCTAssertNil(TestLaunch.engineHome(environment: ["CIAOBOT_MAC_TEST_HOME": raw]), raw)
        }
    }

    func testEngineResourcesOverrideRequiresAnExistingAbsoluteDirectory() throws {
        let directory = try makeTempDirectory("engine-resources")
        let environment = ["CIAOBOT_MAC_TEST_ENGINE_RESOURCES": directory.resolvingSymlinksInPath().path]
        XCTAssertEqual(TestLaunch.engineResources(environment: environment)?.path,
                       directory.resolvingSymlinksInPath().path)
        // A regular file is not a resource directory.
        let file = directory.appendingPathComponent("provenance.json")
        try Data("{}".utf8).write(to: file)
        XCTAssertNil(TestLaunch.engineResources(
            environment: ["CIAOBOT_MAC_TEST_ENGINE_RESOURCES": file.path]))
    }

    func testStoredDefaultsFollowTheSuiteAndLeaveTheAppDefaultsAlone() throws {
        let name = IsolatedDefaults.makeName("StoredDefaults")
        defer { IsolatedDefaults.remove(name) }
        let suite = TestLaunch.storedDefaults(environment: ["CIAOBOT_MAC_TEST_DEFAULTS_SUITE": name])
        suite.set("v", forKey: "probe-key")
        let direct = try XCTUnwrap(UserDefaults(suiteName: name))
        XCTAssertEqual(direct.string(forKey: "probe-key"), "v", "all three stored decisions share the suite")
        XCTAssertTrue(TestLaunch.storedDefaults(environment: [:]) === UserDefaults.standard,
                      "without the suite the standard domain is unchanged")
    }
}

extension LocalEngineWiringTests {
    /// A local-mode view driving the engine's own origin through the ordinary
    /// connect path, with isolated stores and an isolated sign-in registry.
    private func makeLocalView(probe: ProbeChecking, session: AppSessionStatus? = nil,
                               testHooks: ConnectionViewTestHooks? = nil) throws -> CiaobotMac.ConnectionView {
        let registryDirectory = try makeTempDirectory("registry")
        localSessionRegistry = SessionStoreRegistry(fileURL: registryDirectory.appendingPathComponent("session-stores.json"))
        return ConnectionView(
            probe: probe,
            signIn: SessionSignIn(
                registry: localSessionRegistry,
                eraser: LocalEngineWiringNoopEraser(),
                persistentAvailable: true
            ),
            session: session,
            lastServer: lastServer,
            hostStore: hostStore,
            engineMode: .local,
            testHooks: testHooks
        )
    }

    private func testTLSIdentity(_ origin: Origin, startupID: String = "fixture") -> LocalEngineTLSIdentity {
        LocalEngineTLSIdentity(pid: 502, startupID: startupID, port: origin.portNumber,
                               sha256: String(repeating: "a", count: 64))!
    }

    private func mount(_ view: ConnectionView) -> (ConnectionView, NSWindow) {
        let hostingView = NSHostingView(rootView: view)
        hostingView.frame = NSRect(x: 0, y: 0, width: 800, height: 600)
        let window = NSWindow(contentRect: hostingView.frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = hostingView
        window.makeKeyAndOrderFront(nil)
        hostingView.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        return (hostingView.rootView, window)
    }

}

private final class LocalEngineWiringNoopEraser: WebsiteDataStoreErasing {
    private(set) var removed: [UUID] = []
    func remove(identifier: UUID, completion: @escaping (Error?) -> Void) {
        removed.append(identifier)
        completion(nil)
    }
}
