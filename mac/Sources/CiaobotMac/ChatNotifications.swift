import CiaobotWidgetData
import Combine
import Foundation
import WebKit

/// Why notifications cannot be used. A bare executable is a fact this process
/// can establish. A registration or authorization failure is a technical
/// result with the exact macOS message; it is not the same as the user denying
/// permission, and it is not proof that the build is unsigned.
enum ChatNotificationUnavailableReason: Equatable {
    case unbundled
    case permissionRequestFailed(String)
    case unknownAuthorization(String)
}

/// What the app knows about native chat notifications. `off` means the user
/// has not opted in; `on` means an explicit opt-in and an OS permission both
/// hold; `denied` means macOS actually reported denial; `deliveryOff` means
/// macOS allowed notifications but both visible delivery channels for this app
/// are disabled, so a plain "On" would be false; `unavailable` carries the
/// exact non-denial reason the client can stand behind.
enum ChatNotificationState: Equatable {
    case off
    case on
    case denied
    case deliveryOff
    case unavailable(ChatNotificationUnavailableReason)
}

/// The result of reading the OS state. `.unknown` is a future or unrecognized
/// macOS status, never silently folded into `.denied`. `.deliveryOff` is a
/// recognized permission whose visible channels are all off.
enum ChatNotificationAuthorization: Equatable {
    case notDetermined
    case authorized
    case denied
    case deliveryOff
    case unavailable
    case unknown(String)
}

/// The result of the one explicit permission request. A technical error keeps
/// its exact message instead of becoming a denial.
enum ChatNotificationAuthorizationRequest: Equatable {
    case granted
    case denied
    case failed(String)
    case unavailable
}

/// Whether the authenticated `/ws/events` socket is actually feeding
/// notifications. A plain "On" row is only truthful in `.ready`; every other
/// state says what the client knows without claiming delivery. `.retrying`
/// is used only for transport-level closes that may heal on their own.
enum ChatNotificationStreamStatus: Equatable {
    case notConnected
    case waitingForAuthentication
    case connecting
    case ready
    case retrying
    /// The server refused TLS/proxy/client authentication.
    case authenticationRefused
    /// The server rejected the exact `Origin` supplied by this client.
    case originRejected
    /// The socket was redirected; the client refused to follow and did not
    /// carry the cookie to the redirect target.
    case redirected
    /// The server sent a payload this client cannot decode.
    case protocolError
}

/// A notification may open exactly one chat on exactly one origin. The origin
/// is the canonical key of the connection that produced it, never a server
/// supplied URL.
struct ChatNotificationTarget: Equatable {
    var eventID: String? = nil
    let chatID: String
    let origin: String
}

struct ChatNotificationMessage: Equatable {
    let identifier: String
    let title: String
    /// The workspace name under the title, when the server serves more than
    /// one. Empty means no subtitle: a single-workspace install has nothing to
    /// disambiguate.
    let subtitle: String
    let body: String
    let target: ChatNotificationTarget
}

/// The OS notification surface. A fake is used by tests, so the model never
/// needs a real notification centre and never prompts from a test.
@MainActor
protocol NotificationPermissionClient: AnyObject {
    var isAvailable: Bool { get }
    /// Set by the controller. The client calls it on the main actor when the
    /// user clicks a delivered notification.
    var onActivation: ((ChatNotificationTarget) -> Void)? { get set }
    /// Set by the controller. Called on the main actor for a health-alert click.
    var onServerHealthActivation: ((ServerHealthAlertTarget) -> Void)? { get set }

    /// Installs the notification delegate without asking for permission.
    func prepare()
    func authorizationStatus(completion: @escaping (ChatNotificationAuthorization) -> Void)
    /// Only called after an explicit menu action. A technical error is
    /// returned as `.failed`, never collapsed into `.denied`.
    func requestAuthorization(completion: @escaping (ChatNotificationAuthorizationRequest) -> Void)
    func deliver(_ message: ChatNotificationMessage)
    /// Delivers a server health alert as its own local notification, separate
    /// from chat banners.
    func deliverServerHealth(_ message: ServerHealthNotificationMessage)
    /// Withdraws a delivered notification from Notification Center. Unknown
    /// identifiers are a no-op.
    func removeDelivered(identifier: String)
}

extension NotificationPermissionClient {
    /// Existing fakes and clients that predate health alerts stay valid and
    /// simply do not deliver or route them.
    var onServerHealthActivation: ((ServerHealthAlertTarget) -> Void)? {
        get { nil }
        set {}
    }

    func deliverServerHealth(_ message: ServerHealthNotificationMessage) {}
}

/// The user's explicit opt-in, remembered only after they click the menu item.
/// It is not a sign-in, a cookie store, or a launch target.
protocol NotificationPreferenceStoring: AnyObject {
    var isEnabled: Bool { get set }
}

final class UserDefaultsNotificationPreferenceStore: NotificationPreferenceStoring {
    static let defaultKey = "CiaobotChatNotificationsEnabled"

    private let defaults: UserDefaults
    private let key: String

    init(defaults: UserDefaults = .standard, key: String = UserDefaultsNotificationPreferenceStore.defaultKey) {
        self.defaults = defaults
        self.key = key
    }

    var isEnabled: Bool {
        get { defaults.bool(forKey: key) }
        set { defaults.set(newValue, forKey: key) }
    }
}

/// What clicking the notification row does for a state. The tray row and the
/// in-window Settings bridge both read it, so the two surfaces cannot drift.
enum NotificationSettingAction: String {
    case toggle
    case openSystemSettings
    case none
}

extension ChatNotificationState {
    var settingAction: NotificationSettingAction {
        switch self {
        case .off, .on: return .toggle
        case .denied, .deliveryOff: return .openSystemSettings
        case .unavailable: return .none
        }
    }
}

/// The menu surface for notifications. Kept separate from the controller so
/// `MenuBarController` does not need to know how the event socket works.
@MainActor
protocol NotificationMenuProviding: AnyObject {
    var state: ChatNotificationState { get }
    var statePublisher: AnyPublisher<ChatNotificationState, Never> { get }
    var streamStatus: ChatNotificationStreamStatus { get }
    var streamStatusPublisher: AnyPublisher<ChatNotificationStreamStatus, Never> { get }
    /// The single explicit user action from the menu. Returns false when the
    /// call did nothing (not started, or an authorization request is already in
    /// flight, or the state has no action).
    @discardableResult
    func performMenuAction() -> Bool
    /// Called when the menu opens. It only re-reads OS state and retries a
    /// failed/late connection; it never prompts.
    func refreshIfNeeded()
    /// Rechecks delivery settings without retrying the server connection.
    func refreshAuthorization()
    /// Ends the event socket with the menu-bar item's lifecycle.
    func stop()
}

/// Owns the opt-in and the `/ws/events` subscription that feeds native
/// notifications. The event socket is authenticated with a cookie selected
/// from this connection's own WebKit store for the exact selected origin.
///
/// The model ignores every event until the server's snapshot arrives. A
/// snapshot is a baseline, never a backlog to announce, and it is also what
/// makes a reconnect after a gap safe: no earlier event is replayed or
/// converted into a banner.
@MainActor
final class ChatNotificationController: ObservableObject, NotificationMenuProviding {
    @Published private(set) var state: ChatNotificationState = .off {
        // The background streams live exactly while notifications are On.
        didSet { if state != oldValue { reconcileBackgroundStreams() } }
    }
    var statePublisher: AnyPublisher<ChatNotificationState, Never> { $state.eraseToAnyPublisher() }
    @Published private(set) var streamStatus: ChatNotificationStreamStatus = .notConnected
    var streamStatusPublisher: AnyPublisher<ChatNotificationStreamStatus, Never> { $streamStatus.eraseToAnyPublisher() }

    private static let retryDelays: [TimeInterval] = [2, 5, 15, 30, 60]

    private let status: AppSessionStatus
    private let permission: NotificationPermissionClient
    private let preferences: NotificationPreferenceStoring
    private let transport: EventStreamTransport
    private let cookieProviderFactory: (WKWebsiteDataStore) -> ChatCookieProviding
    private let presentWindow: () -> Void
    private let openChat: (String) -> Bool
    /// Opens `/settings/advanced` on the exact origin a health alert came from.
    /// Nil uses `AppSessionStatus.openAdvancedSettings(for:)`.
    private let openServerSettings: ((Origin) -> Bool)?
    private let now: () -> Date
    private let hostStoreTracking: HostStoreTrackingBundle?
    /// The other servers this app listens to while notifications are On: every
    /// saved host the window does not show, and This Mac while its engine runs
    /// in the background. Nil keeps the controller to the connected server.
    private let background: BackgroundNotificationSourcing?
    /// Asks the window to move to a background banner's server (the Servers
    /// row's request).
    private let switchServer: ((ServerSwitchRequest) -> Void)?
    private var backgroundSubscription: AnyCancellable?
    /// One stream per background origin (canonical key).
    private var backgroundStreams: [String: BackgroundEventStream] = [:]

    private var started = false
    private var subscription: AnyCancellable?
    /// The connection value this controller last acted on. `@Published` replays
    /// its current value to every new subscriber, so a session that is already
    /// connected when notifications start produces an emission that is not a
    /// change. Reopening the stream for it would create a second socket for one
    /// connection.
    private var observedConnection: AppSessionStatus.Connection = .disconnected
    private var connection: EventStreamConnection?
    private var generation = 0
    /// The connected server's catch-up state.
    private var foreground = EventBaseline()
    /// The last result announced per origin and chat. A new
    /// `chat_streaming_started` (or a snapshot saying that chat is streaming)
    /// clears it, so a genuinely repeated answer is still announced, while the
    /// same `chat_result_ready` delivered twice — including after a reconnect —
    /// is not. The cache is small and bounded.
    private var lastResultFingerprint: [String: String] = [:]
    private var resultFingerprintOrder: [String] = []
    private static let maximumRememberedResults = 256
    /// Server health alerts are deduplicated per exact origin and event id,
    /// independently of chat results.
    private let healthAlertDedup = ServerHealthAlertDeduplicator()
    private var retryWorkItem: DispatchWorkItem?
    private var retryAttempt = 0
    private var permissionRequestInFlight = false
    private var authorizationRevision = 0
    private var menuConnectionRetryPending = false
    /// A validated notification target from a click that happened before the
    /// app was connected. It is never an autoconnect request: it waits for the
    /// user to connect the exact same origin, then opens the same-origin chat.
    private var pendingColdLaunchTarget: ChatNotificationTarget?
    /// A health-alert click waiting for its exact origin to be connected and
    /// its web view to attach. Independent of chat targets.
    private var pendingServerHealthTarget: ServerHealthAlertTarget?
    private var serverHealthOpenRetry: DispatchWorkItem?
    private var serverHealthOpenAttempts = 0
    private static let serverHealthOpenRetryDelay: TimeInterval = 0.1
    private static let serverHealthOpenMaximumAttempts = 50

    init(
        status: AppSessionStatus,
        permission: NotificationPermissionClient,
        preferences: NotificationPreferenceStoring = UserDefaultsNotificationPreferenceStore(),
        transport: EventStreamTransport? = nil,
        cookieProviderFactory: @escaping (WKWebsiteDataStore) -> ChatCookieProviding = { WebKitCookieProvider(dataStore: $0) },
        presentWindow: @escaping () -> Void,
        openChat: @escaping (String) -> Bool,
        now: @escaping () -> Date = Date.init,
        hostStoreTracking: HostStoreTrackingBundle? = nil,
        background: BackgroundNotificationSourcing? = nil,
        switchServer: ((ServerSwitchRequest) -> Void)? = nil,
        openServerSettings: ((Origin) -> Bool)? = nil
    ) {
        self.status = status
        self.permission = permission
        self.preferences = preferences
        self.transport = transport ?? URLSessionEventStreamTransport()
        self.cookieProviderFactory = cookieProviderFactory
        self.presentWindow = presentWindow
        self.openChat = openChat
        self.openServerSettings = openServerSettings
        self.now = now
        self.hostStoreTracking = hostStoreTracking
        self.background = background
        self.switchServer = switchServer
        permission.onActivation = { [weak self] target in
            self?.handleActivation(target)
        }
        permission.onServerHealthActivation = { [weak self] target in
            self?.handleServerHealthActivation(target)
        }
    }

    func start() {
        guard !started else { return }
        started = true
        permission.prepare()

        guard permission.isAvailable else {
            state = .unavailable(.unbundled)
            streamStatus = .notConnected
            return
        }

        // The publisher hands a new subscriber the current value. Baseline it
        // here so only a real transition counts as a connection change, and the
        // persisted opt-in's connect is the only attempt for this start.
        observedConnection = status.connection
        subscription = status.$connection.sink { [weak self] connection in
            Task { @MainActor in self?.connectionChanged(to: connection) }
        }
        // A saved host added, renamed or forgotten, or the engine on This Mac
        // starting or stopping, can change the background set. Read it on a
        // later turn: `@Published` sends before the new value is stored.
        backgroundSubscription = background?.changes.sink { [weak self] in
            Task { @MainActor in self?.reconcileBackgroundStreams() }
        }

        // A remembered opt-in is re-validated against the OS without
        // prompting. If permission was reset, the user has to opt in again.
        state = .off
        streamStatus = .notConnected
        refreshAuthorization()
    }

    func stop() {
        guard started else { return }
        started = false
        authorizationRevision += 1
        menuConnectionRetryPending = false
        subscription?.cancel()
        subscription = nil
        backgroundSubscription?.cancel()
        backgroundSubscription = nil
        closeBackgroundStreams()
        cancelRetry()
        cancelServerHealthOpenRetry()
        resetStream()
        clearRememberedResults()
        healthAlertDedup.reset()
        pendingServerHealthTarget = nil
        permissionRequestInFlight = false
        streamStatus = .notConnected
    }

    @discardableResult
    func performMenuAction() -> Bool {
        guard started, !permissionRequestInFlight else { return false }

        switch state {
        case .on:
            authorizationRevision += 1
            menuConnectionRetryPending = false
            preferences.isEnabled = false
            state = .off
            cancelRetry()
            cancelServerHealthOpenRetry()
            resetStream()
            clearRememberedResults()
            healthAlertDedup.reset()
            pendingServerHealthTarget = nil
            streamStatus = .notConnected
        case .off:
            guard permission.isAvailable else {
                state = .unavailable(.unbundled)
                return true
            }
            // This is the only path that may show an OS permission prompt.
            permissionRequestInFlight = true
            authorizationRevision += 1
            menuConnectionRetryPending = false
            let revision = authorizationRevision
            permission.requestAuthorization { [weak self] result in
                Task { @MainActor in
                    guard let self, self.started, self.authorizationRevision == revision else { return }
                    switch result {
                    case .granted:
                        // Consent alone does not mean banners or Notification
                        // Center entries are enabled for this app.
                        self.readAuthorization { [weak self] authorization in
                            guard let self, self.started else { return }
                            self.permissionRequestInFlight = false
                            self.preferences.isEnabled = authorization == .authorized
                            self.resolvePersistedOptIn(authorization)
                        }
                        return
                    case .denied:
                        self.preferences.isEnabled = false
                        self.state = .denied
                        self.cancelRetry()
                        self.resetStream()
                    case .failed(let reason):
                        // Keep the technical result exactly as macOS reported
                        // it. It is not a denial, and it is not proof that the
                        // build is unsigned.
                        self.preferences.isEnabled = false
                        self.state = .unavailable(.permissionRequestFailed(reason))
                        self.cancelRetry()
                        self.resetStream()
                    case .unavailable:
                        self.preferences.isEnabled = false
                        self.state = .unavailable(.unbundled)
                        self.cancelRetry()
                        self.resetStream()
                    }
                    self.permissionRequestInFlight = false
                }
            }
        case .denied, .deliveryOff:
            // The menu row is disabled while blocked, but a caller that
            // reaches this path still gets a safe status re-check rather than a
            // second authorization request.
            refreshAuthorization()
        case .unavailable:
            return false
        }
        return true
    }

    func refreshIfNeeded() {
        guard started, !permissionRequestInFlight, permission.isAvailable else {
            refreshAuthorization()
            return
        }
        menuConnectionRetryPending = true
        serverHealthOpenAttempts = 0
        openPendingServerHealthIfPossible()
        refreshAuthorization()
    }

    private func readAuthorization(_ completion: @escaping (ChatNotificationAuthorization) -> Void) {
        authorizationRevision += 1
        let revision = authorizationRevision
        permission.authorizationStatus { [weak self] authorization in
            Task { @MainActor in
                guard let self, self.started, self.authorizationRevision == revision else { return }
                completion(authorization)
            }
        }
    }

    func refreshAuthorization() {
        guard started, !permissionRequestInFlight else { return }
        guard permission.isAvailable else {
            state = .unavailable(.unbundled)
            return
        }
        readAuthorization { [weak self] authorization in
            guard let self else { return }
            // An activation read can replace the menu's read, but it must
            // still honor the user's pending retry if delivery is allowed.
            let retryConnection = self.menuConnectionRetryPending
            self.menuConnectionRetryPending = false
            if authorization == .authorized {
                if self.state == .on {
                    if retryConnection {
                        self.connectIfPossible()
                        self.retryIdleBackgroundStreams()
                    }
                } else if self.preferences.isEnabled {
                    // Restore an already-recorded opt-in after launch.
                    self.resolvePersistedOptIn(authorization)
                } else if self.state != .off {
                    self.state = .off
                }
            } else {
                if authorization == .notDetermined,
                   case .unavailable(.permissionRequestFailed) = self.state {
                    // Preserve the registration error that explains why asking
                    // for permission again would fail.
                    return
                }
                if self.state == .on {
                    self.cancelRetry()
                    self.resetStream()
                }
                self.resolvePersistedOptIn(authorization)
            }
        }
    }

    private func resolvePersistedOptIn(_ authorization: ChatNotificationAuthorization) {
        guard started else { return }
        switch authorization {
        case .authorized:
            state = .on
            connectIfPossible()
        case .denied:
            preferences.isEnabled = false
            state = .denied
        case .deliveryOff:
            // The stored opt-in is not proof of delivery when macOS has every
            // visible channel switched off. The user has to fix Settings and
            // then opt in again explicitly.
            preferences.isEnabled = false
            state = .deliveryOff
        case .notDetermined:
            // A remembered preference without permission is not consent for
            // this launch. The user must click the menu item again.
            preferences.isEnabled = false
            state = .off
        case .unavailable:
            preferences.isEnabled = false
            state = .unavailable(.unbundled)
        case .unknown(let reason):
            preferences.isEnabled = false
            state = .unavailable(.unknownAuthorization(reason))
        }
    }

    private func connectionChanged(to connection: AppSessionStatus.Connection) {
        // A subscribe-time replay or a repeated report of the same connection is
        // not a change: resetting here tore down the live socket and made a
        // second cookie request and socket for the same connect.
        guard connection != observedConnection else { return }
        observedConnection = connection
        cancelRetry()
        serverHealthOpenAttempts = 0
        resetStream()
        guard started else { return }
        openPendingTargetIfPossible()
        openPendingServerHealthIfPossible()
        // The connected server moved: the one it left becomes a background
        // stream and the one it shows stops being one.
        reconcileBackgroundStreams()
        guard state == .on else { return }
        connectIfPossible()
    }

    private func connectIfPossible() {
        guard started,
              state == .on,
              status.isConnected,
              let origin = status.currentOrigin,
              connection == nil,
              let url = EventStreamEndpoint.url(origin: origin) else {
            if started, state == .on, !status.isConnected {
                streamStatus = .notConnected
            }
            return
        }

        cancelRetry()
        generation += 1
        let generation = self.generation
        foreground = EventBaseline()

        let acquisition = hostStoreTracking?.acquire(origin: origin, store: status.dataStore)
        if case .refused? = acquisition {
            streamStatus = .retrying
            scheduleRetry()
            return
        }

        guard let dataStore = status.dataStore else {
            // `/ws/events` always requires a session cookie, including from a
            // loopback peer. Without this connection's store there is nothing
            // safe to send, so no handshake is attempted.
            streamStatus = .waitingForAuthentication
            scheduleRetry()
            return
        }

        streamStatus = .connecting
        let operation: UUID? = { if case .operation(let id)? = acquisition { id } else { nil } }()
        let registry = hostStoreTracking?.registry
        cookieProviderFactory(dataStore).cookies(for: url) { [weak self] cookies in
            Task { @MainActor in
                if let operation { guard registry?.claimCompletion(id: operation) == true else { return } }
                defer { if let operation { registry?.finishOperation(id: operation) } }
                guard let self else { return }
                guard self.isCurrent(generation: generation, origin: origin) else { return }
                guard let cookieHeader = EventStreamEndpoint.cookieHeader(
                    for: url,
                    cookies: cookies,
                    now: self.now()
                ) else {
                    // `/ws/events` rejects an unauthenticated handshake for
                    // every origin. Do not send one and wait for the web view
                    // to finish signing in.
                    self.streamStatus = .waitingForAuthentication
                    self.scheduleRetry()
                    return
                }
                self.open(origin: origin, cookieHeader: cookieHeader, generation: generation)
            }
        }
    }

    private func open(origin: Origin, cookieHeader: String, generation: Int) {
        let opened = transport.open(
            origin: origin,
            tlsIdentity: status.tlsIdentity,
            cookieHeader: cookieHeader,
            onEvent: { [weak self] event in
                self?.receive(event, origin: origin, generation: generation)
            },
            onClose: { [weak self] reason in
                self?.streamClosed(reason, origin: origin, generation: generation)
            }
        )
        guard isCurrent(generation: generation, origin: origin) else {
            opened?.cancel()
            return
        }
        connection = opened
        if opened == nil {
            streamStatus = .retrying
            scheduleRetry()
        } else {
            streamStatus = .connecting
        }
    }

    private func receive(_ event: ChatEvent, origin: Origin, generation: Int) {
        guard isCurrent(generation: generation, origin: origin) else { return }
        if case .snapshot = event {
            streamStatus = .ready
            retryAttempt = 0
            cancelRetry()
            serverHealthOpenAttempts = 0
            openPendingServerHealthIfPossible()
        }
        apply(event, origin: origin, baseline: &foreground)
    }

    /// One stream's catch-up state. Every event before the snapshot is part of
    /// the backlog, never a banner; a reconnect starts a fresh baseline.
    struct EventBaseline {
        var snapshotReceived = false
        var activeChatIDs: Set<String> = []
    }

    /// The notification rules for one event from `origin`, shared by the
    /// connected server's stream and every background stream: the snapshot is
    /// a baseline, results are deduplicated per origin and chat, quiet loop
    /// runs and the memory pass never banner, and a read withdraws.
    private func apply(_ event: ChatEvent, origin: Origin, baseline: inout EventBaseline) {
        switch event {
        case .snapshot(let active):
            baseline.snapshotReceived = true
            baseline.activeChatIDs = active
            // A chat in the snapshot is running a new turn. Its old result
            // must not suppress this turn's completion.
            for chatID in active {
                forgetRememberedResult(origin: origin, chatID: chatID)
            }

        case .streamingStarted(let chatID):
            guard baseline.snapshotReceived else { return }
            baseline.activeChatIDs.insert(chatID)
            // A start is the boundary between two turns: the same text can be
            // a legitimate answer twice.
            forgetRememberedResult(origin: origin, chatID: chatID)

        case .streamingDone(let chatID):
            guard baseline.snapshotReceived else { return }
            baseline.activeChatIDs.remove(chatID)

        case .resultReady(let chatID, let title, let snippet, let workspace, let memoryPass, let quietLoopRun, let eventID):
            if quietLoopRun {
                // A clean loop wake on its cadence: the chat is updated, but the
                // owner is not interrupted every run. Failed, denied or waiting
                // runs do not set this flag and still banner.
                baseline.activeChatIDs.remove(chatID)
                return
            }
            if memoryPass {
                // The memory pass is the app's own bookkeeping, not a result
                // the owner asked for. It never banners, and it leaves the
                // dedupe map alone so a later real result is still announced.
                baseline.activeChatIDs.remove(chatID)
                withdrawDelivered(chatID: chatID, origin: origin)
                return
            }
            // Before the snapshot the client is still catching up. Those
            // events are not a fresh result and must never become a banner.
            guard baseline.snapshotReceived else { return }
            baseline.activeChatIDs.remove(chatID)
            announce(
                chatID: chatID,
                eventID: eventID, title: title,
                snippet: snippet,
                workspace: workspace,
                origin: origin
            )

        case .chatRead(let chatID):
            // The chat was read on some device, so its banner is stale.
            // Withdrawing is idempotent and announces nothing, so it does not
            // wait for the snapshot. The remembered result is kept: a replay
            // of the same result must not bring the banner back.
            withdrawDelivered(chatID: chatID, origin: origin)

        case .serverHealthAlert(let eventID, let title, let body):
            // Health alerts follow the same snapshot baseline as results: an
            // event before the baseline is not a fresh live incident. They
            // never alter chat read state, delivered chat banners, or the
            // chat dedupe map.
            guard baseline.snapshotReceived, state == .on else { return }
            announceServerHealthAlert(eventID: eventID, title: title, body: body, origin: origin)

        case .tasksChanged, .ignored:
            break
        }
    }

    private func announceServerHealthAlert(eventID: String, title: String, body: String, origin: Origin) {
        guard state == .on,
              let clean = ServerHealthAlertRules.payload(eventID: eventID, title: title, body: body),
              healthAlertDedup.claim(origin: origin.canonicalKey, eventID: clean.eventID) else { return }
        let target = ServerHealthAlertTarget(eventID: clean.eventID, origin: origin.canonicalKey)
        permission.deliverServerHealth(ServerHealthNotificationMessage(
            identifier: Self.serverHealthNotificationIdentifier(origin: origin.canonicalKey, eventID: clean.eventID),
            title: clean.title,
            body: clean.body,
            target: target
        ))
    }

    private func withdrawDelivered(chatID: String, origin: Origin) {
        guard ChatLink.isValidChatID(chatID) else { return }
        permission.removeDelivered(identifier: Self.notificationIdentifier(
            origin: origin.canonicalKey,
            chatID: chatID
        ))
    }

    private func announce(
        chatID: String,
        eventID: String?,
        title: String,
        snippet: String,
        workspace: String,
        origin: Origin
    ) {
        guard ChatLink.isValidChatID(chatID) else { return }

        let key = Self.resultKey(origin: origin, chatID: chatID)
        let fingerprint = eventID ?? (title + "\u{1F}" + snippet)
        guard lastResultFingerprint[key] != fingerprint else { return }
        rememberResult(key: key, fingerprint: fingerprint)

        let cleanTitle = MenuTextSanitizer.sanitize(title, limit: 110, fallback: "Ciaobot")
        let cleanBody = MenuTextSanitizer.sanitize(snippet, limit: 240, fallback: tr("Your chat finished."))
        // The server only sends a workspace when it serves more than one, so a
        // subtitle that arrives is always worth showing. It is cleaned exactly
        // like a menu label: untrusted text cannot forge a line in a banner.
        let cleanSubtitle = MenuTextSanitizer.sanitize(workspace, limit: 48, fallback: "")
        let target = ChatNotificationTarget(eventID: eventID, chatID: chatID, origin: origin.canonicalKey)
        permission.deliver(ChatNotificationMessage(
            identifier: Self.notificationIdentifier(origin: origin.canonicalKey, chatID: chatID),
            title: cleanTitle,
            subtitle: cleanSubtitle,
            body: cleanBody,
            target: target
        ))
    }

    private func rememberResult(key: String, fingerprint: String) {
        lastResultFingerprint[key] = fingerprint
        resultFingerprintOrder.removeAll { $0 == key }
        resultFingerprintOrder.append(key)
        while resultFingerprintOrder.count > Self.maximumRememberedResults {
            let evicted = resultFingerprintOrder.removeFirst()
            lastResultFingerprint.removeValue(forKey: evicted)
        }
    }

    private func forgetRememberedResult(origin: Origin, chatID: String) {
        let key = Self.resultKey(origin: origin, chatID: chatID)
        lastResultFingerprint.removeValue(forKey: key)
        resultFingerprintOrder.removeAll { $0 == key }
    }

    private func clearRememberedResults() {
        lastResultFingerprint = [:]
        resultFingerprintOrder = []
    }

    private static func resultKey(origin: Origin, chatID: String) -> String {
        origin.canonicalKey + "\u{0}" + chatID
    }

    private func streamClosed(_ reason: EventStreamCloseReason, origin: Origin, generation: Int) {
        guard isCurrent(generation: generation, origin: origin) else { return }
        cancelRetry()
        connection = nil
        foreground = EventBaseline()
        self.generation += 1
        let outcome = Self.closeOutcome(reason)
        streamStatus = outcome.status
        if outcome.retries { scheduleRetry() }
    }

    /// What a close means, for every stream. Only a transport-level close (and
    /// a refused handshake, which a completed sign-in can heal) retries on the
    /// bounded backoff; the rest would only recreate the same failure.
    static func closeOutcome(_ reason: EventStreamCloseReason) -> (status: ChatNotificationStreamStatus, retries: Bool) {
        switch reason {
        case .unauthorized:
            // The socket's authenticated handshake was refused. The next safe
            // step is a sign-in, not a generic "reconnecting" claim. Retry
            // after the backoff so a completed web sign-in can heal it.
            return (.waitingForAuthentication, true)
        case .forbiddenOrigin:
            // The server rejected the exact Origin this client supplied.
            // Retrying the same handshake would not change that.
            return (.originRejected, false)
        case .redirected:
            // The client refused the redirect and did not send the cookie to
            // the new target. Do not hide that behind "reconnecting".
            return (.redirected, false)
        case .authenticationRefused:
            // A non-server-trust TLS/proxy/client-auth challenge was refused.
            return (.authenticationRefused, false)
        case .invalidMessage:
            // The server sent a payload this client cannot decode. A tight
            // retry loop would only recreate the same failure.
            return (.protocolError, false)
        case .ended, .failed:
            // A transport-level close can heal on its own, so it is the only
            // family that keeps the bounded automatic reconnect.
            return (.retrying, true)
        }
    }

    private func isCurrent(generation: Int, origin: Origin) -> Bool {
        started
            && state == .on
            && generation == self.generation
            && status.isConnected
            && status.currentOrigin?.canonicalKey == origin.canonicalKey
    }

    private func scheduleRetry() {
        guard started, state == .on, status.isConnected, connection == nil else { return }
        cancelRetry()
        let delay = Self.retryDelays[min(retryAttempt, Self.retryDelays.count - 1)]
        retryAttempt += 1
        let item = DispatchWorkItem { [weak self] in
            guard let self, self.started, self.state == .on else { return }
            self.retryWorkItem = nil
            self.connectIfPossible()
        }
        retryWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
    }

    private func cancelRetry() {
        retryWorkItem?.cancel()
        retryWorkItem = nil
    }

    private func resetStream() {
        generation += 1
        connection?.cancel()
        connection = nil
        foreground = EventBaseline()
        streamStatus = .notConnected
    }

    /// A notification click is only a navigation request. It is refused unless
    /// the target itself is a valid canonical origin and safe chat id. If the
    /// app is already connected to that origin it opens at once. Otherwise the
    /// target is retained for the next connection to the exact same origin: a
    /// banner from a saved host or from This Mac asks the window to switch to
    /// that server (the same request as its Servers row), and any other origin
    /// waits for the user to connect it. It never signs in by itself or accepts
    /// a server-supplied destination.
    private func handleActivation(_ target: ChatNotificationTarget) {
        guard Self.isValidTarget(target) else { return }
        presentWindow()
        pendingServerHealthTarget = nil
        cancelServerHealthOpenRetry()
        pendingColdLaunchTarget = target
        openPendingTargetIfPossible()
        guard pendingColdLaunchTarget == target,
              status.currentOrigin?.canonicalKey != target.origin,
              let origin = Origin(target.origin),
              let request = background?.switchRequest(for: origin) else { return }
        switchServer?(request)
    }

    private func openPendingTargetIfPossible() {
        guard let target = pendingColdLaunchTarget,
              status.isConnected,
              let origin = status.currentOrigin,
              origin.canonicalKey == target.origin,
              ChatLink.isValidChatID(target.chatID) else { return }
        pendingColdLaunchTarget = nil
        _ = openChat(target.chatID)
    }

    private static func isValidTarget(_ target: ChatNotificationTarget) -> Bool {
        guard let origin = Origin(target.origin),
              origin.canonicalKey == target.origin,
              ChatLink.isValidChatID(target.chatID),
              ChatLink.url(origin: origin, chatID: target.chatID) != nil else {
            return false
        }
        return true
    }

    /// A health-alert click is only a navigation request to the fixed
    /// `/settings/advanced` page on the alert's exact canonical origin. It
    /// presents the window and, like a chat click, asks a background server
    /// to switch; it never autoconnects or sends a credential by itself.
    private func handleServerHealthActivation(_ target: ServerHealthAlertTarget) {
        guard target.isValid, let origin = Origin(target.origin) else { return }
        presentWindow()
        pendingColdLaunchTarget = nil
        cancelServerHealthOpenRetry()
        serverHealthOpenAttempts = 0
        pendingServerHealthTarget = target
        openPendingServerHealthIfPossible()
        guard pendingServerHealthTarget == target,
              status.currentOrigin?.canonicalKey != target.origin,
              let request = background?.switchRequest(for: origin) else { return }
        switchServer?(request)
    }

    private func openPendingServerHealthIfPossible() {
        guard let target = pendingServerHealthTarget,
              target.isValid,
              let origin = Origin(target.origin),
              status.isConnected,
              let current = status.currentOrigin,
              current.canonicalKey == origin.canonicalKey else { return }
        let opened = openServerSettings?(origin) ?? status.openAdvancedSettings(for: origin)
        if opened {
            pendingServerHealthTarget = nil
            cancelServerHealthOpenRetry()
        } else {
            scheduleServerHealthOpenRetry()
        }
    }

    private func scheduleServerHealthOpenRetry() {
        guard started, pendingServerHealthTarget != nil,
              serverHealthOpenRetry == nil,
              serverHealthOpenAttempts < Self.serverHealthOpenMaximumAttempts else { return }
        serverHealthOpenAttempts += 1
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.serverHealthOpenRetry = nil
            self.openPendingServerHealthIfPossible()
        }
        serverHealthOpenRetry = item
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.serverHealthOpenRetryDelay, execute: item)
    }

    private func cancelServerHealthOpenRetry() {
        serverHealthOpenRetry?.cancel()
        serverHealthOpenRetry = nil
    }

    /// Stable per chat and origin. Two servers cannot overwrite each other's
    /// notification for a chat id that happens to be the same.
    static func notificationIdentifier(origin: String, chatID: String) -> String {
        var hash: UInt64 = 14_695_981_039_346_656_037
        for byte in (origin + "\u{0}" + chatID).utf8 {
            hash ^= UInt64(byte)
            hash = hash &* 1_099_511_628_211
        }
        return "ciaobot-chat-\(String(hash, radix: 16))"
    }

    /// Stable per origin and incident. Two servers cannot overwrite each
    /// other's health alert, and health alerts never share an identifier with
    /// a chat banner.
    static func serverHealthNotificationIdentifier(origin: String, eventID: String) -> String {
        var hash: UInt64 = 14_695_981_039_346_656_037
        for byte in (origin + "\u{0}" + "server-health" + "\u{0}" + eventID).utf8 {
            hash ^= UInt64(byte)
            hash = hash &* 1_099_511_628_211
        }
        return "ciaobot-server-health-\(String(hash, radix: 16))"
    }
}

// MARK: - Background servers

/// One background server's `/ws/events` stream: its own generation, snapshot
/// baseline and retry backoff, exactly like the connected server's.
@MainActor
final class BackgroundEventStream {
    let source: BackgroundNotificationSource
    var connection: EventStreamConnection?
    var generation = 0
    var baseline = ChatNotificationController.EventBaseline()
    var retryWorkItem: DispatchWorkItem?
    var retryAttempt = 0
    var status: ChatNotificationStreamStatus = .notConnected

    init(source: BackgroundNotificationSource) {
        self.source = source
    }
}

extension ChatNotificationController {
    /// Each background stream's status, by canonical origin. Internal for tests
    /// and diagnostics; the tray's notification row describes only the
    /// connected server (`streamStatus`).
    var backgroundStreamStatuses: [String: ChatNotificationStreamStatus] {
        backgroundStreams.mapValues(\.status)
    }

    /// Opens one stream per background source and closes every stream whose
    /// source left the set (a forgotten host, the window moving onto it, an
    /// engine that stopped or restarted with a new identity). With
    /// notifications off, or the controller stopped, the set is empty.
    func reconcileBackgroundStreams() {
        var wanted: [String: BackgroundNotificationSource] = [:]
        if started, state == .on, let background {
            for source in background.sources(excluding: status.currentOrigin) {
                wanted[source.origin.canonicalKey] = source
            }
        }
        for (key, stream) in backgroundStreams where wanted[key] != stream.source {
            closeBackground(stream)
            backgroundStreams.removeValue(forKey: key)
        }
        for (key, source) in wanted where backgroundStreams[key] == nil {
            let stream = BackgroundEventStream(source: source)
            backgroundStreams[key] = stream
            connectBackground(stream)
        }
    }

    func closeBackgroundStreams() {
        for stream in backgroundStreams.values { closeBackground(stream) }
        backgroundStreams.removeAll()
    }

    /// A menu open re-reads a signed-out source once, so a sign-in made
    /// elsewhere is picked up without polling the stores.
    func retryIdleBackgroundStreams() {
        reconcileBackgroundStreams()
        for stream in backgroundStreams.values
        where stream.connection == nil && stream.retryWorkItem == nil && stream.status == .waitingForAuthentication {
            connectBackground(stream)
        }
    }

    private func isLive(_ stream: BackgroundEventStream, generation: Int? = nil) -> Bool {
        started
            && state == .on
            && backgroundStreams[stream.source.origin.canonicalKey] === stream
            && (generation == nil || stream.generation == generation)
    }

    private func closeBackground(_ stream: BackgroundEventStream) {
        stream.generation += 1
        stream.retryWorkItem?.cancel()
        stream.retryWorkItem = nil
        stream.connection?.cancel()
        stream.connection = nil
        stream.baseline = EventBaseline()
        stream.status = .notConnected
    }

    /// Authenticates only from the source's own persistent sign-in store. A
    /// source without one, or without a session cookie in it, stays idle: no
    /// unauthenticated handshake is ever sent.
    private func connectBackground(_ stream: BackgroundEventStream) {
        guard isLive(stream), stream.connection == nil, let background,
              let url = EventStreamEndpoint.url(origin: stream.source.origin) else { return }
        stream.retryWorkItem?.cancel()
        stream.retryWorkItem = nil
        stream.generation += 1
        let generation = stream.generation
        stream.baseline = EventBaseline()
        stream.status = .connecting
        background.readCookies(for: stream.source, url: url) { [weak self, weak stream] cookies in
            Task { @MainActor in
                guard let self, let stream, self.isLive(stream, generation: generation) else { return }
                guard let cookies,
                      let cookieHeader = EventStreamEndpoint.cookieHeader(for: url, cookies: cookies, now: self.now()) else {
                    stream.status = .waitingForAuthentication
                    return
                }
                self.openBackground(stream, cookieHeader: cookieHeader, generation: generation)
            }
        }
    }

    private func openBackground(_ stream: BackgroundEventStream, cookieHeader: String, generation: Int) {
        let origin = stream.source.origin
        let opened = transport.open(
            origin: origin,
            tlsIdentity: stream.source.tlsIdentity,
            cookieHeader: cookieHeader,
            onEvent: { [weak self, weak stream] event in
                guard let self, let stream else { return }
                self.receiveBackground(event, stream: stream, generation: generation)
            },
            onClose: { [weak self, weak stream] reason in
                guard let self, let stream else { return }
                self.backgroundClosed(reason, stream: stream, generation: generation)
            }
        )
        guard isLive(stream, generation: generation) else {
            opened?.cancel()
            return
        }
        stream.connection = opened
        if opened == nil {
            stream.status = .retrying
            scheduleBackgroundRetry(stream)
        } else {
            stream.status = .connecting
        }
    }

    /// The same rules as the connected server's stream. A background result
    /// always banners: the window does not show that origin, so no page toast
    /// can stand in for it.
    private func receiveBackground(_ event: ChatEvent, stream: BackgroundEventStream, generation: Int) {
        guard isLive(stream, generation: generation) else { return }
        if case .snapshot = event {
            stream.status = .ready
            stream.retryAttempt = 0
            stream.retryWorkItem?.cancel()
            stream.retryWorkItem = nil
        }
        apply(event, origin: stream.source.origin, baseline: &stream.baseline)
    }

    private func backgroundClosed(_ reason: EventStreamCloseReason, stream: BackgroundEventStream, generation: Int) {
        guard isLive(stream, generation: generation) else { return }
        stream.retryWorkItem?.cancel()
        stream.retryWorkItem = nil
        stream.connection = nil
        stream.baseline = EventBaseline()
        stream.generation += 1
        let outcome = Self.closeOutcome(reason)
        stream.status = outcome.status
        if outcome.retries { scheduleBackgroundRetry(stream) }
    }

    private func scheduleBackgroundRetry(_ stream: BackgroundEventStream) {
        guard isLive(stream), stream.connection == nil else { return }
        stream.retryWorkItem?.cancel()
        let delay = Self.retryDelays[min(stream.retryAttempt, Self.retryDelays.count - 1)]
        stream.retryAttempt += 1
        let item = DispatchWorkItem { [weak self, weak stream] in
            guard let self, let stream, self.isLive(stream) else { return }
            stream.retryWorkItem = nil
            self.connectBackground(stream)
        }
        stream.retryWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
    }
}
