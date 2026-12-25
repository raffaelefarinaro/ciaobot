import CiaobotWidgetData
import SwiftUI
import AppKit
import Combine
import WebKit

@main
struct CiaobotMacApp: App {
    // AppKit owns the menu-bar item and the reopen path; SwiftUI keeps the
    // single Window scene. The same session object feeds both.
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @ObservedObject private var language = InterfaceLanguage.shared

    var body: some Scene {
        // A single Window (not a WindowGroup) keeps the client to one native
        // main window and removes File > New Window from the menu.
        Window("Ciaobot", id: "main") {
            ConnectionView(
                // One launch defaults domain for the stored mode, last server
                // and saved hosts; a DEBUG test launch keeps all three in its
                // isolated suite.
                session: appDelegate.session,
                lastServer: appDelegate.lastServer,
                hostStore: appDelegate.hostStore,
                overviewFeed: { appDelegate.serverOverviewFeed },
                refreshOverview: { appDelegate.refreshServerOverview() },
                appSettings: appDelegate.appSettings,
                supervisor: appDelegate.supervisor,
                takeover: appDelegate.takeover,
                thisMac: appDelegate.thisMac,
                engineMode: appDelegate.mode,
                modeStore: appDelegate.engineMode,
                onModeChange: { appDelegate.modeDidChange($0) },
                viewTracker: appDelegate.sessionViews
            )
            .onOpenURL { appDelegate.openWidgetURL($0) }
        }
            .defaultSize(width: 1100, height: 760)
            .commands {
                CommandGroup(after: .newItem) {
                    Button(tr("Change Server…")) {
                        NotificationCenter.default.post(name: .ciaobotChangeServer, object: nil)
                    }
                    .keyboardShortcut("l", modifiers: [.command, .shift])
                }
                ForgetSavedSignInCommand()
            }
    }
}

/// The scene's action for Forget Saved Sign-In, published only while a saved
/// local sign-in exists and nothing else is running.
struct ForgetSavedSignInKey: FocusedValueKey {
    typealias Value = () -> Void
}

extension FocusedValues {
    var forgetSavedSignIn: (() -> Void)? {
        get { self[ForgetSavedSignInKey.self] }
        set { self[ForgetSavedSignInKey.self] = newValue }
    }
}

/// Lives in the app menu, not over the web view, so it overlaps nothing.
struct ForgetSavedSignInCommand: Commands {
    @FocusedValue(\.forgetSavedSignIn) private var forget
    @ObservedObject private var language = InterfaceLanguage.shared

    var body: some Commands {
        CommandGroup(after: .appSettings) {
            Button(tr("Forget Saved Sign-In")) { forget?() }
                .disabled(forget == nil)
        }
    }
}

extension Notification.Name {
    static let ciaobotChangeServer = Notification.Name("CiaobotChangeServer")
}

#if DEBUG
/// Test-only launch controls. They are compiled out of release builds and
/// fail closed: an origin is honoured only when it is an explicit loopback
/// origin, and auto-connect never falls back to the proposed live address.
enum TestLaunch {
    /// A launch that addresses an isolated fixture — an explicit origin, or a
    /// request to auto-connect one. The app stays in external engine mode for
    /// it: a fixture launch must never run the bundled engine.
    static func addressed(environment: [String: String] = ProcessInfo.processInfo.environment) -> Bool {
        origin(environment: environment) != nil || autoConnectRequested(environment: environment)
    }

    static func origin(environment: [String: String] = ProcessInfo.processInfo.environment) -> Origin? {
        guard let raw = environment["CIAOBOT_MAC_TEST_ORIGIN"],
              let origin = Origin(raw), origin.isLoopback else { return nil }
        return origin
    }

    static func autoConnectRequested(environment: [String: String] = ProcessInfo.processInfo.environment) -> Bool {
        environment["CIAOBOT_MAC_TEST_AUTOCONNECT"] == "1"
    }

    static func autoConnect(environment: [String: String] = ProcessInfo.processInfo.environment) -> Bool {
        autoConnectRequested(environment: environment) && origin(environment: environment) != nil
    }

    /// The initial field value. A requested test launch with a missing or
    /// non-loopback origin gets an empty field, never the proposed live
    /// address, so a stray Return cannot contact it.
    static func initialAddress(defaultAddress: String, environment: [String: String] = ProcessInfo.processInfo.environment) -> String {
        if let origin = origin(environment: environment) { return origin.url.absoluteString }
        if autoConnectRequested(environment: environment) { return "" }
        return defaultAddress
    }

    /// The home directory of an isolated local-launch checkpoint: every
    /// app-side engine path (`EngineHome`) and the engine child's `HOME`
    /// derive from it. Honoured only as an absolute path to an existing
    /// directory, so a typo cannot point the whole engine at a made-up place.
    static func engineHome(environment: [String: String] = ProcessInfo.processInfo.environment) -> URL? {
        absoluteExistingDirectory(environment["CIAOBOT_MAC_TEST_HOME"])
    }

    /// The resource directory `BundledEngine.locate(resourceDirectory:)`
    /// reads instead of this bundle's own, so a checkpoint can run against the
    /// engine inside a locally built app. Absolute and existing, as above.
    static func engineResources(environment: [String: String] = ProcessInfo.processInfo.environment) -> URL? {
        absoluteExistingDirectory(environment["CIAOBOT_MAC_TEST_ENGINE_RESOURCES"])
    }

    /// The port the bundled engine serves on, passed as `--port`. Digits only
    /// and 1024-65535, as the engine itself requires; anything else is ignored
    /// and the engine keeps its default.
    static func enginePort(environment: [String: String] = ProcessInfo.processInfo.environment) -> Int? {
        guard let raw = environment["CIAOBOT_MAC_TEST_ENGINE_PORT"],
              !raw.isEmpty, raw.utf8.allSatisfy({ $0 >= 48 && $0 <= 57 }),
              let port = Int(raw), (1024...65535).contains(port) else { return nil }
        return port
    }

    /// The `UserDefaults` suite that holds the stored engine mode, last
    /// server, and saved hosts of a test launch. While it is set the app's
    /// own defaults domain is never read or written.
    static func defaultsSuiteName(environment: [String: String] = ProcessInfo.processInfo.environment) -> String? {
        guard let name = environment["CIAOBOT_MAC_TEST_DEFAULTS_SUITE"], !name.isEmpty else { return nil }
        return name
    }

    /// The defaults the launch's stores use: the isolated suite when set, else
    /// the standard domain as before.
    static func storedDefaults(environment: [String: String] = ProcessInfo.processInfo.environment) -> UserDefaults {
        defaultsSuiteName(environment: environment).flatMap { UserDefaults(suiteName: $0) } ?? .standard
    }

    private static func absoluteExistingDirectory(_ raw: String?) -> URL? {
        guard let raw, raw.hasPrefix("/"), !raw.isEmpty else { return nil }
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: raw, isDirectory: &isDirectory), isDirectory.boolValue else { return nil }
        return URL(fileURLWithPath: raw, isDirectory: true)
    }
}

/// What AppKit knows about the main window, as the GUI launch test needs it.
/// WindowServer's on-screen list only holds windows on the active Space, so a
/// window ordered in while another app's full-screen Space is active is
/// absent from it. AppKit's `isOnActiveSpace` is the public way to tell that
/// case apart from a window that never appeared; the test still checks the
/// window's owner, layer, alpha and size in WindowServer itself.
struct TestWindowState: Equatable {
    let number: Int
    let visible: Bool
    let onActiveSpace: Bool
    let width: Int
    let height: Int

    @MainActor
    init(window: NSWindow) {
        self.init(
            number: window.windowNumber,
            visible: window.isVisible,
            onActiveSpace: window.isOnActiveSpace,
            width: Int(window.frame.width.rounded()),
            height: Int(window.frame.height.rounded())
        )
    }

    init(number: Int, visible: Bool, onActiveSpace: Bool, width: Int, height: Int) {
        self.number = number
        self.visible = visible
        self.onActiveSpace = onActiveSpace
        self.width = width
        self.height = height
    }

    static let path = "/test/window-state"
    /// The header that carries the per-launch report secret. The secret is
    /// never put in the URL, so it cannot reach a request log or a report.
    static let secretHeader = "X-Ciaobot-Test-Report-Secret"
    /// The header in which the fixture hands out its current freshness
    /// challenge. The next report echoes it, which proves that report's state
    /// was read after the fixture issued the challenge.
    static let challengeHeader = "X-Ciaobot-Test-Report-Challenge"

    /// A challenge is a 16–64 character hex value; anything else is ignored,
    /// so a fixture answer can never inject other text into a report URL.
    static func validChallenge(_ value: String?) -> String? {
        guard let value, (16...64).contains(value.count),
              value.allSatisfy({ $0.isHexDigit && $0.isASCII }) else { return nil }
        return value
    }

    /// The report request for the loopback test origin: these five values, the
    /// report's sequence number, the last challenge received and the window's
    /// visibility-transition count in the query, the launch secret in a header,
    /// no cookies and no cache.
    func reportRequest(origin: Origin, sequence: Int, transitions: Int, challenge: String?,
                       secret: String) -> URLRequest? {
        guard var components = URLComponents(url: origin.url, resolvingAgainstBaseURL: false) else { return nil }
        components.path = Self.path
        components.queryItems = [
            URLQueryItem(name: "seq", value: String(sequence)),
            URLQueryItem(name: "challenge", value: challenge ?? ""),
            URLQueryItem(name: "transitions", value: String(transitions)),
            URLQueryItem(name: "number", value: String(number)),
            URLQueryItem(name: "visible", value: visible ? "1" : "0"),
            URLQueryItem(name: "activeSpace", value: onActiveSpace ? "1" : "0"),
            URLQueryItem(name: "width", value: String(width)),
            URLQueryItem(name: "height", value: String(height)),
        ]
        guard let url = components.url else { return nil }
        var request = URLRequest(url: url)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.httpShouldHandleCookies = false
        request.setValue(secret, forHTTPHeaderField: Self.secretHeader)
        return request
    }
}

extension TestLaunch {
    /// The per-launch secret the GUI test generates so its fixture can reject
    /// window reports that did not come from the app it launched. Only a
    /// 32–128 character hex value is accepted; anything else disables the
    /// reporter.
    static func reportSecret(environment: [String: String] = ProcessInfo.processInfo.environment) -> String? {
        guard let secret = environment["CIAOBOT_MAC_TEST_REPORT_SECRET"],
              (32...128).contains(secret.count),
              secret.allSatisfy({ $0.isHexDigit && $0.isASCII }) else { return nil }
        return secret
    }
}

enum TestWindowReportOutcome: Equatable, Sendable {
    case accepted(challenge: String?)
    case failed
}

/// Sends one window report. Redirects are refused, so a report never leaves
/// the validated loopback origin, and only server-trust challenges get
/// default handling. A report counts as accepted only on a 2xx answer, which
/// may carry the fixture's next freshness challenge.
final class TestWindowReportTransport: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    static let shared = TestWindowReportTransport()

    private var session: URLSession!

    init(configuration: URLSessionConfiguration = .ephemeral) {
        super.init()
        let configuration = configuration.copy() as! URLSessionConfiguration
        configuration.timeoutIntervalForRequest = 2
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
    }

    func send(_ request: URLRequest, completion: @escaping @Sendable (TestWindowReportOutcome) -> Void) {
        session.dataTask(with: request) { _, response, error in
            let http = response as? HTTPURLResponse
            guard error == nil, let http, (200...299).contains(http.statusCode) else {
                completion(.failed)
                return
            }
            completion(.accepted(challenge: TestWindowState.validChallenge(
                http.value(forHTTPHeaderField: TestWindowState.challengeHeader))))
        }.resume()
    }

    /// Ends the session; the shared transport lives for the app's lifetime.
    func invalidate() {
        session.invalidateAndCancel()
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        if challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust {
            completionHandler(.performDefaultHandling, nil)
        } else {
            completionHandler(.cancelAuthenticationChallenge, nil)
        }
    }
}

/// Counts every event that can change whether the main window is ordered in,
/// as AppKit delivers it, rather than inferring changes from samples. Two
/// readings with the same count prove the window was not ordered out, closed,
/// miniaturized or hidden with the app, nor replaced, at any moment between
/// them, even if it was visible at both.
///
/// AppKit posts key-value observation for `isVisible` synchronously on every
/// order-in and order-out, including `orderOut`, `close` and
/// `makeKeyAndOrderFront`; the window and app notifications cover
/// miniaturizing and hiding the app. Every change counts, in either direction.
@MainActor
final class TestWindowTransitionCounter {
    private(set) var count = 0
    private var window: NSWindow?
    private var visibility: NSKeyValueObservation?
    private var tokens: [NSObjectProtocol] = []

    /// Starts observing `window`. A different window than the one observed so
    /// far counts as a transition, since the earlier window's history no
    /// longer applies.
    func track(_ window: NSWindow) {
        guard window !== self.window else { return }
        if self.window != nil { count += 1 }
        stop()
        self.window = window
        visibility = window.observe(\.isVisible, options: [.old, .new]) { [weak self] _, change in
            guard change.oldValue != change.newValue else { return }
            Self.onMain { self?.count += 1 }
        }
        let center = NotificationCenter.default
        let windowEvents: [Notification.Name] = [
            NSWindow.willCloseNotification, NSWindow.didMiniaturizeNotification, NSWindow.didDeminiaturizeNotification,
        ]
        let appEvents: [Notification.Name] = [NSApplication.didHideNotification, NSApplication.didUnhideNotification]
        for name in windowEvents {
            tokens.append(center.addObserver(forName: name, object: window, queue: nil) { [weak self] _ in
                Self.onMain { self?.count += 1 }
            })
        }
        for name in appEvents {
            tokens.append(center.addObserver(forName: name, object: nil, queue: nil) { [weak self] _ in
                Self.onMain { self?.count += 1 }
            })
        }
    }

    func stop() {
        visibility?.invalidate()
        visibility = nil
        tokens.forEach(NotificationCenter.default.removeObserver)
        tokens = []
    }

    /// AppKit delivers these on the main thread; anything else is counted
    /// there too, after the fact, which only makes a check stricter.
    private nonisolated static func onMain(_ body: @escaping @MainActor @Sendable () -> Void) {
        if Thread.isMainThread {
            MainActor.assumeIsolated { body() }
        } else {
            DispatchQueue.main.async { body() }
        }
    }
}

/// Reports the main window's current state to the loopback test origin on
/// every tick. It runs only in a DEBUG test launch with a loopback origin and
/// a report secret, sends nothing until the main window exists, and stops
/// after a bounded number of reports.
///
/// Nothing is suppressed as "already delivered": a lost response cannot tell
/// the reporter what the fixture recorded, so every tick reports the state as
/// it is now. One report is in flight at a time and each carries a higher
/// sequence number, so the fixture can keep the newest state even if requests
/// arrive out of order. Each report echoes the last challenge the fixture
/// handed out; the GUI test accepts only a report that answers a challenge it
/// issued during the current check, so a stale report never counts. Each
/// report also carries the window's transition count, read in the same main
/// actor turn as its state.
@MainActor
final class TestWindowReporter {
    typealias Send = @MainActor (URLRequest, @escaping @MainActor @Sendable (TestWindowReportOutcome) -> Void) -> Void

    /// About two minutes of 0.1 s ticks, longer than the GUI test runs.
    static let maximumReports = 1200

    private let origin: Origin
    private let secret: String
    private let mainWindow: () -> NSWindow?
    private let send: Send
    private var challenge: String?
    private var inFlight = false
    private var sequence = 0
    private var timer: Timer?
    private let transitions = TestWindowTransitionCounter()

    init(
        origin: Origin,
        secret: String,
        mainWindow: @escaping @MainActor () -> NSWindow? = { MainWindowPresenter.mainWindow(in: NSApp.windows) },
        send: @escaping Send = TestWindowReporter.sendOverSharedTransport
    ) {
        self.origin = origin
        self.secret = secret
        self.mainWindow = mainWindow
        self.send = send
    }

    func start() {
        guard timer == nil else { return }
        let timer = Timer(timeInterval: 0.1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.poll() }
        }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    func stop() {
        timer?.invalidate()
        timer = nil
        transitions.stop()
    }

    /// Sends the state read now, unless a report is still in flight.
    func poll() {
        guard !inFlight else { return }
        guard sequence < Self.maximumReports else {
            stop()
            return
        }
        guard let window = mainWindow() else { return }
        transitions.track(window)
        let state = TestWindowState(window: window)
        sequence += 1
        guard let request = state.reportRequest(origin: origin, sequence: sequence, transitions: transitions.count,
                                                challenge: challenge, secret: secret) else { return }
        inFlight = true
        send(request) { [weak self] outcome in
            guard let self else { return }
            self.inFlight = false
            if case .accepted(let next?) = outcome { self.challenge = next }
        }
    }

    static func sendOverSharedTransport(_ request: URLRequest,
                                        completion: @escaping @MainActor @Sendable (TestWindowReportOutcome) -> Void) {
        TestWindowReportTransport.shared.send(request) { outcome in
            Task { @MainActor in completion(outcome) }
        }
    }
}
#endif

@MainActor
final class ConnectionViewTestHooks {
    var connectRunningEngine: ((Origin, LocalEngineTLSIdentity) -> Void)?
    var connectToAnotherServer: (() -> Void)?
    var useThisMac: (() -> Void)?
    var localConnectionPhase: (() -> LocalConnectionModel.Phase)?
}

@MainActor
struct ConnectionView: View {
    private static let defaultAddress = "http://127.0.0.1:8443"

    @State private var address: String
    @State private var origin: Origin?
    @State private var storage: SessionStorage = .ephemeral
    @State private var dataStore: WKWebsiteDataStore?
    @State private var activeLocalTLSIdentity: LocalEngineTLSIdentity?
    @State private var storageNotice: String?
    @State private var keepSignedInChoice: Bool?
    @State private var tasks = ConnectionTaskGate()
    @State private var error: String?
    @State private var forgetMessage: String?
    @State private var canRetryLocalForget = false
    @State private var didAutoConnect = false
    /// Shared with the app delegate so forget also waits for the New Chat
    /// panel's view on the same store.
    @State private var viewTracker: SessionViewTracker
    /// The server this window shows: This Mac (local) or another (external).
    /// Initialized from the launch's resolved mode; **Connect to Another
    /// Server…** switches it to external mid-session while the engine keeps
    /// running in the background.
    @State private var engineMode: EngineMode
    /// The local-mode connection decisions (probe, replace, failure, bounded
    /// retry). A class so the decisions stay testable without a rendered view.
    @State private var localModel = LocalConnectionModel()
    /// Mirror of `localModel.phase` that drives the status screen.
    @State private var localPhase: LocalConnectionModel.Phase = .idle
    /// The engine itself failed or lost its port while the web view was
    /// connected; the status screen replaces the dead web view.
    @State private var engineDown = false
    @Environment(\.colorScheme) private var colorScheme
    private let probe: ProbeChecking
    private let signIn: SessionSignIn
    private let session: AppSessionStatus?
    private let appSettings: AppSettingsBridge?
    /// The app-owned bundled engine, non-nil in production. Local mode drives
    /// the connection from its published running origin; external mode never
    /// starts or observes it.
    private let supervisor: EngineSupervisor?
    /// The 1.x takeover (#3129 S7) that runs before the local engine starts.
    /// Nil in tests and when the app carries no usable engine.
    private let takeover: EngineTakeover?
    /// The engine on This Mac as a server of its own: the Servers page's Stop
    /// and Start. Nil in tests unless injected.
    private let thisMac: ThisMacEngine?
    /// Settled takeovers. A published value replays to a screen built later.
    private let settledEvents: AnyPublisher<EngineTakeover.Settled, Never>
    private let upgradeEvents: AnyPublisher<String, Never>
    /// The running check or the last takeover result, shown as a card on this
    /// screen until the next check replaces it.
    @State private var connectionResult: ConnectionResult?
    /// The host a tray switch is probing right now, shown as "Checking…" so the
    /// user sees why nothing changed yet. Nil when no tray probe runs.
    @State private var switchingTo: String?
    /// Writes a mid-session engine-mode switch so the next launch starts in it.
    private let modeStore: EngineModeStoring?
    /// Internal so a test can prove local mode has no saved-origin auto
    /// connect without rendering the view.
    let autoConnectTarget: Origin?
    private let lastServer: LastServerStoring
    @ObservedObject private var language = InterfaceLanguage.shared
    @State private var showingOverview = false
    @State private var wideTitleBar = false
    @State private var titleBarHosts: [HostRecord] = []
    private let refreshOverview: () -> Void
    private let overviewFeed: () -> ChatListProviding?
    private let hostStore: HostListStoring
    /// Tells the app delegate (quit path, tray) about an in-session mode switch.
    private let onModeChange: (@MainActor (EngineMode) -> Void)?
    /// Arm64 only: an Intel Mac has no bundled engine to use.
    private let hostIsArm64: Bool
    /// A test launch never reads or writes the saved host list, exactly as it
    /// never reads the saved origin: the operator's real defaults stay out of
    /// the fixture run.
    private let isTestLaunch: Bool
    private let testHooks: ConnectionViewTestHooks?
    private var checking: Bool { tasks.task == .checking }
    private var forgetting: Bool { tasks.task == .forgetting }
    /// Connection controls are disabled while a connection task runs.
    private var busy: Bool { tasks.isBusy }

    /// The value the address field starts with. Exposed so a test can prove a
    /// saved origin is prefilled without rendering the view.
    let launchAddress: String

    init(
        probe: ProbeChecking = Probe(),
        signIn: SessionSignIn? = nil,
        session: AppSessionStatus? = nil,
        lastServer: LastServerStoring = UserDefaultsLastServerStore(),
        hostStore: HostListStoring = UserDefaultsHostListStore(lastServer: UserDefaultsLastServerStore()),
        overviewFeed: @escaping () -> ChatListProviding? = { nil },
        refreshOverview: @escaping () -> Void = {},
        appSettings: AppSettingsBridge? = nil,
        supervisor: EngineSupervisor? = nil,
        takeover: EngineTakeover? = nil,
        thisMac: ThisMacEngine? = nil,
        engineMode: EngineMode = .external,
        modeStore: EngineModeStoring? = nil,
        onModeChange: (@MainActor (EngineMode) -> Void)? = nil,
        testHooks: ConnectionViewTestHooks? = nil,
        hostIsArm64: Bool = EngineSupervisor.hostIsArm64,
        connectionResult: ConnectionResult? = nil,
        viewTracker: SessionViewTracker? = nil
    ) {
        self.onModeChange = onModeChange
        self.hostIsArm64 = hostIsArm64
        self.testHooks = testHooks
        self.probe = probe
        self.signIn = signIn ?? .live
        self.session = session
        self.appSettings = appSettings
        self.lastServer = lastServer
        self.hostStore = hostStore
        self.refreshOverview = refreshOverview
        self.overviewFeed = overviewFeed
        #if DEBUG
        let testOrigin = TestLaunch.origin()
        let testLaunchRequested = TestLaunch.autoConnectRequested()
        // Any test launch — an addressed one, or one that only asked to
        // auto-connect — wins over the saved origin. Nothing in the store may
        // turn a test launch into a connection.
        let isTestLaunch = testOrigin != nil || testLaunchRequested
        // A test launch does not even read the saved value, so it cannot be
        // influenced by (or mutate) the operator's real defaults.
        let savedOrigin = isTestLaunch ? nil : lastServer.savedOrigin
        let initialAddress = isTestLaunch
            ? TestLaunch.initialAddress(defaultAddress: Self.defaultAddress)
            : ConnectionLaunch.initialAddress(saved: savedOrigin, defaultAddress: Self.defaultAddress)
        let autoConnectTarget: Origin?
        if isTestLaunch {
            autoConnectTarget = TestLaunch.autoConnect() ? testOrigin : nil
        } else {
            autoConnectTarget = ConnectionLaunch.autoConnectOrigin(
                saved: savedOrigin,
                isTestLaunch: false,
                isDebugBuild: true
            )
        }
        let testError = testLaunchRequested && testOrigin == nil
            ? "Test mode requires CIAOBOT_MAC_TEST_ORIGIN set to a loopback origin; nothing was contacted."
            : nil
        self.isTestLaunch = isTestLaunch
        #else
        let savedOrigin = lastServer.savedOrigin
        let initialAddress = ConnectionLaunch.initialAddress(saved: savedOrigin, defaultAddress: Self.defaultAddress)
        let autoConnectTarget = ConnectionLaunch.autoConnectOrigin(
            saved: savedOrigin,
            isTestLaunch: false,
            isDebugBuild: false
        )
        let testError: String? = nil
        self.isTestLaunch = false
        #endif
        self.autoConnectTarget = engineMode == .local ? nil : autoConnectTarget
        self.supervisor = supervisor
        self.takeover = takeover
        self.thisMac = thisMac
        self.settledEvents = takeover?.$settled.compactMap { $0 }.eraseToAnyPublisher()
            ?? Empty<EngineTakeover.Settled, Never>(completeImmediately: false).eraseToAnyPublisher()
        self.upgradeEvents = takeover?.$checkStatus.compactMap { $0 }.eraseToAnyPublisher()
            ?? Empty<String, Never>(completeImmediately: false).eraseToAnyPublisher()
        self.modeStore = modeStore
        self.launchAddress = initialAddress
        _engineMode = State(initialValue: engineMode)
        _address = State(initialValue: initialAddress)
        _error = State(initialValue: testError)
        _connectionResult = State(initialValue: connectionResult)
        _viewTracker = State(initialValue: viewTracker ?? SessionViewTracker())
    }

    var body: some View {
        let expectedEngineMode = engineMode
        let expectedLocalTLSIdentity = activeLocalTLSIdentity
        Group {
            if localEngineScreen != nil, let connectionResult, connectionResult.kind == .checking {
                // During a backup the supervisor is deliberately stopped. Its
                // ordinary stopped status and Try Again action would mislead.
                ConnectionResultCard(result: connectionResult)
                    .frame(maxWidth: 440)
                    .padding(20)
            } else if let local = localEngineScreen {
                VStack(alignment: .leading, spacing: 0) {
                    if let connectionResult {
                        ResultBanner(result: connectionResult, current: $connectionResult)
                            .padding(.horizontal, 32)
                            .padding(.top, 16)
                    }
                    switchStatus
                        .padding(.horizontal, 32)
                        .padding(.top, 16)
                    LocalEngineView(
                        supervisor: local,
                        connection: localPhase,
                        canRetry: localModel.canRetry,
                        onTryAgain: { self.tryAgainLocal() },
                        onConnectExternal: { self.connectToAnotherServer() },
                        onForgetSavedSignIn: canRetryLocalForget ? { self.forgetLocalSavedSignIn() } : nil,
                        forgetMessage: forgetMessage
                    )
                }
            } else if let origin {
                // A fallback is reported where the session actually lives: the
                // connection screen is already gone once the probe succeeds.
                VStack(spacing: 0) {
                    if let connectionResult {
                        ResultBanner(result: connectionResult, current: $connectionResult)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                    }
                    switchStatus
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                    if let storageNotice {
                        Text(storageNotice)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                    }
                    if let forgetMessage {
                        Text(forgetMessage)
                            .font(.caption).foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 12).padding(.vertical, 6)
                    }
                    ServerPageView(
                        origin: origin,
                        label: serverLabel(for: origin),
                        tlsIdentity: engineMode == .local ? activeLocalTLSIdentity : nil,
                        storage: storage,
                        websiteDataStore: dataStore,
                        viewTracker: viewTracker,
                        onFailure: { message in
                            guard LocalEngineTLSIdentity.acceptsConnectionCallback(
                                expectedMode: expectedEngineMode,
                                currentMode: self.engineMode,
                                expectedOrigin: origin,
                                currentOrigin: self.origin,
                                expectedIdentity: expectedLocalTLSIdentity,
                                currentIdentity: self.activeLocalTLSIdentity
                            ) else { return }
                            if self.engineMode == .local {
                                // A failed load is shown on the status screen
                                // with its own actions; it never reconnects
                                // by itself.
                                self.apply(self.localModel.sessionFailed(message))
                                return
                            }
                            self.origin = nil
                            self.storage = .ephemeral
                            self.dataStore = nil
                            self.storageNotice = nil
                            self.error = message
                            self.session?.reportDisconnected()
                        },
                        onWebViewReady: { view in
                            guard LocalEngineTLSIdentity.acceptsConnectionCallback(
                                expectedMode: expectedEngineMode,
                                currentMode: self.engineMode,
                                expectedOrigin: origin,
                                currentOrigin: self.origin,
                                expectedIdentity: expectedLocalTLSIdentity,
                                currentIdentity: self.activeLocalTLSIdentity
                            ) else { return }
                            self.session?.attachWebView(view, for: origin)
                        },
                        appSettings: appSettings,
                        // Only the app's own engine reads grants written on
                        // this Mac; an external host gets "Attach a copy" only.
                        nativeDrop: engineMode == .local && activeLocalTLSIdentity != nil
                            ? supervisor.map { NativeDropBridge(writer: NativeDropGrantWriter(pointer: $0.home.pointer)) }
                            : nil
                    )
                    .id(engineMode == .local
                        ? activeLocalTLSIdentity.map { "local-\($0.pid)-\($0.startupID)-\($0.sha256)" } ?? "local-unpinned"
                        : origin.canonicalKey)
                }
            } else {
                connectionScreen
            }
        }
        // The running-origin watcher stays mounted for the whole local-mode
        // session (it observes the engine even while the web view is
        // connected, when the status screen is not); external mode mounts
        // nothing.
        .background(alignment: .center) { engineRunningWatcher }
        .frame(minWidth: 480, minHeight: 320)
        .onGeometryChange(for: Bool.self) { $0.size.width > 800 } action: { wideTitleBar = $0 }
        .onReceive(NotificationCenter.default.publisher(for: UserDefaultsHostListStore.changed)) { _ in
            titleBarHosts = savedHosts
        }
        .toolbar {
            // On macOS .automatic places the controls at the trailing edge.
            ServerSwitcher(rows: serverRows(titleBarHosts), wide: wideTitleBar, busy: busy,
                           offersThisMac: offersThisMac, select: switchServer, manage: { showingOverview = true })
        }
        .sheet(isPresented: $showingOverview) {
            ServerOverview(loadRows: { serverRows(savedHosts) }, connected: origin?.canonicalKey,
                           offersThisMac: offersThisMac, feed: overviewFeed(), refresh: refreshOverview, select: switchServer,
                           rename: { target, name in
                               hostStore.rename(target, label: name)
                           }, forget: forgetOverviewHost,
                           thisMacEngine: thisMac.map { engine in
                               ServerOverview.ThisMacEngineControls(
                                   state: engine.supervisor.state,
                                   states: engine.supervisor.$state.eraseToAnyPublisher(),
                                   start: { engine.start() },
                                   stop: { engine.requestStop() }
                               )
                           })
        }
        .onAppear {
            titleBarHosts = savedHosts
            testHooks?.connectRunningEngine = { self.connectRunningEngine($0, tlsIdentity: $1) }
            testHooks?.connectToAnotherServer = { self.connectToAnotherServer() }
            testHooks?.useThisMac = { self.useThisMac() }
            testHooks?.localConnectionPhase = { self.localConnectionPhase }
            launchOnAppear()
            // A tray request posted while this window had no view waits in the
            // queue; the view takes it when it appears.
            takeQueuedServerSwitch()
        }
        .onReceive(NotificationCenter.default.publisher(for: .ciaobotChangeServer)) { _ in
            if engineMode == .local {
                // The app-menu command and the tray row land here too: the
                // window leaves This Mac, and the engine keeps running.
                DispatchQueue.main.async { self.connectToAnotherServer() }
                return
            }
            guard origin != nil else { return }
            address = origin?.url.absoluteString ?? address
            origin = nil
            storage = .ephemeral
            dataStore = nil
            storageNotice = nil
            // Consent belongs to one connection. A different server must be
            // opted in again (or use the default) rather than inheriting the
            // previous choice.
            keepSignedInChoice = nil
            error = nil
            forgetMessage = nil
            session?.reportDisconnected()
        }
        .onReceive(NotificationCenter.default.publisher(for: .ciaobotSwitchServer)) { note in
            // A Servers row in the tray. The request runs outside this view
            // update, as Change Server's does.
            DispatchQueue.main.async { self.takeQueuedServerSwitch() }
        }
        // Editing the address to another server is a different connection
        // too. Clear the click so the new address starts from the default
        // instead of inheriting consent given for an earlier host.
        .onChange(of: addressOrigin?.canonicalKey) { _ in
            keepSignedInChoice = nil
        }
        .onReceive(settledEvents) { applySettled($0) }
        .onReceive(NotificationCenter.default.publisher(for: NSWindow.didBecomeKeyNotification)) { _ in
            if engineMode == .local { takeover?.checkPendingUpgrade() }
        }
        .onReceive(upgradeEvents) { status in
            if engineMode == .local { connectionResult = .checking(title: status) }
        }
        .focusedSceneValue(\.forgetSavedSignIn, canForgetFromMenu ? { self.forgetLocalSavedSignIn() } : nil)
    }

    /// The disconnected screen: one centered column that scrolls when the window
    /// is too small for it. The bundled engine, when offered, is the one primary
    /// choice; another server's address comes second.
    private var connectionScreen: some View {
        GeometryReader { proxy in
            ScrollView {
                VStack(spacing: 24) {
                    wordmarkView
                    if let connectionResult {
                        ResultBanner(
                            result: connectionResult,
                            current: $connectionResult,
                            onTryAgain: offersThisMac ? { useThisMac() } : nil,
                            tryAgainDisabled: busy
                        )
                        .transition(.opacity)
                    }
                    if offersThisMac {
                        Button { useThisMac() } label: {
                            Text(Self.useThisMacTitle).frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.large)
                        .disabled(busy)
                        .accessibilityHint(tr("Runs the Ciaobot engine bundled with this app on this Mac."))
                        HStack(spacing: 12) {
                            Rectangle().fill(.separator).frame(height: 1)
                            Text(tr("or connect to another server")).foregroundStyle(.secondary).fixedSize()
                            Rectangle().fill(.separator).frame(height: 1)
                        }
                        .accessibilityHidden(true)
                    } else {
                        Text(tr("Enter your server’s address.")).foregroundStyle(.secondary)
                    }
                    serverForm
                }
                .frame(maxWidth: 440)
                .padding(24)
                .frame(maxWidth: .infinity, minHeight: proxy.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .animation(.easeOut(duration: 0.2), value: connectionResult?.id)
    }

    /// The supplied full wordmark, not the mark beside typed text. Its two ink
    /// variants follow the window appearance.
    @ViewBuilder
    private var wordmarkView: some View {
        if let wordmark = colorScheme == .dark
            ? AppAssets.wordmarkLightImage
            : AppAssets.wordmarkImage {
            Image(nsImage: wordmark)
                .resizable()
                .interpolation(.high)
                .scaledToFit()
                .frame(height: 28)
                .accessibilityLabel("Ciaobot")
                .accessibilityAddTraits(.isHeader)
        } else {
            // A missing asset drops only the image; the heading stays, and the
            // screen keeps working.
            Text("Ciaobot").font(.title.bold())
        }
    }

    private var serverForm: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                TextField(tr("Server address"), text: $address)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit(connect).disabled(busy)
                Button(checking ? tr("Checking…") : tr("Connect"), action: connect)
                    .keyboardShortcut(.defaultAction)
                    .disabled(busy || address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                if checking { ProgressView().controlSize(.small) }
            }
            if let error {
                Label(error, systemImage: "exclamationmark.triangle.fill")
                    .foregroundStyle(.red)
                    .fixedSize(horizontal: false, vertical: true)
            }
            signInPersistenceControl
            if let candidate = addressOrigin, signIn.hasSavedSignIn(for: candidate, registryKey: sessionRegistryKey) {
                Button(forgetting ? tr("Forgetting…") : tr("Forget saved sign-in")) { forget() }
                    .disabled(busy)
            }
            if let forgetMessage {
                Text(forgetMessage).font(.caption).foregroundStyle(.secondary)
            }
            Text(tr("The check confirms the server’s response format, not its identity. Sign in only if you trust the address."))
                .font(.caption).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    /// The toggle appears only where persistence can apply; otherwise one line
    /// says why, so there is no disabled checkbox.
    @ViewBuilder
    private var signInPersistenceControl: some View {
        switch SignInPersistenceHint.make(
            origin: addressOrigin,
            canPersist: persistentOptionAvailable,
            explanation: persistenceExplanation
        ) {
        case .hidden:
            EmptyView()
        case .toggle(let help):
            Toggle(tr("Keep me signed in on this Mac"), isOn: Binding(
                get: { keepSignedIn },
                set: { keepSignedInChoice = $0 }
            ))
            .disabled(busy)
            .help(help)
            .accessibilityHint(help)
        case .line(let text):
            Text(text).font(.caption).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    /// What the connection view does when it appears.
    func launchOnAppear() {
        // A fresh connection screen is disconnected. Do not clear a live
        // connection when SwiftUI merely re-shows the existing window.
        if origin == nil, engineMode != .local || session?.isConnected == true { session?.reportDisconnected() }
        // Local mode connects from the supervisor's running origin, never from
        // the saved server: `autoConnectTarget` is nil there by construction.
        guard let target = autoConnectTarget, !didAutoConnect else { return }
        didAutoConnect = true
        address = target.url.absoluteString
        connect(to: target)
    }

    /// The supervisor to show the engine status screen for: local mode with
    /// the engine not yet connected. Once connected, the web view branch shows
    /// instead and `EngineRunningWatcher` (always mounted in local mode) keeps
    /// observing the engine. A failed engine takes the screen back from the
    /// web view, since the web view would be dead.
    private var localEngineScreen: EngineSupervisor? {
        guard engineMode == .local, origin == nil || engineDown, let supervisor else { return nil }
        return supervisor
    }

    /// Silently observant in local mode: every running origin the supervisor
    /// publishes, including one that changes while the web view is connected,
    /// goes through the same connection path.
    @ViewBuilder
    private var engineRunningWatcher: some View {
        if engineMode == .local, let supervisor {
            EngineRunningWatcher(
                supervisor: supervisor,
                onRunning: { self.connectRunningEngine($0) },
                onEngineDown: { self.engineDown = $0 }
            )
        }
    }

    private var savedHosts: [HostRecord] { isTestLaunch ? [] : hostStore.hosts }

    private func serverRows(_ saved: [HostRecord]) -> [ServerSwitchChoices.Row] {
        var hosts = saved
        // The server this window is connected to always has a row, even if an
        // older build connected before saving it to the host list.
        if let origin, !hosts.contains(where: { $0.origin == origin.canonicalKey }) {
            hosts.append(HostRecord(origin: origin.canonicalKey, label: HostRecord.defaultLabel(for: origin.canonicalKey)))
        }
        return ServerSwitchChoices.rows(hosts: hosts, connected: origin,
                                        localMode: engineMode == .local && origin != nil,
                                        localAvailable: engineMode == .local || offersThisMac,
                                        ownPorts: supervisor?.ownPorts ?? [])
    }

    /// The name the connected page's loading cover uses, following the same
    /// rows and disambiguation as the title-bar switcher.
    private func serverLabel(for origin: Origin) -> String {
        for row in serverRows(savedHosts) {
            switch row {
            case .thisMac(let checked):
                if checked { return ServerSwitchChoices.thisMacLabel }
            case .host(let candidate, let label, _):
                if candidate == origin { return label }
            }
        }
        return HostRecord.defaultLabel(for: origin.canonicalKey)
    }

    private func forgetOverviewHost(_ target: Origin) {
        guard tasks.beginForget() else { return }
        let active = origin == target
        if active { dropSession() }
        func erase() {
            signIn.forget(origin: target, releaseWebViews: { $0() }) { result in
                self.tasks.endForget()
                switch result {
                case .success:
                    self.hostStore.remove(target)
                    self.forgetMessage = tr("Server forgotten on this Mac.")
                case .failure:
                    self.forgetMessage = tr("Could not remove the saved sign-in. Close any windows for this server and try again.")
                }
            }
        }
        if active {
            viewTracker.whenReleased(timeout: 2) { released in
                if released { erase() } else {
                    self.tasks.endForget()
                    self.forgetMessage = tr("The server window is still closing. Try again in a moment.")
                }
            }
        } else { erase() }
    }

    private var addressOrigin: Origin? { Origin(address) }

    /// Local app sign-in belongs to the app-owned engine across private-port
    /// rotations, in a registry namespace user-entered origins cannot address.
    private var sessionRegistryKey: SessionStoreKey? {
        engineMode == .local ? .localEngine : nil
    }

    /// Persistence starts on where it can work. `canPersistSignIn` includes a
    /// usable registry, so an HTTPS address on a Mac with a broken mapping
    /// file stays off and the toggle stays disabled. An explicit click is
    /// stored separately and wins for this address only.
    private func keepSignedIn(for origin: Origin?) -> Bool {
        PersistentSignInDefault.isEnabled(
            origin: origin,
            persistentAvailable: signIn.canPersistSignIn,
            explicitChoice: keepSignedInChoice
        )
    }

    private var keepSignedIn: Bool { keepSignedIn(for: addressOrigin) }

    private var persistentOptionAvailable: Bool {
        guard let candidate = addressOrigin else { return false }
        return candidate.usesTLS && signIn.canPersistSignIn
    }

    private var persistenceExplanation: String {
        PersistentSignInCopy.explanation(
            origin: addressOrigin,
            persistentAvailable: signIn.persistentAvailable,
            registryAvailable: signIn.registry.isAvailable
        )
    }

    private func forget() {
        guard let candidate = addressOrigin, tasks.beginForget() else { return }
        forgetMessage = nil
        // WebKit refuses to remove a store that a view still uses. The tracker
        // only reports release when the WKWebView weak reference is actually
        // nil; if that never happens, forget is not attempted and nothing is
        // claimed to have been released.
        viewTracker.whenReleased(timeout: 2) { released in
            guard released else {
                self.tasks.endForget()
                self.forgetMessage = tr("The session view has not finished closing. Try Forget again in a moment.")
                return
            }
            self.signIn.forget(origin: candidate, registryKey: sessionRegistryKey,
                               releaseWebViews: { $0() }) { result in
                self.tasks.endForget()
                switch result {
                case .success:
                    self.storage = .ephemeral
                    self.forgetMessage = tr("Saved sign-in removed for {server}.", ["server": candidate.canonicalKey])
                case .failure(.registryUnavailable):
                    self.forgetMessage = tr("Could not use the saved sign-in list. Persistent sign-in is disabled.")
                case .failure(.registryChangedElsewhere):
                    self.forgetMessage = tr("Another copy of the app changed the saved sign-in list. Restart Ciaobot to reload it before forgetting.")
                case .failure(.storeStillPresent):
                    self.forgetMessage = tr("Could not remove the saved sign-in. Nothing was forgotten; try again.")
                case .failure(.mappingNotSaved):
                    self.forgetMessage = tr("WebKit reported the saved sign-in store removed, but its record could not be updated. This session stays in memory; try again or restart Ciaobot to finish.")
                }
            }
        }
    }

    /// Whether the app menu's Forget Saved Sign-In applies right now.
    private var canForgetFromMenu: Bool {
        ForgetMenuPolicy.isEnabled(
            mode: engineMode, hasOrigin: origin != nil, busy: busy,
            hasSavedLocalSignIn: origin.map { signIn.hasSavedSignIn(for: $0, registryKey: .localEngine) } ?? false)
    }

    /// Erases the local engine store from the connected app view. WebKit must
    /// release the store before removal, so the session is briefly torn down
    /// and re-established after the bounded forget operation completes.
    func forgetLocalSavedSignIn() {
        guard engineMode == .local, let candidate = origin ?? activeLocalTLSIdentity?.origin,
              let identity = activeLocalTLSIdentity, identity.origin == candidate,
              tasks.beginForget() else { return }
        canRetryLocalForget = false
        forgetMessage = nil
        localModel.reset()
        dropSession()
        LocalSignInForgetFlow.perform(
            origin: candidate,
            releaseView: { completion in self.viewTracker.whenReleased(timeout: 2, completion: completion) },
            eraseStore: { origin, key, completion in
                self.signIn.forget(origin: origin, registryKey: key,
                                   releaseWebViews: { $0() }, completion: completion)
            },
            currentIdentity: { self.supervisor?.runningTLSIdentity },
            reconnect: { currentIdentity in
                guard self.engineMode == .local, let currentOrigin = currentIdentity.origin else { return }
                self.tasks.endForget()
                self.connectRunningEngine(currentOrigin, tlsIdentity: currentIdentity)
            }
        ) { result in
            self.tasks.endForget()
            guard let result else {
                self.canRetryLocalForget = true
                self.forgetMessage = tr("The session view has not finished closing. Try Forget again in a moment.")
                return
            }
            switch result {
            case .success:
                self.canRetryLocalForget = false
                self.forgetMessage = tr("Saved sign-in removed for Ciaobot on this Mac.")
                case .failure(.registryUnavailable):
                    self.canRetryLocalForget = true
                self.forgetMessage = tr("Could not use the saved sign-in list. Persistent sign-in is disabled.")
                case .failure(.registryChangedElsewhere):
                    self.canRetryLocalForget = true
                self.forgetMessage = tr("Another copy of the app changed the saved sign-in list. Restart Ciaobot to reload it before forgetting.")
                case .failure(.storeStillPresent):
                    self.canRetryLocalForget = true
                self.forgetMessage = tr("Could not remove the saved sign-in. Nothing was forgotten; try again.")
                case .failure(.mappingNotSaved):
                    self.canRetryLocalForget = true
                self.forgetMessage = tr("WebKit reported the saved sign-in store removed, but its record could not be updated. This session stays in memory; try again or restart Ciaobot to finish.")
            }
        }
    }

    /// Internal so the connection outcome — and therefore the remembered
    /// origin — can be tested without rendering the view.
    func connect() {
        guard !tasks.isBusy else { return }
        guard let candidate = Origin(address) else {
            error = tr("Enter only an origin, such as https://example.com:8443. Do not include a path, query, fragment, or credentials. HTTP is allowed only for localhost, 127.0.0.1, or ::1; other hosts require HTTPS.")
            return
        }
        connect(to: candidate)
    }

    private func connect(to candidate: Origin) {
        guard tasks.beginCheck() else { return }
        error = nil
        storageNotice = nil
        probe.check(candidate) { ok in
            self.tasks.endCheck()
            if ok {
                // Only a connection that actually answered is remembered. A
                // typo, an unreachable host, or a hostile address never
                // becomes the startup target or a saved host.
                // Save before remembering: with no saved list yet, the previous last origin is the list's read-through entry and is kept.
                if !self.isTestLaunch {
                    self.hostStore.add(candidate)
                }
                self.lastServer.remember(candidate)
                self.establishSession(candidate)
            } else {
                self.error = Self.startupFailureText(offersThisMac: self.offersThisMac)
                self.session?.reportDisconnected()
            }
        }
    }

    /// The probe answered: build the one session for `candidate`.
    private func establishSession(_ candidate: Origin) {
        // Resolve the store only after the probe succeeds, so a typo
        // cannot create a persistent mapping or empty store. If the
        // user opted in but cannot get a persistent store, say so
        // instead of silently using memory only.
        let persistSession = keepSignedIn(for: candidate)
        let resolvedStorage = signIn.storage(for: candidate, keepSignedIn: persistSession, registryKey: sessionRegistryKey)
        storage = resolvedStorage
        storageNotice = signIn.fallback(for: candidate, keepSignedIn: persistSession,
                                        registryKey: sessionRegistryKey)?.userMessage
        // Create the one store this connection uses. The web view and
        // the menu-bar chat feed share it; no second nonpersistent
        // store and never the default shared store.
        let store = WebKitSessionStores.make(resolvedStorage)
        dataStore = store
        origin = candidate
        // The probe verified the protocol shape, not an identity or a
        // signed-in session. The menu bar says only this much.
        session?.reportConnected(candidate, dataStore: store,
                                 tlsIdentity: engineMode == .local ? activeLocalTLSIdentity : nil)
    }

    /// Tears down the live session the way Change Server does.
    static var useThisMacTitle: String { tr("Use Ciaobot on This Mac") }

    /// The connection screen offers the bundled engine only in external mode,
    /// on an arm64 Mac, when the app actually carries a usable engine.
    var offersThisMac: Bool {
        engineMode == .external
            && Self.canRunLocalEngine(hostIsArm64: hostIsArm64, hasEngine: supervisor?.hasEngine == true)
    }

    /// The bundled engine can run on this Mac: arm64 with a usable engine. The
    /// screen's **Use Ciaobot on This Mac** button and the tray's This Mac row
    /// both use this one predicate.
    static func canRunLocalEngine(hostIsArm64: Bool, hasEngine: Bool) -> Bool {
        hostIsArm64 && hasEngine
    }

    /// The failed-probe line. When the bundled engine is offered, the fix can
    /// be the other path, so the line names it.
    static func startupFailureText(offersThisMac: Bool) -> String {
        offersThisMac
            ? tr("Could not verify the server’s startup response. Check the address or use Ciaobot on This Mac, then try again.")
            : tr("Could not verify the server’s startup response. Check the address and try again.")
    }

    /// **Use Ciaobot on This Mac** (external → local): saves the local choice
    /// and enables This Mac, tells the app delegate, then shows the engine. An
    /// engine already running in the background is connected at once (it
    /// publishes no new generation); a starting one connects through the
    /// running-origin watcher; a stopped one is started (the 1.x takeover
    /// check, S7, runs before the start). Internal for tests.
    func useThisMac() {
        guard offersThisMac, let supervisor else { return }
        dropSession()
        modeStore?.mode = .local
        modeStore?.thisMacEnabled = true
        modeStore?.rolledBackTakeovers = 0
        engineMode = .local
        localModel.reset()
        localPhase = .idle
        engineDown = false
        onModeChange?(.local)
        connectionResult = nil
        switch supervisor.state {
        case .running:
            if let identity = supervisor.runningTLSIdentity, let running = identity.origin {
                connectRunningEngine(running, tlsIdentity: identity)
            }
        case .starting:
            // A takeover still in flight owns this start; show its check.
            if takeover?.isRunning == true {
                connectionResult = .checking(title: takeover?.checkStatus ?? ConnectionResult.checkingTitle)
            }
        case .stopping:
            // A Stop is draining; the status screen offers Try Again once it ends.
            break
        case .stopped, .failed, .portInUse:
            // The 1.x takeover check (S7) runs first and starts the engine
            // itself once it settles on "no takeover" or "moved". Without it,
            // start now.
            if let takeover {
                connectionResult = .checking()
                takeover.startLocal()
            } else {
                supervisor.start()
            }
        }
    }

    /// A settled takeover from the published value. A replay of a run older than
    /// the current one (a screen built after a mode switch, reading what the
    /// switch left behind) is ignored, so it cannot undo a newer choice.
    func applySettled(_ settled: EngineTakeover.Settled) {
        guard let takeover, settled.generation == takeover.generation else { return }
        if engineMode == .local, takeover.awaitingUpgradeWindow {
            // Keep the local screen ready for the first visible window. A
            // replay may arrive after that window already became key.
            connectionResult = .checking()
            takeover.checkPendingUpgrade()
            return
        }
        applyTakeover(settled.outcome)
    }

    /// Applies a settled takeover to this screen. Only the outcomes that leave
    /// the engine off switch the screen to external; a replay after the user
    /// already moved to external is ignored. Whether the saved choice follows is
    /// `EngineTakeover.savesExternalChoice`: the plan's deliberate verdicts on the
    /// old install, and a rollback after a bundled-engine failure, persist external.
    /// Every other outcome keeps the saved local choice, so the next launch tries
    /// again, and the screen offers Use Ciaobot on This Mac.
    func applyTakeover(_ outcome: EngineTakeover.Outcome) {
        guard engineMode == .local else {
            if connectionResult?.kind == .checking { connectionResult = nil }
            return
        }
        connectionResult = ConnectionResult(outcome: outcome)
        // The second engine-level rollback in a row persists the external choice,
        // so the launch after it does not repeat the move. The retry copy is the
        // rolled-back notice, which already says to use Use Ciaobot on This Mac.
        let streak = EngineTakeover.rolledBackStreak(after: outcome, previous: modeStore?.rolledBackTakeovers ?? 0)
        modeStore?.rolledBackTakeovers = streak.count
        let saveChoice = EngineTakeover.savesExternalChoice(outcome) || streak.persistsExternal
        switch outcome {
        case .notNeeded, .done:
            return
        case .deferred(let origin):
            // Later keeps the saved choice, so the next launch asks again.
            switchToExternal(connectTo: origin, saveChoice: false)
        case .refused(_, let origin, _), .rolledBack(_, let origin, _):
            switchToExternal(connectTo: origin, saveChoice: saveChoice)
        }
    }

    private func switchToExternal(connectTo origin: Origin?, saveChoice: Bool) {
        if saveChoice {
            // The engine stays off on purpose: the next launch neither shows
            // nor starts This Mac until the user picks it again.
            modeStore?.mode = .external
            modeStore?.thisMacEnabled = false
        }
        engineMode = .external
        onModeChange?(.external)
        localModel.reset()
        localPhase = .idle
        engineDown = false
        dropSession()
        if let origin {
            // The existing Ciaobot's address stays in the field as the
            // suggestion, even when the connection check below fails.
            address = origin.url.absoluteString
            connect(to: origin)
        }
    }

    /// The status line for a tray switch: the probe in progress, then the reason
    /// a switch did not happen. Shown on the engine status screen and on the
    /// connected screen, so the user sees it wherever they are.
    @ViewBuilder
    private var switchStatus: some View {
        if let switchingTo {
            Text(tr("Checking {server}…", ["server": switchingTo]))
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        if let error {
            Text(error)
                .foregroundStyle(.red)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    /// Takes the request the tray queued, if any, and runs it. Internal for tests.
    func takeQueuedServerSwitch() {
        guard let request = ServerSwitchQueue.shared.take() else { return }
        switchServer(to: request)
    }

    /// One Servers row from the tray. This Mac is the same request as **Use
    /// Ciaobot on This Mac**. A saved host is probed first; leaving This Mac for
    /// it asks nothing, and the engine keeps running whatever the answer.
    /// Internal for tests.
    func switchServer(to request: ServerSwitchRequest) {
        guard !busy else { return }
        switch request {
        case .thisMac:
            useThisMac()
        case .host(let target): switchToHost(target)
        case .pinnedWidget(let destination): switchToHost(destination.origin, destination: destination)
        }
    }

    private func switchToHost(_ target: Origin, destination: PinnedWidgetDestination? = nil) {
        probeAndSwitch(to: target, destination: destination)
    }

    /// Probes `target` and changes anything only after it answers. A host that
    /// does not answer changes nothing: the window stays where it was, and the
    /// reason is shown. Only an answering host is remembered and saved
    /// (Connect's rules). Leaving This Mac goes through `connectToAnotherServer`,
    /// which never stops the engine.
    private func probeAndSwitch(to target: Origin, destination: PinnedWidgetDestination?) {
        // The live connection is the session's: it is what the tray shows, and
        // it is never stale inside a probe completion.
        guard session?.currentOrigin?.canonicalKey != target.canonicalKey, tasks.beginCheck() else { return }
        error = nil
        switchingTo = HostRecord.defaultLabel(for: target.canonicalKey)
        probe.check(target) { ok in
            self.tasks.endCheck()
            self.switchingTo = nil
            guard ok else {
                self.error = Self.startupFailureText(offersThisMac: self.offersThisMac)
                return
            }
            if let destination {
                guard destination.expiresAt > Date(), self.hostStore.hosts.contains(where: { $0.origin == target.canonicalKey }) else { return }
            }
            if !self.isTestLaunch {
                self.hostStore.add(target)
            }
            self.lastServer.remember(target)
            // Sign-in persistence and its default are computed for the address,
            // so the field names the new host before its session is built.
            self.address = target.url.absoluteString
            if self.engineMode == .local {
                // Saves external and drops the local session in one step; the
                // engine keeps running in the background.
                self.connectToAnotherServer()
            } else {
                // Same teardown as Change Server: the previous host's session
                // ends, and consent given for it does not carry over.
                self.dropSession()
            }
            self.establishSession(target)
            if let destination { self.session?.openPinnedDestination(destination) }
        }
    }

    private func dropSession() {
        origin = nil
        storage = .ephemeral
        dataStore = nil
        storageNotice = nil
        keepSignedInChoice = nil
        error = nil
        forgetMessage = nil
        session?.reportDisconnected()
    }

    /// The local engine published a running origin: connect to it
    /// automatically, without the saved-origin prefill or the LastServer
    /// prompt, and without saving the engine's ephemeral loopback origin as a
    /// host or the last server. The decisions (connect once per origin,
    /// replace the session on a changed origin, no retry after a failure) are
    /// `LocalConnectionModel`'s; this only executes them.
    func connectRunningEngine(_ candidate: Origin, tlsIdentity: LocalEngineTLSIdentity? = nil) {
        guard !forgetting else { return }
        guard let identity = tlsIdentity ?? supervisor?.runningTLSIdentity,
              identity.origin == candidate else { return }
        if activeLocalTLSIdentity != identity {
            localModel.reset()
            // The first verified identity establishes the cold-launch session;
            // only a replacement should invalidate its pending widget tap.
            if activeLocalTLSIdentity != nil || origin != nil || session?.isConnected == true {
                dropSession()
            }
            activeLocalTLSIdentity = identity
        }
        apply(localModel.engineRunning(candidate), verifiedTLSIdentity: identity)
    }

    /// The decision model's current phase. Internal for tests.
    var localConnectionPhase: LocalConnectionModel.Phase { localModel.phase }
    var currentSessionStorageForTesting: SessionStorage { storage }
    var persistenceAvailableForTesting: Bool { signIn.canPersistSignIn }

    private func apply(_ effects: [LocalConnectionModel.Effect],
                       verifiedTLSIdentity: LocalEngineTLSIdentity? = nil) {
        for effect in effects {
            switch effect {
            case .dropSession:
                dropSession()
            case .probe(let target):
                if engineMode == .local,
                   (verifiedTLSIdentity ?? activeLocalTLSIdentity ?? supervisor?.runningTLSIdentity)?.origin == target {
                    self.apply(localModel.probeFinished(target, ok: true), verifiedTLSIdentity: verifiedTLSIdentity)
                } else {
                    probe.check(target) { ok in
                        self.apply(self.localModel.probeFinished(target, ok: ok))
                    }
                }
            case .establish(let target):
                establishSession(target)
            }
        }
        localPhase = localModel.phase
    }

    /// Try Again on the local status screen. Internal for tests.
    func tryAgainLocal() {
        guard let supervisor else { return }
        // A takeover still running owns the engine's start; a second start here would race it.
        if let takeover, takeover.isRunning { return }
        if let takeover, takeover.awaitingUpgradeWindow {
            takeover.checkPendingUpgrade()
            return
        }
        switch LocalEnginePresentation.retry(engine: supervisor.state) {
        case .restartEngine: supervisor.restartAfterFailure()
        case .startEngine: supervisor.start()
        case .reconnect(let origin): apply(localModel.retry(engineOrigin: origin))
        case .none: break
        }
    }

    /// Every connect-to-another-server surface in local mode (the status
    /// screen's button, the app-menu command ⇧⌘L, the tray row, and a Servers
    /// row for a saved host once it answered): save the external choice and
    /// show the ordinary connection screen. Nothing is asked and the engine is
    /// not stopped: This Mac keeps serving chats and schedules in the
    /// background and stays enabled; a 1.x takeover still in flight finishes
    /// there too. Internal for tests.
    func connectToAnotherServer() {
        guard !forgetting else { return }
        modeStore?.mode = .external
        modeStore?.thisMacEnabled = true
        modeStore?.rolledBackTakeovers = 0
        engineMode = .external
        onModeChange?(.external)
        localModel.reset()
        localPhase = .idle
        engineDown = false
        if connectionResult?.kind == .checking { connectionResult = nil }
        dropSession()
    }
}
