import CiaobotWidgetData
import AppKit
import Combine

/// The menu-bar item surface the controller needs. Tests use a double so they
/// never add an icon to the operator's real menu bar.
@MainActor
protocol MenuBarStatusItem: AnyObject {
    var title: String? { get set }
    var image: NSImage? { get set }
    var toolTip: String? { get set }
    var menu: NSMenu? { get set }
    var isVisible: Bool { get set }
    func remove()
}

protocol StatusItemFactory {
    @MainActor func makeStatusItem(length: CGFloat) -> MenuBarStatusItem
}

@MainActor
private final class SystemMenuBarStatusItem: MenuBarStatusItem {
    private let item: NSStatusItem

    init(_ item: NSStatusItem) {
        self.item = item
        // Keep the face on the left and the attention count on the right. The
        // status item is variable length so the digits are never clipped.
        item.button?.imagePosition = .imageLeading
    }

    var title: String? {
        get { item.button?.title }
        set { item.button?.title = newValue ?? "" }
    }

    var image: NSImage? {
        get { item.button?.image }
        set { item.button?.image = newValue }
    }

    var toolTip: String? {
        get { item.button?.toolTip }
        set { item.button?.toolTip = newValue }
    }

    var menu: NSMenu? {
        get { item.menu }
        set { item.menu = newValue }
    }

    var isVisible: Bool {
        get { item.isVisible }
        set { item.isVisible = newValue }
    }

    func remove() {
        NSStatusBar.system.removeStatusItem(item)
    }
}

struct SystemStatusItemFactory: StatusItemFactory {
    func makeStatusItem(length: CGFloat) -> MenuBarStatusItem {
        SystemMenuBarStatusItem(NSStatusBar.system.statusItem(withLength: length))
    }
}

/// The lifecycle surface `AppDelegate` needs, so launch can be tested without
/// creating a real status item.
@MainActor
protocol MenuBarControlling: AnyObject {
    func start()
    func stop()
    /// Shows the fixed stopping line while the quit path stops the engine;
    /// connection and chat updates keep it until the item is stopped.
    func setQuittingTitle()
    /// The engine mode changed in this session; the rows that only make sense
    /// with an app-owned engine follow it.
    func setLocalEngineMode(_ local: Bool)
}

typealias MenuTextSanitizer = NativeDisplayText

/// A deliberately small status item: the connection fact, an attention badge,
/// a truthful chat list from the selected server, Open, a restart row when the
/// local engine is stopped, a Settings link or native recovery submenu, and
/// Quit. The quit item sends this app through its own confirmation and stops
/// the app-owned engine with it; it never invents chats, counts, or lifecycle
/// state beyond what the supervisor reports.
@MainActor
final class MenuBarController: NSObject, MenuBarControlling, NSMenuDelegate {
    /// While the menu is actually open, re-read the feed on this cadence so a
    /// menu left open tracks the web app. It never runs while the menu is
    /// closed; the chat list's base poll covers that.
    static let menuRefreshInterval: TimeInterval = 5
    static var openTitle: String { tr("Open Ciaobot") }
    static var newChatTitle: String { tr("New Chat…") }
    static var quitTitle: String { tr("Quit Ciaobot") }
    /// Shown while the quit path stops the engine (S6): quitting ends this
    /// app's own engine, and the tray says so instead of the connection line.
    static var stoppingTitle: String { tr("Stopping Ciaobot…") }
    /// The recovery row for a local engine that is not running (S6).
    static var engineStoppedRowTitle: String { tr("Ciaobot engine stopped — Restart") }
    static var disconnectedTitle: String { tr("Not connected") }
    static func connectedTitle(_ server: String) -> String { tr("Connected to {server}", ["server": server]) }
    static let toolTip = "Ciaobot"
    static var loadingChatsTitle: String { tr("Loading chats…") }
    static var noChatsTitle: String { tr("No open chats") }
    static var noRelevantChatsTitle: String { tr("No unread or needs-you chats") }
    static var notSignedInTitle: String { tr("Sign in to see chats") }
    static var chatsUnavailableTitle: String { tr("Chat list unavailable") }
    static var noAttentionTitle: String { tr("No chats need attention") }
    static var notificationsOffTitle: String { tr("Turn On Chat Notifications…") }
    static var notificationsOnTitle: String { tr("Chat Notifications On") }
    static var settingsTitle: String { tr("Settings") }
    static var notificationsWaitingTitle: String { tr("Notifications on — connect to a server") }
    static var notificationsSignInTitle: String { tr("Notifications on — sign in to receive") }
    static var notificationsConnectingTitle: String { tr("Notifications on — connecting…") }
    static var notificationsRetryingTitle: String { tr("Notifications on — reconnecting…") }
    static var notificationsAuthenticationRefusedTitle: String { tr("Notifications on — server refused app authentication") }
    static var notificationsOriginRejectedTitle: String { tr("Notifications on — server rejected this app's origin") }
    static var notificationsRedirectedTitle: String { tr("Notifications on — event stream redirected; not followed") }
    static var notificationsProtocolErrorTitle: String { tr("Notifications on — unexpected server event") }
    static var notificationsBlockedTitle: String { tr("Notifications blocked by macOS — Open Settings…") }
    static var notificationsDeliveryOffTitle: String { tr("Notifications allowed but turned off in macOS — Open Settings…") }
    static var notificationsUnbundledTitle: String { tr("Notifications unavailable — bare executable; use Ciaobot.app") }
    static var notificationsPermissionRequestFailedTitle: String { tr("Notifications unavailable — registration failed; use signed Ciaobot.app") }
    static var notificationsUnknownAuthorizationTitle: String { tr("Notifications unavailable — unknown macOS permission state") }
    static var signInForNotificationsTitle: String { tr("Open Ciaobot to Sign In…") }
    static var connectForNotificationsTitle: String { tr("Connect in Ciaobot…") }
    static var checkServerForNotificationsTitle: String { tr("Open Ciaobot to Check the Server…") }
    static var loginItemTitle: String { tr("Start at Login") }
    static var showInMenuBarTitle: String { tr("Show in Menu Bar") }
    static let hideMenuBarKey = "CiaobotHideMenuBarIcon"
    static var loginItemApprovalTitle: String { tr("Start at Login — Approval Needed…") }
    static var loginItemUnavailableTitle: String { tr("Start at Login Unavailable") }
    static var loginItemFailedTitle: String { tr("Start at Login Failed") }
    static var loginItemRemoveFailedTitle: String { tr("Start at Login — Stop Failed") }
    static var hideDockIconTitle: String { tr("Hide Dock Icon") }
    static var newChatShortcutTitle: String { tr("New Chat Shortcut") }
    static var newChatShortcutUnavailableTitle: String { tr("New Chat Shortcut — Unavailable") }
    static var newChatShortcutTakenToolTip: String { tr("macOS refused this shortcut; another app has registered it.") }
    static var changeHostTitle: String { tr("Change Connected Host…") }
    /// The top-level Servers section, shown only with more than one choice.
    static var serversTitle: String { tr("Servers") }
    static var thisMacTitle: String { ServerSwitchChoices.thisMacLabel }
    static var updatesUnavailableTitle: String { tr("Updates unavailable") }
    static var checkForUpdatesTitle: String { tr("Check for Updates…") }
    /// Says what an install does. The bundled engine is drained first, so the
    /// install waits for idle chats; then the app and its engine restart together.
    static var checkForUpdatesToolTip: String { tr("Download and install a verified Ciaobot update. Ciaobot waits until no chat is working, then restarts the app and its engine together.") }
    static var automaticInstallTitle: String { tr("Install Updates Automatically") }
    static var automaticInstallToolTip: String { tr("Downloads verified updates in the background and installs them when no chat is working.") }
    /// A visible label if the bundled template is missing. It is not a status
    /// claim and the item still carries the same limited menu.
    static let fallbackTitle = "C"

    private let status: AppSessionStatus
    private let statusItemFactory: StatusItemFactory
    private let sourceImage: NSImage?
    private let openWindow: () -> Void
    private let openSettings: (() -> Void)?
    private let settingsReady: () -> Bool
    private let keepAwake: KeepAwake?
    private let quit: () -> Void
    /// Opens the New Chat panel; always a show, never a toggle.
    private let newChatHandler: (() -> Void)?
    /// The global New Chat shortcut choice; nil on an addressed test launch.
    private let newChatShortcutControl: NewChatShortcutControlling?
    private let chatList: ChatListProviding?
    /// The Dock badge reads the same snapshot as the status-bar badge; it is
    /// optional so a test never touches the real Dock tile.
    private let dockBadge: DockBadgeApplying?
    private let openChatHandler: ((String) -> Bool)?
    private let chatUnavailableHandler: (String) -> Void
    private let notifications: NotificationMenuProviding?
    private let activity: ChatActivityProviding?
    private let loginItem: LoginItemControlling?
    private let dockIcon: DockIconControlling?
    private let menuBarDefaults: UserDefaults?
    let deviceSettingsChanges = PassthroughSubject<Void, Never>()
    private let systemSettings: SystemSettingsOpening?
    /// How a diagnostic Start at Login row explains itself. Tests inject a
    /// recorder so no test shows a modal alert.
    private let loginItemExplanation: (LoginItemUnavailability) -> Void
    private let changeHost: (() -> Void)?
    /// The app-owned engine (S6): it drives the restart row, whichever server
    /// the window shows.
    private let engineSupervisor: EngineSupervisor?
    /// Whether This Mac's engine should run (`ThisMacEngine.isEnabled`): the
    /// restart row follows the engine, not the window's server.
    private let thisMacEnabled: () -> Bool
    /// True while the window shows This Mac: the change-server row leaves it
    /// itself, so it works without a connection.
    private var localEngineMode: Bool
    /// The saved hosts that feed the Servers rows. Read when the menu is built,
    /// never fetched or probed.
    private let hosts: HostListStoring?
    /// This Mac can run the bundled engine (arm64 and a usable engine), the same
    /// predicate the connection screen uses to offer **Use Ciaobot on This Mac**.
    private let localEngineAvailable: Bool
    /// The bundled engine's own loopback ports, read when the menu is built.
    private let ownPorts: () -> Set<Int>
    /// Hands a Servers row's request to the connection screen.
    private let serverSwitch: ((ServerSwitchRequest) -> Void)?
    private let widgetFeed: WidgetFeed?
    private let updates: ClientUpdateControlling?
    private let now: () -> Date
    /// Draws the working grid. Injected so a test records the chase frames
    /// without asking AppKit to draw.
    private let glyphRenderer: MenuGlyphRendering
    /// Read at build time and on each frame; an injected value keeps tests away
    /// from `NSWorkspace`.
    private let reduceMotion: () -> Bool
    /// Only running while the menu is open. A closed menu must run neither.
    private let glyphTicker: MenuTicking
    private let menuRefreshTicker: MenuTicking
    /// The menu-bar mark's working loop (C → ring → C). Its frames, ticker and
    /// monotonic clock are injected so a test drives it by hand.
    private let markImages: TrayMarkImageProviding
    private let markTicker: MenuTicking
    private let uptime: () -> TimeInterval
    /// Present while the status item shows the bundled mark; a missing mark
    /// leaves the text fallback, which does not animate.
    private var markAnimator: TrayMarkAnimator?
    private var reduceMotionObserver: NSObjectProtocol?
    private var subscription: AnyCancellable?
    private var languageSubscription: AnyCancellable?
    private var chatStateSubscription: AnyCancellable?
    private var activityStateSubscription: AnyCancellable?
    private var notificationStateSubscription: AnyCancellable?
    private var notificationStreamSubscription: AnyCancellable?
    /// Rebuilds the menu when the local engine's state changes, so the restart
    /// row appears with the failure and goes when the engine starts again.
    private var engineStateSubscription: AnyCancellable?
    /// Whether the tray shows the fixed stopping line while the quit path
    /// stops the engine.
    private var quitting = false
    private var statusEntry: NSMenuItem?
    private var menuIsOpen = false
    private var needsChatRebuild = false
    /// The chat rows actually built into the menu. The 5 s menu-open tick
    /// rebuilds only their elapsed labels, never the menu structure or the
    /// network.
    private var chatRowItems: [(item: NSMenuItem, chat: MenubarChat)] = []
    /// The rows whose glyph is the animated working grid.
    private var animatedRows: [NSMenuItem] = []
    /// The instant the current open menu started its animation clock.
    private var menuOpenedAt: Date?
    /// The origin whose attention count the current badge came from. It lets a
    /// connection sink that re-reports the same origin keep the number, while a
    /// genuine origin switch clears it before the deferred rebuild.
    private var badgeOrigin: String?

    private(set) var statusItem: MenuBarStatusItem?
    private(set) var menu: NSMenu?

    init(
        status: AppSessionStatus,
        statusItemFactory: StatusItemFactory = SystemStatusItemFactory(),
        image: NSImage? = AppAssets.menuBarImage,
        openWindow: @escaping () -> Void,
        quit: @escaping () -> Void,
        newChat: (() -> Void)? = nil,
        newChatShortcut: NewChatShortcutControlling? = nil,
        chatList: ChatListProviding? = nil,
        dockBadge: DockBadgeApplying? = nil,
        openChat: ((String) -> Bool)? = nil,
        chatUnavailable: ((String) -> Void)? = nil,
        notifications: NotificationMenuProviding? = nil,
        activity: ChatActivityProviding? = nil,
        loginItem: LoginItemControlling? = nil,
        dockIcon: DockIconControlling? = nil,
        menuBarDefaults: UserDefaults? = nil,
        systemSettings: SystemSettingsOpening? = nil,
        loginItemExplanation: ((LoginItemUnavailability) -> Void)? = nil,
        changeHost: (() -> Void)? = nil,
        updates: ClientUpdateControlling? = nil,
        // Local-mode surfaces (S6). Nil/external keeps the external tray as it
        // was: no restart row, and the change-server row only when connected.
        engineSupervisor: EngineSupervisor? = nil,
        thisMacEnabled: @escaping () -> Bool = { false },
        localEngineMode: Bool = false,
        hosts: HostListStoring? = nil,
        localEngineAvailable: Bool = false,
        ownPorts: @escaping () -> Set<Int> = { [] },
        serverSwitch: ((ServerSwitchRequest) -> Void)? = nil,
        widgetFeed: WidgetFeed? = nil,
        keepAwake: KeepAwake? = nil,
        settingsReady: @escaping () -> Bool = { true },
        openSettings: (() -> Void)? = nil,
        now: @escaping () -> Date = Date.init,
        reduceMotion: @escaping () -> Bool = {
            NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        },
        glyphRenderer: MenuGlyphRendering = WorkingGlyphRenderer(),
        glyphTicker: MenuTicking = RunLoopMenuTicker(),
        menuRefreshTicker: MenuTicking = RunLoopMenuTicker(),
        markImages: TrayMarkImageProviding = TrayMarkImageCache(),
        markTicker: MenuTicking = RunLoopMenuTicker(),
        uptime: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
    ) {
        self.status = status
        self.statusItemFactory = statusItemFactory
        self.sourceImage = image
        self.openWindow = openWindow
        self.openSettings = openSettings
        self.settingsReady = settingsReady
        self.keepAwake = keepAwake
        self.quit = quit
        self.newChatHandler = newChat
        self.newChatShortcutControl = newChatShortcut
        self.chatList = chatList
        self.dockBadge = dockBadge
        self.openChatHandler = openChat
        self.chatUnavailableHandler = chatUnavailable ?? Self.presentChatUnavailable
        self.notifications = notifications
        self.activity = activity
        self.loginItem = loginItem
        self.dockIcon = dockIcon
        self.menuBarDefaults = menuBarDefaults
        self.systemSettings = systemSettings
        self.loginItemExplanation = loginItemExplanation ?? Self.presentLoginItemUnavailable
        self.changeHost = changeHost
        self.engineSupervisor = engineSupervisor
        self.thisMacEnabled = thisMacEnabled
        self.localEngineMode = localEngineMode
        self.hosts = hosts
        self.localEngineAvailable = localEngineAvailable
        self.ownPorts = ownPorts
        self.serverSwitch = serverSwitch
        self.widgetFeed = widgetFeed
        self.updates = updates
        self.now = now
        self.reduceMotion = reduceMotion
        self.glyphRenderer = glyphRenderer
        self.glyphTicker = glyphTicker
        self.menuRefreshTicker = menuRefreshTicker
        self.markImages = markImages
        self.markTicker = markTicker
        self.uptime = uptime
        super.init()
    }

    /// A chat can stop being openable between building the menu and clicking
    /// it (a disconnect/switch race). Never leave that click silent.
    private static func presentChatUnavailable(_ chatID: String) {
        let alert = NSAlert()
        alert.messageText = tr("Could not open the chat")
        alert.informativeText = tr("Ciaobot is not ready to open that chat. Reconnect if the server changed, then try again.")
        alert.alertStyle = .warning
        alert.addButton(withTitle: tr("OK"))
        alert.runModal()
    }

    func start() {
        guard statusItem == nil else { return }

        let item = statusItemFactory.makeStatusItem(length: NSStatusItem.variableLength)
        if let sourceImage, let template = sourceImage.copy() as? NSImage {
            // The mark is black-plus-alpha. Marking it as a template is what
            // makes macOS draw it in the correct light/dark menu-bar tint.
            template.isTemplate = true
            template.size = AppAssets.menuBarImagePointSize
            item.image = template
            item.title = ""
            markAnimator = TrayMarkAnimator(
                idleImage: template,
                images: markImages,
                ticker: markTicker,
                clock: uptime,
                reduceMotion: reduceMotion,
                apply: { [weak item] image in item?.image = image }
            )
            // Reduce Motion can change while the app runs; the mark follows it.
            reduceMotionObserver = NSWorkspace.shared.notificationCenter.addObserver(
                forName: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated { self?.markAnimator?.reduceMotionChanged() }
            }
        } else {
            item.image = nil
            item.title = Self.fallbackTitle
        }
        item.toolTip = Self.toolTip

        let menu = NSMenu()
        // The menu is entirely app-managed: keep explicit enabled state
        // instead of letting AppKit re-validate every row.
        menu.autoenablesItems = false
        menu.delegate = self
        item.menu = menu
        item.isVisible = showInMenuBar ?? true

        statusItem = item
        self.menu = menu
        rebuildMenu()

        subscription = status.$connection.sink { [weak self] connection in
            self?.statusChanged(connection)
        }
        languageSubscription = NotificationCenter.default.publisher(for: NativeLanguage.changed).sink { [weak self] _ in
            self?.languageChanged()
        }
        chatStateSubscription = chatList?.statePublisher.sink { [weak self] _ in
            // `@Published` sends before the new value is stored. Rebuild on the
            // next main-loop turn so the menu and tooltip read the settled
            // state instead of the previous snapshot.
            DispatchQueue.main.async { self?.chatStateChanged() }
        }
        activityStateSubscription = activity?.statePublisher.sink { [weak self] _ in
            // `@Published` sends before the new value is stored. Rebuild on the
            // next main-loop turn so the row reads the settled state.
            DispatchQueue.main.async { self?.chatStateChanged() }
        }
        notificationStateSubscription = notifications?.statePublisher.sink { [weak self] _ in
            // `@Published` sends before the new value is stored. Rebuild on the
            // next main-loop turn so the row reads the settled state.
            DispatchQueue.main.async { self?.chatStateChanged() }
        }
        notificationStreamSubscription = notifications?.streamStatusPublisher.sink { [weak self] _ in
            DispatchQueue.main.async { self?.chatStateChanged() }
        }
        engineStateSubscription = engineSupervisor?.$state.sink { [weak self] _ in
            // Same settlement rule as every `@Published` rebuild above.
            DispatchQueue.main.async { self?.chatStateChanged() }
        }
        chatList?.start()
        activity?.start()
        updateToolTip()
        updateWorkingMark()
    }

    func stop() {
        keepAwake?.stop()
        stopMenuTickers()
        markAnimator?.stop()
        markAnimator = nil
        if let reduceMotionObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(reduceMotionObserver)
        }
        reduceMotionObserver = nil
        engineStateSubscription?.cancel()
        engineStateSubscription = nil
        notificationStreamSubscription?.cancel()
        notificationStreamSubscription = nil
        notificationStateSubscription?.cancel()
        notificationStateSubscription = nil
        activityStateSubscription?.cancel()
        activityStateSubscription = nil
        chatStateSubscription?.cancel()
        chatStateSubscription = nil
        chatList?.stop()
        activity?.stop()
        notifications?.stop()
        subscription?.cancel()
        subscription = nil
        languageSubscription = nil
        statusItem?.remove()
        statusItem = nil
        menu = nil
        statusEntry = nil
        menuIsOpen = false
        needsChatRebuild = false
        quitting = false
        chatRowItems.removeAll()
        animatedRows.removeAll()
        badgeOrigin = nil
    }

    /// Exposed for tests and for the menu item itself; reading it is the only
    /// way the status line is produced.
    var statusTitle: String? { statusEntry?.title }

    /// The line the tray currently shows: the quitting line while the quit
    /// path stops the engine, else the connection fact.
    var currentTitle: String? { quitting ? Self.stoppingTitle : statusTitle }

    /// The fixed stopping line, for the whole stop the quit path drives (S6).
    /// Connection and chat updates keep it until the item is stopped, so a
    /// republished connection cannot overwrite it mid-drain.
    func setLocalEngineMode(_ local: Bool) {
        guard localEngineMode != local else { return }
        localEngineMode = local
        rebuildMenu()
    }

    func setQuittingTitle() {
        quitting = true
        statusEntry?.title = Self.stoppingTitle
    }

    static func statusTitle(
        for connection: AppSessionStatus.Connection,
        localAvailable: Bool = false,
        ownPorts: Set<Int> = []
    ) -> String {
        switch connection {
        case .disconnected:
            return disconnectedTitle
        case .connected(let origin):
            if let parsed = Origin(origin), ServerSwitchChoices.isThisMac(parsed, ownPorts: ownPorts, localAvailable: localAvailable) {
                return connectedTitle(thisMacTitle)
            }
            return connectedTitle(origin)
        }
    }

    /// The endpoint's attention count, attributed to the server. The payload
    /// only covers unread and `needs_input`; Home also files failed turns, board
    /// tasks, and memory passes that this endpoint does not send. The wording
    /// therefore never claims to be a complete homepage status count.
    static func attentionTitle(_ count: Int) -> String {
        guard count > 0 else { return noAttentionTitle }
        return count == 1
            ? tr("1 chat needs attention on the server")
            : tr("{n} chats need attention on the server", ["n": count])
    }

    /// The compact status-bar badge. It is empty for a zero, negative, or
    /// unknown count, so the face never carries a number the server did not
    /// stand behind. A count is already deduplicated by the server contract
    /// and by `ChatListPayload.decode`; working chats are not added to it.
    /// It shares `DockBadgeTitle` with the Dock badge, so both surfaces apply
    /// exactly the same rule; only the empty-string spelling differs.
    static func attentionBadgeTitle(_ count: Int?) -> String {
        DockBadgeTitle.label(for: count) ?? ""
    }

    static func notificationTitle(
        for state: ChatNotificationState,
        streamStatus: ChatNotificationStreamStatus
    ) -> String {
        switch state {
        case .off:
            return notificationsOffTitle
        case .on:
            switch streamStatus {
            case .ready: return notificationsOnTitle
            case .notConnected: return notificationsWaitingTitle
            case .waitingForAuthentication: return notificationsSignInTitle
            case .connecting: return notificationsConnectingTitle
            case .retrying: return notificationsRetryingTitle
            case .authenticationRefused: return notificationsAuthenticationRefusedTitle
            case .originRejected: return notificationsOriginRejectedTitle
            case .redirected: return notificationsRedirectedTitle
            case .protocolError: return notificationsProtocolErrorTitle
            }
        case .denied:
            return notificationsBlockedTitle
        case .deliveryOff:
            return notificationsDeliveryOffTitle
        case .unavailable(let reason):
            switch reason {
            case .unbundled:
                return notificationsUnbundledTitle
            case .permissionRequestFailed:
                return notificationsPermissionRequestFailedTitle
            case .unknownAuthorization:
                return notificationsUnknownAuthorizationTitle
            }
        }
    }

    static func notificationToolTip(
        for state: ChatNotificationState,
        streamStatus: ChatNotificationStreamStatus
    ) -> String {
        switch state {
        case .off:
            return tr("Ask macOS for permission and show a banner when a chat finishes.")
        case .on:
            switch streamStatus {
            case .ready:
                return tr("Chat completion banners are on. Click the status row to turn them off on this Mac.")
            case .notConnected:
                return tr("Notifications are on. Connect to a server in the Ciaobot window to start them. The status row still turns notifications off.")
            case .waitingForAuthentication:
                return tr("Notifications are on, but the authenticated event stream needs a signed-in session. Sign in on the server in the Ciaobot window, then open this menu again. The status row still turns notifications off.")
            case .connecting:
                return tr("Notifications are on. The authenticated event stream is connecting. The status row turns them off.")
            case .retrying:
                return tr("Notifications are on. The event stream closed and is reconnecting. The status row turns them off.")
            case .authenticationRefused:
                return tr("The server refused this app's TLS, proxy, or client authentication, so no event stream is active. The client did not send another credential or retry automatically. Check the server in Ciaobot; the status row still turns notifications off.")
            case .originRejected:
                return tr("The server rejected the exact Origin this app supplied, so no event stream is active. The client did not retry automatically. Check the selected server in Ciaobot; the status row still turns notifications off.")
            case .redirected:
                return tr("The event stream redirected. The client did not follow it and did not carry the session cookie to the new target. Check the selected server in Ciaobot; the status row still turns notifications off.")
            case .protocolError:
                return tr("The server sent an event this client cannot decode. The client did not retry automatically. Check the server in Ciaobot; the status row still turns notifications off.")
            }
        case .denied:
            return tr("macOS is blocking notifications for Ciaobot. Open System Settings > Notifications, select Ciaobot, allow banners, then open this menu again. Focus must also be off; Ciaobot cannot detect Focus.")
        case .deliveryOff:
            return tr("macOS allows Ciaobot to notify you, but both its banners and its Notification Center entries are turned off, so nothing would appear. Open System Settings > Notifications, select Ciaobot, allow banners, then open this menu again. Focus must also be off; Ciaobot cannot detect Focus.")
        case .unavailable(let reason):
            switch reason {
            case .unbundled:
                return tr("This process is not a bundled .app and has no notification identity. Use the built, bundled Ciaobot.app; System Settings cannot add an identity to this process.")
            case .permissionRequestFailed(let detail):
                return tr("macOS could not register this build for notifications: {detail}. The client cannot tell from here whether the build is unsigned; use the signed Ciaobot.app. System Settings cannot add a notification identity.", ["detail": sanitizedNoticeDetail(detail)])
            case .unknownAuthorization(let detail):
                return tr("macOS returned an unrecognized notification permission state: {detail}. Open Ciaobot again; if it persists, use the signed Ciaobot.app.", ["detail": sanitizedNoticeDetail(detail)])
            }
        }
    }

    static func notificationRecoveryTitle(for streamStatus: ChatNotificationStreamStatus) -> String? {
        switch streamStatus {
        case .notConnected:
            return connectForNotificationsTitle
        case .waitingForAuthentication:
            return signInForNotificationsTitle
        case .authenticationRefused, .originRejected, .redirected, .protocolError:
            return checkServerForNotificationsTitle
        case .ready, .connecting, .retrying:
            return nil
        }
    }

    static func notificationRecoveryToolTip(for streamStatus: ChatNotificationStreamStatus) -> String? {
        switch streamStatus {
        case .notConnected:
            return tr("Open Ciaobot and connect to a server. This only opens the app; it never changes the notification opt-in.")
        case .waitingForAuthentication:
            return tr("Open Ciaobot and sign in on the server. This only opens the app; it never changes the notification opt-in.")
        case .authenticationRefused, .originRejected, .redirected, .protocolError:
            return tr("Open Ciaobot to check the selected server. This only opens the app; it never follows a redirect or retries with a credential.")
        case .ready, .connecting, .retrying:
            return nil
        }
    }

    private static func sanitizedNoticeDetail(_ detail: String) -> String {
        MenuTextSanitizer.sanitize(detail, limit: 240, fallback: tr("no further detail"))
    }

    /// A Home-style row title: the server's sanitized title plus its compact
    /// relative activity unit. The row's glyph already carries the tier, so the
    /// title does not repeat the state. A missing or invalid timestamp adds no
    /// time rather than inventing "now".
    static func chatRowTitle(_ row: TrayChatRow) -> String {
        chatRowTitle(chat: row.chat, relativeTime: row.relativeTime)
    }

    static func chatRowTitle(chat: MenubarChat, relativeTime: String?) -> String {
        let title = MenuTextSanitizer.sanitize(chat.title, limit: 96, fallback: tr("Untitled chat"))
        guard let time = relativeTime else { return title }
        return "\(title) · \(time)"
    }

    private func statusChanged(_ connection: AppSessionStatus.Connection) {
        statusEntry?.title = quitting ? Self.stoppingTitle : Self.statusTitle(for: connection, localAvailable: localEngineAvailable, ownPorts: ownPorts())
        // `@Published` sends before the stored connection is updated. A genuine
        // disconnect or origin switch clears the badge from the emitted fact
        // now, so the previous origin's count cannot survive even one frame. A
        // re-report of the same origin keeps it until the deferred rebuild.
        let keepsBadge: Bool
        if case .connected(let origin) = connection {
            keepsBadge = badgeOrigin == origin
        } else {
            keepsBadge = false
        }
        if !keepsBadge { clearBadge() }
        updateToolTip()
        updateWorkingMark()
        if menuIsOpen {
            // A connection change invalidates every chat row on screen. Close
            // the tracking session so the deferred rebuild cannot leave the
            // previous origin's rows visible.
            needsChatRebuild = true
            menu?.cancelTracking()
        }
        // `@Published` sends before the stored property is updated, so the
        // definitive rebuild happens on the next main-loop turn.
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if self.menuIsOpen {
                self.needsChatRebuild = true
            } else {
                self.rebuildMenu()
            }
        }
    }

    /// Redraws the tray in the new language, and tells the page to read the
    /// native settings text it shows again.
    private func languageChanged() {
        // The state carries its explanation as text.
        if case .unavailable = loginItemState { loginItem?.refresh() }
        chatStateChanged()
        deviceSettingsChanges.send()
    }

    private func chatStateChanged() {
        updateToolTip()
        updateWorkingMark()
        updateBadge()
        if menuIsOpen {
            needsChatRebuild = true
        } else {
            rebuildMenu()
        }
    }

    /// The only source of the status-bar number and the Dock badge is the
    /// connected server's validated `attention_count`; a zero or unknown count
    /// paints no number on either surface.
    private func updateBadge() {
        guard status.isConnected,
              let origin = status.currentOrigin?.canonicalKey,
              let chatList,
              case .loaded(let snapshot) = displayState(chatList.state) else {
            clearBadge()
            return
        }
        setBadge(snapshot.attentionCount, origin: origin)
    }

    private func clearBadge() {
        badgeOrigin = nil
        applyBadge(nil)
    }

    /// One count drives both attention surfaces: the status-bar digits and the
    /// Dock tile. There is no second fetch, timer, or count.
    private func setBadge(_ attentionCount: Int?, origin: String) {
        badgeOrigin = origin
        applyBadge(attentionCount)
    }

    private func applyBadge(_ attentionCount: Int?) {
        guard let statusItem else { return }
        dockBadge?.setBadgeLabel(DockBadgeTitle.label(for: attentionCount))
        let badge = Self.attentionBadgeTitle(attentionCount)
        if statusItem.image != nil {
            statusItem.title = badge
        } else {
            // A missing artwork asset still leaves a visible mark; keep it
            // beside the count rather than letting the badge erase it.
            statusItem.title = badge.isEmpty
                ? Self.fallbackTitle
                : "\(Self.fallbackTitle) \(badge)"
        }
    }

    private func updateToolTip() {
        guard status.isConnected, let chatList else {
            statusItem?.toolTip = Self.toolTip
            return
        }
        guard case .loaded(let snapshot) = displayState(chatList.state) else {
            statusItem?.toolTip = Self.toolTip
            return
        }
        var parts: [String] = []
        if let count = snapshot.attentionCount, count > 0 {
            parts.append(Self.attentionTitle(count))
        }
        let workingCount = workingCount(snapshot, activity: activity?.state)
        if workingCount > 0 {
            parts.append(tr("{n} working", ["n": workingCount]))
        }
        statusItem?.toolTip = parts.isEmpty
            ? Self.toolTip
            : "\(Self.toolTip) — \(parts.joined(separator: ", "))"
    }

    /// The chats the tray lists as working: the tooltip's "N working" and the
    /// animated mark read this one predicate.
    private func workingCount(_ snapshot: ChatListSnapshot, activity: ChatActivityState?) -> Int {
        TrayChatList.sections(snapshot: snapshot, activity: activity, now: now())
            .flatMap(\.rows)
            .filter(\.working)
            .count
    }

    /// True while the connected server's tray list has a working chat.
    var anyChatWorking: Bool {
        guard status.isConnected else { return false }
        guard let chatList, case .loaded(let snapshot) = displayState(chatList.state) else { return false }
        return workingCount(snapshot, activity: activity?.state) > 0
    }

    /// Plays the mark's C → ring loop while something works (see `TrayMarkAnimator`).
    private func updateWorkingMark() {
        markAnimator?.setWorking(anyChatWorking)
    }

    private func rebuildMenu() {
        guard let menu else { return }
        needsChatRebuild = false
        menu.removeAllItems()
        chatRowItems.removeAll()
        animatedRows.removeAll()

        let entry = NSMenuItem(
            title: quitting ? Self.stoppingTitle : Self.statusTitle(for: status.connection, localAvailable: localEngineAvailable, ownPorts: ownPorts()),
            action: nil,
            keyEquivalent: ""
        )
        entry.isEnabled = false
        menu.addItem(entry)
        statusEntry = entry

        menu.addItem(.separator())

        // Servers sit directly under the status line: a switch is one click
        // away, and the chats below belong to the connected server only.
        if appendServerSection(to: menu) {
            menu.addItem(.separator())
        }

        var addedChatSection = false
        if status.isConnected, let chatList {
            addedChatSection = appendChatSection(
                to: menu,
                state: displayState(chatList.state),
                activityState: activity?.state
            )
        }
        if addedChatSection {
            menu.addItem(.separator())
        }

        if newChatHandler != nil {
            let item = NSMenuItem(title: Self.newChatTitle, action: #selector(startNewChat(_:)), keyEquivalent: "")
            item.target = self
            menu.addItem(item)
        }

        let open = NSMenuItem(
            title: Self.openTitle,
            action: #selector(openCiaobot(_:)),
            keyEquivalent: ""
        )
        open.target = self
        menu.addItem(open)

        if let restart = engineRestartItem() {
            menu.addItem(restart)
        }

        if status.isConnected, openSettings != nil, settingsReady() {
            menu.addItem(.separator())
            let settings = NSMenuItem(title: tr("Settings…"), action: #selector(showSettings(_:)), keyEquivalent: "")
            settings.target = self
            menu.addItem(settings)
            if changeHost != nil { menu.addItem(changeHostItem()) }
        } else if hasSettingsControls {
            // The native recovery controls must still work without a server.
            menu.addItem(.separator())
            menu.addItem(settingsItem())
        }

        menu.addItem(.separator())

        let quit = NSMenuItem(
            title: Self.quitTitle,
            action: #selector(quitCiaobot(_:)),
            keyEquivalent: ""
        )
        quit.target = self
        menu.addItem(quit)

        // The rebuilt rows and the status item read the same settled snapshot.
        updateToolTip()
        updateWorkingMark()
        updateBadge()
    }

    @objc func showSettings(_ sender: Any?) {
        guard status.isConnected, settingsReady() else { return }
        openSettings?()
    }

    private var hasSettingsControls: Bool {
        notifications != nil || loginItem != nil || dockIcon != nil || menuBarDefaults != nil || changeHost != nil || updates != nil
            || newChatShortcutControl != nil || keepAwake != nil
            || widgetFeed?.workspaceChoices.isEmpty == false
    }

    /// The secondary controls live in one submenu instead of competing with
    /// the chats and the primary Open action. The notification state row and
    /// its recovery row are settings, not a top-level chat-list row: they share
    /// the same submenu as the other controls. Nothing here acts on build:
    /// opening the submenu only exposes the same explicit-click rows.
    private func settingsItem() -> NSMenuItem {
        let item = NSMenuItem(title: Self.settingsTitle, action: nil, keyEquivalent: "")
        item.isEnabled = true

        let submenu = NSMenu(title: Self.settingsTitle)
        submenu.autoenablesItems = false

        var notificationItems: [NSMenuItem] = []
        if let notifications {
            // The status row always owns the explicit enable/disable action.
            // When a sign-in or server check is the next safe step, a second
            // focused row offers it, so the recovery never replaces the
            // user's ability to turn notifications off.
            notificationItems.append(notificationItem(
                for: notifications.state,
                streamStatus: notifications.streamStatus
            ))
            if let recovery = notificationRecoveryItem(
                for: notifications.state,
                streamStatus: notifications.streamStatus
            ) {
                notificationItems.append(recovery)
            }
        }

        var otherItems: [NSMenuItem] = []
        if let loginItem {
            otherItems.append(loginItemItem(loginItem))
        }
        if let showInMenuBar {
            let item = NSMenuItem(title: Self.showInMenuBarTitle, action: #selector(toggleMenuBarVisibility(_:)), keyEquivalent: "")
            item.target = self
            item.state = showInMenuBar ? .on : .off
            otherItems.append(item)
        }
        if let dockIcon {
            otherItems.append(dockIconItem(dockIcon))
        }
        if let keepAwakeEnabled {
            let power = NSMenuItem(title: tr("Keep This Mac Awake"), action: #selector(toggleKeepAwake(_:)), keyEquivalent: "")
            power.target = self
            power.state = keepAwakeEnabled ? .on : .off
            power.toolTip = tr("Prevent idle sleep while Ciaobot runs, even on battery. The display can still turn off.")
            otherItems.append(power)
        }
        if let newChatShortcutControl {
            otherItems.append(newChatShortcutItem(newChatShortcutControl))
        }
        if let workspace = widgetWorkspaceItem() { otherItems.append(workspace) }
        if changeHost != nil {
            otherItems.append(changeHostItem())
        }
        otherItems.append(contentsOf: updatesItems())

        for notification in notificationItems {
            submenu.addItem(notification)
        }
        if !notificationItems.isEmpty, !otherItems.isEmpty {
            submenu.addItem(.separator())
        }
        for other in otherItems {
            submenu.addItem(other)
        }
        item.submenu = submenu
        return item
    }

    private func widgetWorkspaceItem() -> NSMenuItem? {
        if let widgetFeed, !widgetFeed.workspaceChoices.isEmpty {
            let workspaceItem = NSMenuItem(title: tr("Widget Workspace"), action: nil, keyEquivalent: "")
            let choices = NSMenu(title: workspaceItem.title)
            choices.autoenablesItems = false
            let follow = NSMenuItem(title: tr("Follow Ciaobot"), action: #selector(selectWidgetWorkspace(_:)), keyEquivalent: "")
            follow.target = self
            follow.state = widgetFeed.selectedWorkspace == nil ? .on : .off
            choices.addItem(follow)
            for name in widgetFeed.workspaceChoices {
                let title = MenuTextSanitizer.sanitize(name, limit: 48, fallback: tr("Workspace"))
                let choice = NSMenuItem(title: title, action: #selector(selectWidgetWorkspace(_:)), keyEquivalent: "")
                choice.target = self
                choice.representedObject = name
                choice.state = widgetFeed.selectedWorkspace == name ? .on : .off
                choices.addItem(choice)
            }
            workspaceItem.submenu = choices
            return workspaceItem
        }
        return nil
    }

    /// Never shows a loaded snapshot from a different origin, even for the
    /// instant before the model notices a switch.
    private func displayState(_ state: ChatListState) -> ChatListState {
        guard let origin = status.currentOrigin?.canonicalKey else { return .disconnected }
        switch state {
        case .disconnected:
            return .loading
        case .loaded(let snapshot) where snapshot.origin != origin:
            return .loading
        default:
            return state
        }
    }

    /// Renders the connected server's chat content.
    private func appendChatSection(
        to menu: NSMenu,
        state: ChatListState,
        activityState: ChatActivityState?
    ) -> Bool {
        switch state {
        case .disconnected:
            return false
        case .loading:
            menu.addItem(disabledItem(Self.loadingChatsTitle))
            return true
        case .unavailable(.notSignedIn):
            menu.addItem(disabledItem(Self.notSignedInTitle))
            return true
        case .unavailable:
            menu.addItem(disabledItem(Self.chatsUnavailableTitle))
            return true
        case .loaded(let snapshot):
            guard !snapshot.chats.isEmpty else {
                menu.addItem(disabledItem(Self.noChatsTitle))
                return true
            }

            let sections = TrayChatList.sections(
                snapshot: snapshot,
                activity: activityState,
                now: now()
            )
            let workingIsKnown = activityState?.isLive(for: snapshot.origin) ?? false

            if sections.isEmpty {
                if let count = snapshot.attentionCount, count > 0 {
                    // The returned page has no flagged row to show, but the
                    // endpoint still reports attention. Never contradict the
                    // status-bar badge with "No chats need attention".
                    menu.addItem(disabledItem(Self.attentionTitle(count)))
                } else {
                    // With a live working feed, "nothing needs attention" is a
                    // claim we can stand behind. Without one, only the unread
                    // and needs-you facts are known, so the row says exactly
                    // that and the working-status note explains what is
                    // missing.
                    menu.addItem(disabledItem(
                        workingIsKnown ? Self.noAttentionTitle : Self.noRelevantChatsTitle
                    ))
                }
                if let note = activityState?.note(for: snapshot.origin) {
                    menu.addItem(disabledItem(note))
                }
                return true
            }

            // The status-bar badge already carries the count. The tier is
            // carried by each row's glyph, so repeating it as a header (and
            // repeating the count above the list) adds rows without adding a
            // fact. Home's tier order is preserved by `TrayChatList.sections`.
            // A workspace header is added when the server serves more than one
            // workspace: the header names where the rows below it came from,
            // even when every flagged chat this page happens to list belongs
            // to the same workspace. One header above one group is the fact
            // that makes that attribution, not a repeat of it. The server's
            // own answer decides; an older server that does not send it falls
            // back to the workspaces this page happens to name.
            let groups = TrayChatList.workspaceGroups(sections)
            let showsWorkspaceHeaders = snapshot.multipleWorkspaces
                || TrayChatList.servesMultipleWorkspaces(snapshot)
            for group in groups {
                if showsWorkspaceHeaders {
                    menu.addItem(sectionHeader(group.workspace))
                }
                for row in group.rows {
                    menu.addItem(chatItem(row))
                }
            }
            if let note = activityState?.note(for: snapshot.origin) {
                menu.addItem(.separator())
                menu.addItem(disabledItem(note))
            }
            return true
        }
    }

    private func disabledItem(_ title: String) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        item.isEnabled = false
        return item
    }

    /// A label above a group of rows (a workspace's chats, or the Servers
    /// section). It has no action and is never added to `chatRowItems` or
    /// `animatedRows`, so it cannot open a chat or switch a server.
    private func sectionHeader(_ title: String) -> NSMenuItem {
        if #available(macOS 14.0, *) {
            // AppKit reports a section header as enabled, so disable it
            // explicitly to match the fallback item below.
            let item = NSMenuItem.sectionHeader(title: title)
            item.isEnabled = false
            return item
        }
        return disabledItem(title)
    }

    /// The Servers rows: one per saved host, plus This Mac when this Mac can run
    /// the bundled engine. The section appears only with more than one choice,
    /// so a single-host menu without a local engine is unchanged. Building it
    /// reads the saved list and the live connection; it never probes or fetches.
    private func appendServerSection(to menu: NSMenu) -> Bool {
        guard let hosts else { return false }
        let rows = ServerSwitchChoices.rows(
            hosts: hosts.hosts,
            connected: status.isConnected ? status.currentOrigin : nil,
            localMode: localEngineMode,
            localAvailable: localEngineAvailable,
            ownPorts: ownPorts()
        )
        guard ServerSwitchChoices.showsSection(rows) else { return false }
        menu.addItem(sectionHeader(Self.serversTitle))
        for row in rows {
            menu.addItem(serverItem(row))
        }
        return true
    }

    private func serverItem(_ row: ServerSwitchChoices.Row) -> NSMenuItem {
        let title: String
        let request: ServerSwitchRequest
        let checked: Bool
        let toolTip: String
        switch row {
        case .thisMac(let isChecked):
            title = Self.thisMacTitle
            request = .thisMac
            checked = isChecked
            toolTip = isChecked
                ? tr("Ciaobot on this Mac is the connected server.")
                : tr("Run the Ciaobot engine bundled with this app on this Mac.")
        case .host(let origin, let label, let isChecked):
            title = label
            request = .host(origin)
            checked = isChecked
            toolTip = isChecked
                ? tr("Connected to this server.")
                : tr("Connect to {server}. Ciaobot checks the address first and changes nothing if the check fails.", ["server": origin.url.absoluteString])
        }
        let item = NSMenuItem(title: title, action: #selector(selectServer(_:)), keyEquivalent: "")
        item.target = self
        item.isEnabled = serverSwitch != nil
        item.state = checked ? .on : .off
        item.representedObject = request
        item.toolTip = toolTip
        return item
    }

    /// The only path from a Servers row to the connection screen. The row never
    /// connects by itself: the screen probes, confirms and decides.
    @objc func selectServer(_ sender: NSMenuItem) {
        guard let request = sender.representedObject as? ServerSwitchRequest,
              let serverSwitch else { return }
        serverSwitch(request)
    }

    private func chatItem(_ row: TrayChatRow) -> NSMenuItem {
        let item = NSMenuItem(
            title: Self.chatRowTitle(row),
            action: #selector(openChat(_:)),
            keyEquivalent: ""
        )
        item.target = self
        item.representedObject = row.chat.chatID
        item.isEnabled = openChatHandler != nil && ChatLink.isValidChatID(row.chat.chatID)
        item.image = workingOrTierImage(row)
        chatRowItems.append((item: item, chat: row.chat))
        if row.tier == .working {
            // Only the pixel grid animates; a needs-you or unread row that is
            // also running keeps its own static glyph.
            animatedRows.append(item)
        }
        let title = MenuTextSanitizer.sanitize(row.chat.title, limit: 120, fallback: tr("Untitled chat"))
        let workspace = MenuTextSanitizer.sanitize(row.chat.workspace, limit: 48, fallback: "")
        var tooltip = row.tier.statusPhrase
        if row.working, row.tier != .working {
            tooltip += " · \(tr("working"))"
        }
        tooltip += workspace.isEmpty ? " · \(title)" : " · \(tr("Open in {workspace}", ["workspace": workspace]))"
        item.toolTip = tooltip
        return item
    }

    /// The one status row. Its title names the state; the exact technical
    /// detail and the recovery guidance live in its tooltip. The click is the
    /// explicit enable/disable action (opt-in when off, opt-out when on), or
    /// the fixed macOS Settings link only when macOS actually reported denial
    /// or this app's visible delivery channels are all disabled.
    /// Unavailable states stay disabled because no app action can create a
    /// notification identity that macOS does not have.
    private func notificationItem(
        for state: ChatNotificationState,
        streamStatus: ChatNotificationStreamStatus
    ) -> NSMenuItem {
        let item = NSMenuItem(
            title: Self.notificationTitle(for: state, streamStatus: streamStatus),
            action: nil,
            keyEquivalent: ""
        )
        item.toolTip = Self.notificationToolTip(for: state, streamStatus: streamStatus)
        switch state.settingAction {
        case .toggle:
            item.action = #selector(toggleNotifications(_:))
            item.target = self
            item.isEnabled = true
            if state == .on { item.state = .on }
        case .openSystemSettings:
            item.action = #selector(openNotificationSettings(_:))
            item.target = self
            item.isEnabled = systemSettings != nil
        case .none:
            item.isEnabled = false
        }
        return item
    }

    /// A separate row only when opening Ciaobot is the next safe step. Keeping
    /// it separate is what lets the status row above stay the explicit
    /// enable/disable control in every `.on` state.
    private func notificationRecoveryItem(
        for state: ChatNotificationState,
        streamStatus: ChatNotificationStreamStatus
    ) -> NSMenuItem? {
        guard state == .on,
              let title = Self.notificationRecoveryTitle(for: streamStatus),
              let toolTip = Self.notificationRecoveryToolTip(for: streamStatus) else { return nil }
        let item = NSMenuItem(
            title: title,
            action: #selector(openCiaobotForNotifications(_:)),
            keyEquivalent: ""
        )
        item.target = self
        item.isEnabled = true
        item.toolTip = toolTip
        return item
    }

    private func loginItemItem(_ loginItem: LoginItemControlling) -> NSMenuItem {
        let item: NSMenuItem
        switch loginItem.state {
        case .enabled:
            item = NSMenuItem(
                title: Self.loginItemTitle,
                action: #selector(toggleLoginItem(_:)),
                keyEquivalent: ""
            )
            item.target = self
            item.isEnabled = true
            item.state = .on
            item.toolTip = tr("Ciaobot opens at login. Click to stop opening it automatically.")
        case .notRegistered:
            item = NSMenuItem(
                title: Self.loginItemTitle,
                action: #selector(toggleLoginItem(_:)),
                keyEquivalent: ""
            )
            item.target = self
            item.isEnabled = true
            item.toolTip = tr("Open Ciaobot at login. macOS may ask you to approve it in Login Items.")
        case .requiresApproval:
            item = NSMenuItem(
                title: Self.loginItemApprovalTitle,
                action: #selector(toggleLoginItem(_:)),
                keyEquivalent: ""
            )
            item.target = self
            item.isEnabled = systemSettings != nil
            item.toolTip = tr("Ciaobot is registered, but macOS has not approved it. Open System Settings > General > Login Items and allow Ciaobot.")
        case .unavailable(let unavailability):
            // A diagnosed cause becomes a clickable explanation with the one
            // next step. A state the app cannot diagnose keeps the generic
            // disabled row and its raw reason. Neither path registers.
            let cause = unavailability.cause
            item = NSMenuItem(
                title: cause.map(LoginItemUnavailableCopy.title(for:)) ?? Self.loginItemUnavailableTitle,
                action: cause == nil ? nil : #selector(explainLoginItemUnavailable(_:)),
                keyEquivalent: ""
            )
            item.target = cause == nil ? nil : self
            item.isEnabled = cause != nil
            item.toolTip = unavailability.reason
        case .failed(let operation, let reason):
            item = NSMenuItem(
                title: operation == .unregister
                    ? Self.loginItemRemoveFailedTitle
                    : Self.loginItemFailedTitle,
                action: #selector(toggleLoginItem(_:)),
                keyEquivalent: ""
            )
            item.target = self
            item.isEnabled = true
            item.toolTip = operation == .register
                ? tr("{reason} Click to retry; if macOS refuses again, drag Ciaobot into Open at Login in System Settings.", ["reason": reason])
                : reason
        }
        return item
    }

    @objc private func selectWidgetWorkspace(_ item: NSMenuItem) {
        widgetFeed?.selectWorkspace(item.representedObject as? String)
        rebuildMenu()
    }

    /// One checkmark row per choice. The New Chat… row itself never shows the
    /// chord: only this submenu and the window's This Mac section do.
    private func newChatShortcutItem(_ control: NewChatShortcutControlling) -> NSMenuItem {
        let failed = control.registrationFailed
        let item = NSMenuItem(
            title: failed ? Self.newChatShortcutUnavailableTitle : Self.newChatShortcutTitle,
            action: nil,
            keyEquivalent: ""
        )
        let choices = NSMenu(title: item.title)
        choices.autoenablesItems = false
        for choice in NewChatShortcut.allCases {
            let row = NSMenuItem(title: choice.title, action: #selector(selectNewChatShortcut(_:)), keyEquivalent: "")
            row.target = self
            row.representedObject = choice.rawValue
            row.state = choice == control.shortcut ? .on : .off
            if failed, choice == control.shortcut {
                row.toolTip = Self.newChatShortcutTakenToolTip
            }
            choices.addItem(row)
        }
        item.submenu = choices
        return item
    }

    private func dockIconItem(_ dockIcon: DockIconControlling) -> NSMenuItem {
        let item = NSMenuItem(
            title: Self.hideDockIconTitle,
            action: #selector(toggleDockIcon(_:)),
            keyEquivalent: ""
        )
        item.target = self
        item.isEnabled = true
        item.state = dockIcon.hidesDockIcon ? .on : .off
        item.toolTip = tr("Hide the Dock icon while the main window is closed, but keep the Ciaobot menu-bar tray item. Opening the window restores the Dock icon until the window closes.")
        return item
    }

    private func changeHostItem() -> NSMenuItem {
        // In local mode the row leaves This Mac itself, so it works before a
        // connection exists too; the engine keeps running in the background.
        // External mode stays exactly as it was.
        let available = status.isConnected || localEngineMode
        let item = NSMenuItem(
            title: Self.changeHostTitle,
            action: available ? #selector(changeConnectedHost(_:)) : nil,
            keyEquivalent: ""
        )
        item.target = available ? self : nil
        item.isEnabled = available
        item.toolTip = !available
            ? tr("Connect to a server first.")
            : localEngineMode && !status.isConnected
                ? tr("Connect to another server; Ciaobot on this Mac keeps running in the background.")
                : tr("Return to the connection screen without contacting or restarting the server. Sign-in consent is asked again for the new host.")
        return item
    }

    /// Two truthful shapes: a real check when this build has a started updater,
    /// or the disabled row that names why it cannot. The automatic-install row
    /// follows the check row in both shapes; it is disabled whenever the updater
    /// is unavailable. The row never starts the updater and never claims a check
    /// it cannot perform.
    private func updatesItems() -> [NSMenuItem] {
        guard let updates else {
            let item = NSMenuItem(title: Self.updatesUnavailableTitle, action: nil, keyEquivalent: "")
            item.isEnabled = false
            item.toolTip = tr("This build has no updater. Ciaobot for Mac does not download or install updates; use a new app build when one is available.")
            return [item]
        }
        if let reason = updates.unavailableReason {
            let item = NSMenuItem(title: Self.updatesUnavailableTitle, action: nil, keyEquivalent: "")
            item.isEnabled = false
            item.toolTip = tr("{reason} Ciaobot for Mac does not download or install updates in this build; use a new app build when one is available.", ["reason": reason])
            return [item, automaticInstallItem(updates, unavailableReason: reason)]
        }
        let item = NSMenuItem(
            title: Self.checkForUpdatesTitle,
            action: #selector(checkForUpdates(_:)),
            keyEquivalent: ""
        )
        item.target = self
        // Sparkle reports when a check or a download is already running.
        item.isEnabled = updates.canCheckForUpdates
        item.toolTip = Self.checkForUpdatesToolTip
        return [item, automaticInstallItem(updates, unavailableReason: nil)]
    }

    /// A checkmark row for Sparkle's automatic download-and-install setting. An
    /// unavailable updater shows the row disabled, with the reason ahead of the
    /// usual tooltip, so the row says why it cannot be changed.
    private func automaticInstallItem(
        _ updates: ClientUpdateControlling,
        unavailableReason: String?
    ) -> NSMenuItem {
        let item = NSMenuItem(title: Self.automaticInstallTitle, action: nil, keyEquivalent: "")
        item.state = updates.automaticallyInstallsUpdates ? .on : .off
        if let unavailableReason {
            item.isEnabled = false
            item.toolTip = "\(unavailableReason) \(Self.automaticInstallToolTip)"
        } else {
            item.action = #selector(toggleAutomaticInstall(_:))
            item.target = self
            item.isEnabled = true
            item.toolTip = Self.automaticInstallToolTip
        }
        return item
    }

    /// The recovery row for This Mac's engine when it is down (S6): an enabled
    /// engine that failed or lost its port is not running, and the tray row
    /// restarts it without opening the window, whichever server the window
    /// shows. A stopped engine (Stop on the Servers page) and any other state
    /// add no row.
    private func engineRestartItem() -> NSMenuItem? {
        guard thisMacEnabled(), let engineSupervisor else { return nil }
        switch engineSupervisor.state {
        case .failed, .portInUse:
            break
        default:
            return nil
        }
        let item = NSMenuItem(
            title: Self.engineStoppedRowTitle,
            action: #selector(restartEngine(_:)),
            keyEquivalent: ""
        )
        item.target = self
        item.isEnabled = true
        item.toolTip = tr("Starts the Ciaobot engine on this Mac again.")
        return item
    }

    /// The only path that restarts a local engine from the menu. The state is
    /// re-checked at the click, so a row rebuilt moments before cannot start
    /// an engine that is already running or starting.
    @objc func restartEngine(_ sender: Any?) {
        guard thisMacEnabled(), let engineSupervisor else { return }
        switch engineSupervisor.state {
        case .failed, .portInUse:
            engineSupervisor.start()
        default:
            break
        }
    }

    /// The row's glyph. A working row starts at the first chase frame; every
    /// other tier is the same static symbol it always was.
    private func workingOrTierImage(_ row: TrayChatRow) -> NSImage? {
        let reduceMotion = self.reduceMotion()
        return TrayChatGlyph.image(
            for: row.tier,
            litCell: reduceMotion ? nil : WorkingGlyphFrame.litCell(at: 0),
            reduceMotion: reduceMotion,
            renderer: glyphRenderer
        )
    }

    func menuWillOpen(_ menu: NSMenu) {
        menuIsOpen = true
        needsChatRebuild = false
        // Re-read the OS login-item state without registering anything.
        refreshLoginItem()
        rebuildMenu()
        chatList?.refreshIfNeeded()
        activity?.refreshIfNeeded()
        notifications?.refreshIfNeeded()
        startMenuTickers()
    }

    func menuDidClose(_ menu: NSMenu) {
        menuIsOpen = false
        stopMenuTickers()
        if needsChatRebuild {
            rebuildMenu()
        }
    }

    /// Timers exist only for the lifetime of one open menu. Reduced motion
    /// starts no animation ticker at all, and a disconnected tray starts no
    /// refresh ticker, so a closed or offline menu never polls.
    private func startMenuTickers() {
        menuOpenedAt = now()
        if status.isConnected, chatList != nil {
            menuRefreshTicker.start(interval: Self.menuRefreshInterval) { [weak self] in
                self?.menuRefreshTick()
            }
        }
        if !reduceMotion(), !animatedRows.isEmpty {
            glyphTicker.start(interval: WorkingGlyphFrame.step) { [weak self] in
                self?.glyphTick()
            }
        }
    }

    private func stopMenuTickers() {
        glyphTicker.stop()
        menuRefreshTicker.stop()
        menuOpenedAt = nil
    }

    /// One animation frame for the working rows only. The menu structure and
    /// the other rows are untouched.
    private func glyphTick() {
        guard menuIsOpen, !reduceMotion() else { return }
        let elapsed = menuOpenedAt.map { now().timeIntervalSince($0) } ?? 0
        let litCell = WorkingGlyphFrame.litCell(at: elapsed)
        for item in animatedRows {
            item.image = TrayChatGlyph.image(
                for: .working,
                litCell: litCell,
                reduceMotion: false,
                renderer: glyphRenderer
            )
        }
    }

    /// While the menu stays open, age the elapsed labels from the timestamps we
    /// already have and then let the throttled feed refresh run. Rebuilding a
    /// label needs no network request of its own.
    private func menuRefreshTick() {
        guard menuIsOpen else { return }
        refreshChatLabels()
        chatList?.refreshIfNeeded()
    }

    private func refreshChatLabels() {
        let current = now()
        for entry in chatRowItems {
            entry.item.title = Self.chatRowTitle(
                chat: entry.chat,
                relativeTime: TrayRelativeTime.label(from: entry.chat.lastActivityAt, now: current)
            )
        }
    }

    @objc func openCiaobot(_ sender: Any?) {
        openWindow()
    }

    @objc func startNewChat(_ sender: Any?) {
        newChatHandler?()
    }

    @objc func toggleNotifications(_ sender: Any?) {
        notifications?.performMenuAction()
    }

    @objc func openNotificationSettings(_ sender: Any?) {
        // Only a macOS-side block is a Settings problem: a permission denial or
        // an allowed permission whose visible delivery channels are all off.
        // A missing sign-in or connection is handled by opening the app
        // instead, and an unavailable process cannot be fixed in Settings at
        // all.
        guard let state = notifications?.state,
              state == .denied || state == .deliveryOff else { return }
        systemSettings?.openNotificationSettings()
    }

    @objc func openCiaobotForNotifications(_ sender: Any?) {
        openWindow()
    }

    /// Explicit opt-in or opt-out. `.requiresApproval` is not success, so it
    /// opens Login Items instead of silently registering again. Registration
    /// never happens at launch or when the menu merely opens.
    @objc func toggleLoginItem(_ sender: Any?) {
        guard let state = loginItem?.state else { return }
        switch state {
        case .enabled, .failed(.unregister, _): _ = setStartAtSignIn(false)
        case .notRegistered, .requiresApproval, .failed(.register, _): _ = setStartAtSignIn(true)
        case .unavailable: break
        }
    }

    var loginItemState: LoginItemState? { loginItem?.state }

    func refreshLoginItem() {
        let previous = loginItemState
        loginItem?.refresh()
        if previous != loginItemState { deviceSettingsChanges.send() }
    }

    func setStartAtSignIn(_ on: Bool) -> Bool {
        guard let loginItem else { return false }
        switch loginItem.state {
        case .enabled where !on, .failed(.unregister, _) where !on:
            try? loginItem.unregister()
        case .requiresApproval where on:
            guard let systemSettings else { return false }
            systemSettings.openLoginItemsSettings()
        case .notRegistered where on, .failed(.register, _) where on:
            registerOrOfferManualAdd(loginItem)
        case .enabled where on, .notRegistered where !on:
            return true
        default:
            return false
        }
        // `register`/`unregister` leave `state` at the OS result or at the
        // exact failure. A follow-up refresh here would erase a failure that
        // the user must see. Opening the menu refreshes the OS state later.
        rebuildMenu()
        deviceSettingsChanges.send()
        return true
    }

    var showInMenuBar: Bool? {
        menuBarDefaults.map { !$0.bool(forKey: Self.hideMenuBarKey) }
    }

    func setShowInMenuBar(_ on: Bool) -> Bool {
        guard let menuBarDefaults, let statusItem else { return false }
        menuBarDefaults.set(!on, forKey: Self.hideMenuBarKey)
        statusItem.isVisible = on
        // Keep the Dock available when the menu bar is hidden. The user's Dock
        // preference resumes when they show the menu bar again.
        dockIcon?.applyPersistedPreference()
        rebuildMenu()
        deviceSettingsChanges.send()
        return true
    }

    @objc func toggleMenuBarVisibility(_ sender: Any?) {
        guard let showInMenuBar else { return }
        _ = setShowInMenuBar(!showInMenuBar)
    }

    /// The bridge's `newChatShortcut` value; nil without a controller.
    var newChatShortcutSnapshot: [String: Any]? {
        guard let control = newChatShortcutControl else { return nil }
        return [
            "selected": control.shortcut.rawValue,
            "choices": NewChatShortcut.allCases.map { ["id": $0.rawValue, "title": $0.title] },
            "available": !control.registrationFailed,
        ]
    }

    /// Shared by the tray rows and the window. An unknown id, or a tray with
    /// no shortcut controller, changes nothing.
    func setNewChatShortcut(_ id: String) -> Bool {
        guard let control = newChatShortcutControl, let choice = NewChatShortcut(rawValue: id) else { return false }
        control.setShortcut(choice)
        rebuildMenu()
        deviceSettingsChanges.send()
        return true
    }

    @objc func selectNewChatShortcut(_ sender: NSMenuItem) {
        _ = setNewChatShortcut(sender.representedObject as? String ?? "")
    }

    /// The explicit opt-in. When macOS refuses the registration, the row keeps
    /// the exact failure and Login Items opens with the drag tile, so the user
    /// can still add Ciaobot to Open at Login by hand.
    private func registerOrOfferManualAdd(_ loginItem: LoginItemControlling) {
        do {
            try loginItem.register()
        } catch {
            systemSettings?.openLoginItemsSettings()
        }
    }

    /// The click on a diagnosed unavailable row. It only explains: it never
    /// registers or unregisters, and it never claims Start at Login is on.
    /// Every diagnosed cause is fixed in Finder, so no Settings link is offered.
    @objc func explainLoginItemUnavailable(_ sender: Any?) {
        guard let loginItem,
              case .unavailable(let unavailability) = loginItem.state,
              unavailability.cause != nil else { return }
        loginItemExplanation(unavailability)
    }

    /// The native explanation behind a diagnostic row. Tests inject the same
    /// closure shape, so no test ever shows a modal alert.
    static func presentLoginItemUnavailable(_ unavailability: LoginItemUnavailability) {
        guard let cause = unavailability.cause else { return }
        let alert = NSAlert()
        alert.messageText = LoginItemUnavailableCopy.title(for: cause)
        alert.informativeText = unavailability.reason
        alert.alertStyle = .informational
        alert.addButton(withTitle: tr("OK"))
        alert.runModal()
    }

    var keepAwakeEnabled: Bool? { keepAwake?.active }

    func setKeepAwake(_ on: Bool) -> Bool {
        guard keepAwake?.setEnabled(on) == true else { return false }
        rebuildMenu()
        deviceSettingsChanges.send()
        return true
    }

    @objc func toggleKeepAwake(_ sender: Any?) {
        guard let keepAwakeEnabled else { return }
        if !setKeepAwake(!keepAwakeEnabled) { NSSound.beep() }
    }

    var hideDockIcon: Bool? { dockIcon?.hidesDockIcon }

    func setHideDockIcon(_ on: Bool) -> Bool {
        guard let dockIcon else { return false }
        dockIcon.setHidesDockIcon(on)
        rebuildMenu()
        deviceSettingsChanges.send()
        return true
    }

    @objc func toggleDockIcon(_ sender: Any?) {
        guard let hideDockIcon else { return }
        _ = setHideDockIcon(!hideDockIcon)
    }

    @objc func changeConnectedHost(_ sender: Any?) {
        changeHost?()
    }

    /// The only path that asks Sparkle to check. Opening the menu never does,
    /// and a disabled or unavailable row forwards nothing even if AppKit sends
    /// the action anyway.
    @objc func checkForUpdates(_ sender: Any?) {
        guard let updates, updates.unavailableReason == nil, updates.canCheckForUpdates else { return }
        updates.checkForUpdates()
        // The click may have started a session; the next open reads the real
        // availability again.
        rebuildMenu()
    }

    /// Flips Sparkle's automatic download-and-install setting. A disabled row
    /// forwards nothing even if AppKit sends the action anyway.
    @objc func toggleAutomaticInstall(_ sender: Any?) {
        guard let updates, updates.unavailableReason == nil else { return }
        updates.setAutomaticallyInstallsUpdates(!updates.automaticallyInstallsUpdates)
        rebuildMenu()
    }

    @objc func openChat(_ sender: NSMenuItem) {
        guard let chatID = sender.representedObject as? String,
              let openChatHandler else { return }
        openWindow()
        if !openChatHandler(chatID) {
            chatUnavailableHandler(chatID)
        }
    }

    /// Quitting asks once (S6): the tray item and Cmd-Q both reach
    /// `applicationShouldTerminate`, which confirms before this app-owned
    /// engine stops, and skips the ask when macOS is itself ending the session.
    /// `NSApp.terminate` starts that flow; it owns nothing else.
    @objc func quitCiaobot(_ sender: Any?) {
        quit()
    }
}
