import Combine
import StoreKit
import SwiftUI
import WebKit

/// The app's state: saved servers, which one is on screen, and one event
/// stream per server while the app is active.
@MainActor
final class AppModel: ObservableObject {
    static let shared = AppModel(lock: .shared)
    private let lock: AppLock

    @Published private(set) var servers: [Server] = []
    @Published var selectedID: UUID? {
        didSet {
            if oldValue != selectedID {
                reviewTask?.cancel()
                reviewCandidate.reset()
                webViews.stopVoice()
            }
        }
    }
    @Published var showingAddServer = false {
        didSet { if showingAddServer { webViews.stopVoice() } }
    }
    @Published private(set) var addServerStart: AddServerStart = .scan
    @Published var showingServers = false {
        didSet { if showingServers { webViews.stopVoice() } }
    }
    @Published var serversWithHomeSwitcher = Set<UUID>()
    /// The colours each server's page last painted, for the area around it.
    @Published var pageAppearance: [UUID: PageAppearance] = [:]
    @Published private(set) var streamStatus: [UUID: EventStream.Status] = [:]
    /// The last chat feed per server, for the switcher's counts.
    @Published private(set) var feeds: [UUID: ChatFeed] = [:]
    /// Whether each server's page has loaded at least once this session; the
    /// connecting screen covers the web view until it has.
    @Published private(set) var pageState: [UUID: PageState] = [:]
    /// The chat the web view shows, read from its URL. A turn starting there
    /// is one the person just sent, which is what earns a Live Activity.
    @Published var visibleChatID: String?
    /// Published so native screens redraw when the page's language changes.
    @Published private(set) var language = NativeLanguage.current
    private var reportedLanguages: [UUID: Any] = [:]

    private let store = ServerStore.shared
    private var streams: [UUID: EventStream] = [:]
    @Published private(set) var working: [UUID: Set<String>] = [:]
    /// Advances when a socket event changes `working`, so a REST refresh that
    /// began before that event preserves the newer live state.
    private var workingGeneration: [UUID: Int] = [:]
    private var isActive = false
    /// The scene is `active` right now. Unlike `isActive`, which keeps the
    /// event streams through `inactive`, this is whether the person can see
    /// the page.
    private var sceneIsActive = false
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid
    let webViews = WebViewPool()
    private let review = ReviewPrompt()
    private var reviewCandidate = ReviewCandidate()
    private var reviewTask: Task<Void, Never>?

    func visiblePageChanged(server: UUID, page: WKWebView) {
        reviewTask?.cancel()
        let previous = visibleChatID
        visibleChatID = WebViewPool.chatID(in: page.url)
        guard previous != visibleChatID else { return }
        defer { reviewCandidate.reset() }
        guard reviewCandidate.completed, previous != nil,
              page.url?.path == "/", sceneIsActive,
              let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
              review.eligible(version: version) else { return }
        reviewTask = Task { [weak self, weak page] in
            try? await Task.sleep(for: .seconds(3))
            guard !Task.isCancelled, let self, let page, page.url?.path == "/", !page.isLoading,
                  let window = page.window, window.isKeyWindow, let scene = window.windowScene,
                  scene.activationState == .foregroundActive, window.rootViewController?.presentedViewController == nil,
                  ForegroundPresentationPolicy.isShowingInApp(notificationServer: server, self.foregroundSnapshot),
                  self.working[server]?.isEmpty != false, !self.webViews.voiceBusy,
                  let idle = try? await page.evaluateJavaScript("""
                    !document.hidden && !document.activeElement?.matches('input,textarea,[contenteditable=true]') &&
                    !document.querySelector('dialog[open],[aria-modal=true],.voice-dock')
                    """) as? Bool, idle, !Task.isCancelled, self.sceneIsActive,
                  self.selected?.id == server, !self.showingServers, !self.showingAddServer,
                  self.review.takeRequest(version: version) else { return }
            AppStore.requestReview(in: scene)
        }
    }

    init(lock: AppLock) {
        self.lock = lock
        reload()
        #if DEBUG
        // Simulator checks: `-CiaobotDebugServer http://localhost:18600` saves a
        // server, `-CiaobotDebugLabel name` names it, and
        // `-CiaobotDebugPath /path` opens a page on it first;
        // `-CiaobotDebugPassword pw` signs it in.
        if UserDefaults.standard.bool(forKey: "CiaobotDebugShowServers") {
            Task { @MainActor in self.showingServers = true }
        }
        if let raw = UserDefaults.standard.string(forKey: "CiaobotDebugServer"), let origin = ServerOrigin(raw) {
            let server = store.add(origin)
            if let label = UserDefaults.standard.string(forKey: "CiaobotDebugLabel") {
                store.rename(server.id, to: label)
            }
            reload()
            selectedID = server.id
            let path = UserDefaults.standard.string(forKey: "CiaobotDebugPath")
            let password = UserDefaults.standard.string(forKey: "CiaobotDebugPassword")
            if path != nil || password != nil {
                // After init: the web view asks AppModel.shared for its state.
                Task { @MainActor in
                    if let password { await Self.debugSignIn(server, password: password) }
                    self.webViews.navigate(server.id, path: path ?? "/")
                }
            }
        }
        #endif
    }

    #if DEBUG
    /// `-CiaobotDebugPassword`: sign the server's web view in with the
    /// dashboard password, so simulator runs skip the login page.
    private static func debugSignIn(_ server: Server, password: String) async {
        var request = URLRequest(url: server.origin.url.appending(path: "api/auth"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(server.origin.description, forHTTPHeaderField: "Origin")
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["token": password])
        guard let (_, response) = try? await URLSession.shared.data(for: request),
              let http = response as? HTTPURLResponse, let url = http.url else { return }
        let headers = http.allHeaderFields.reduce(into: [String: String]()) { $0["\($1.key)"] = "\($1.value)" }
        let store = WKWebsiteDataStore(forIdentifier: server.id).httpCookieStore
        for cookie in HTTPCookie.cookies(withResponseHeaderFields: headers, for: url) {
            await store.setCookie(cookie)
        }
    }
    #endif

    var selected: Server? { servers.first { $0.id == selectedID } ?? servers.first }

    enum AddServerStart { case scan, type }

    enum PageState: Equatable {
        case loading
        case ready
        case failed(PageFailure)
    }

    func addServer(_ start: AddServerStart) {
        addServerStart = start
        showingAddServer = true
    }

    func pageChanged(_ state: PageState, for serverID: UUID) {
        // Once a page is up, later navigations inside it are the PWA's business.
        if pageState[serverID] == .ready, state == .loading { return }
        pageState[serverID] = state
    }

    /// The loaded page is gone (its web content process ended): cover it until
    /// a reload finishes or fails.
    func pageLost(_ serverID: UUID) {
        pageState[serverID] = .loading
    }

    /// The server can't show its page (down, or a gateway error): cover the
    /// web view with the reason and Try Again, even if it had loaded before.
    func pageFailed(_ reason: PageFailure, for serverID: UUID) {
        if selected?.id == serverID { webViews.stopVoice() }
        pageState[serverID] = .failed(reason)
    }

    func retryPage(_ serverID: UUID) {
        pageState[serverID] = .loading
        webViews.reloadFromOrigin(serverID)
    }

    func reload() {
        servers = store.servers
        if selectedID == nil || !servers.contains(where: { $0.id == selectedID }) {
            selectedID = store.selected?.id
        }
    }

    // MARK: - Servers

    @discardableResult
    func add(_ origin: ServerOrigin) -> Server {
        let server = store.add(origin)
        reload()
        select(server.id)
        WidgetReloads.request(QuickAction.widgetKind, UsageGlance.kind, UsageLimits.kind)
        Haptic.success.play()
        return server
    }

    func select(_ id: UUID) {
        guard selectedID != id else { return }
        selectedID = id
        store.selectedID = id
        if let language = reportedLanguages[id] { languageReported(language, by: id) }
        WidgetReloads.request(WidgetSnapshot.kind, TaskGlance.kind, QuickAction.widgetKind, UsageGlance.kind, UsageLimits.kind)
        visibleChatID = nil
        Haptic.selection.play()
    }

    /// Each server's page keeps its own choice of interface language. Native
    /// text and the widgets follow the server the app has open.
    func languageReported(_ body: Any, by id: UUID) {
        reportedLanguages[id] = body
        if selected?.id == id { followLanguage(body) }
    }

    func followLanguage(_ body: Any) {
        guard NativeLanguage.report(body) else { return }
        language = NativeLanguage.current
        NotificationCenterDelegate.registerCategories()
        WidgetReloads.request(WidgetSnapshot.kind, TaskGlance.kind, UsageGlance.kind, UsageLimits.kind, QuickAction.widgetKind)
    }

    func rename(_ id: UUID, to label: String) {
        store.rename(id, to: label)
        if let page = webViews.loadedView(for: id), let server = store.server(id: id),
           page.url.map(server.origin.matches) == true {
            WebViewPool.notifyServerRename(in: page)
        }
        WidgetReloads.request(QuickAction.widgetKind, UsageGlance.kind, UsageLimits.kind)
        reload()
    }

    func remove(_ id: UUID) {
        if let server = store.server(id: id) { BiometricLogin.disable(server) }
        streams[id]?.stop()
        streams[id] = nil
        webViews.discard(id)
        store.remove(id)
        feeds[id] = nil
        serversWithHomeSwitcher.remove(id)
        pageAppearance[id] = nil
        reportedLanguages[id] = nil
        pageState[id] = nil
        reload()
        WidgetReloads.request(WidgetSnapshot.kind, TaskGlance.kind, UsageGlance.kind, UsageLimits.kind, QuickAction.widgetKind)
    }

    func move(from source: IndexSet, to destination: Int) {
        store.move(from: source, to: destination)
        reload()
    }

    // MARK: - Links

    func handle(_ url: URL) {
        guard let link = DeepLink(url: url) else { return }
        lock.whenUnlocked { [weak self] in self?.open(link) }
    }

    private func open(_ link: DeepLink) {
        webViews.cancelQuickAction()
        switch link {
        case .open: break
        case .chats(let server):
            guard servers.contains(where: { $0.id == server }) else { return }
            select(server)
            webViews.navigate(server, path: "/")
        case .addServer: addServer(.scan)
        case .newChat(let server):
            QuickActionDispatcher.shared.submit(.chat, server: server)
        case .task(let server, let workspace, let id):
            guard servers.contains(where: { $0.id == server }), let path = TaskGlance.path(workspace: workspace, task: id) else { return }
            select(server)
            webViews.navigate(server, path: path)
        case .chat(let server, let chatID):
            guard servers.contains(where: { $0.id == server }) else { return }
            select(server)
            webViews.navigate(server, path: "/chat/\(chatID)")
        case .usage(let server, let workspace, let settings):
            guard servers.contains(where: { $0.id == server }) else { return }
            select(server)
            webViews.navigate(server, path: DeepLink.usagePath(workspace: workspace, settings: settings))
        case .advancedSettings(let server):
            guard servers.contains(where: { $0.id == server }) else { return }
            select(server)
            webViews.navigate(server, path: DeepLink.advancedSettingsPath)
        }
    }

    func start(_ action: QuickAction, server: UUID?, deadline: ContinuousClock.Instant) {
        lock.whenUnlocked { [weak self] in
            guard ContinuousClock.now < deadline else { return }
            self?.launch(action, server: server, deadline: deadline)
        }
    }

    private func launch(_ action: QuickAction, server: UUID?, deadline: ContinuousClock.Instant) {
        webViews.stopVoice()
        guard let target = store.linkTarget(server) else { return }
        showingAddServer = false
        showingServers = false
        select(target.id)
        webViews.start(action, on: target, deadline: deadline)
    }

    // MARK: - Sign-in

    func sessionChanged(_ session: SessionVault.Session?, for serverID: UUID) {
        webViews.sessionChanged(session, for: serverID)
        if let session {
            let changed = SessionVault.session(serverID: serverID) != session
            SessionVault.save(session, serverID: serverID)
            if changed {
                restartStream(serverID)
                WidgetReloads.request(TaskGlance.kind, UsageGlance.kind, UsageLimits.kind)
                Task { await refreshFeed(serverID) }
                Notifications.requestAuthorizationIfNeeded()
            }
        } else if SessionVault.session(serverID: serverID) != nil {
            if selected?.id == serverID { webViews.stopVoice() }
            SessionVault.remove(serverID: serverID)
            streams[serverID]?.stop()
            streams[serverID] = nil
            WidgetReloads.request(WidgetSnapshot.kind, TaskGlance.kind, UsageGlance.kind, UsageLimits.kind)
        }
    }

    // MARK: - Lifecycle

    /// What is on screen, for the notification presentation decision.
    var foregroundSnapshot: ForegroundSnapshot {
        ForegroundSnapshot(
            sceneIsActive: sceneIsActive,
            selectedServer: selected?.id,
            pageIsReady: selected.map { pageState[$0.id] == .ready } ?? false,
            pageIsCovered: !lock.allowsActions || showingServers || showingAddServer
        )
    }

    func scenePhaseChanged(_ phase: ScenePhase) {
        if phase != .active { reviewTask?.cancel() }
        if sceneIsActive && phase != .active { webViews.interruptQuickAction() }
        sceneIsActive = phase == .active
        switch phase {
        case .active:
            isActive = true
            endBackgroundTask()
            servers.forEach { startStream($0.id) }
            Task {
                for server in servers {
                    await refreshFeed(server.id)
                    await refreshServerAlerts(server.id)
                }
            }
            // Coming back to a page whose server went away meanwhile: show why,
            // rather than a page that no longer answers.
            if let server = selected, pageState[server.id] == .ready {
                Task {
                    if await !ServerProbe.isUp(server.origin) { pageFailed(.notAnswering(server.origin), for: server.id) }
                }
            }
        case .background:
            WidgetReloads.reloadNow()
            webViews.backgroundVoice()
            isActive = false
            // Keep the sockets for the short grace iOS gives, so a turn that
            // finishes right after you leave still reaches its notification
            // and its Live Activity.
            backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "ciaobot.events") { [weak self] in
                Task { @MainActor in self?.suspendStreams() }
            }
            BackgroundRefresh.schedule()
        default: break
        }
    }

    private func suspendStreams() {
        streams.values.forEach { $0.stop() }
        streams.removeAll()
        endBackgroundTask()
    }

    private func endBackgroundTask() {
        guard backgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTask)
        backgroundTask = .invalid
    }

    // MARK: - Events

    private func startStream(_ id: UUID) {
        guard streams[id] == nil, let server = servers.first(where: { $0.id == id }),
              SessionVault.session(serverID: id) != nil else { return }
        let stream = EventStream(server: server)
        stream.onStatus = { [weak self] status in
            guard let self else { return }
            let previous = self.streamStatus[id]
            self.streamStatus[id] = status
            if status == .live, previous != .live {
                Task { await self.refreshServerAlerts(id) }
            }
        }
        stream.onEvent = { [weak self] event in self?.handle(event, from: server) }
        streams[id] = stream
        stream.start()
    }

    private func restartStream(_ id: UUID) {
        streams[id]?.stop()
        streams[id] = nil
        if isActive { startStream(id) }
    }

    private func setWorking(_ next: Set<String>, for serverID: UUID) {
        if (working[serverID] ?? []) != next {
            working[serverID] = next
            workingGeneration[serverID, default: 0] += 1
        }
        if let session = SessionVault.session(serverID: serverID) {
            WidgetSnapshot.updateWorking(next, serverID: serverID, directory: WidgetCache.directory(serverID, session: session))
        }
        WidgetReloads.request(WidgetSnapshot.kind)
    }

    private func handle(_ event: ChatEvent, from server: Server) {
        switch event {
        case .snapshot(let active):
            if selected?.id == server.id, let visibleChatID, active.contains(visibleChatID) {
                reviewCandidate.reset()
            }
            setWorking(active, for: server.id)
        case .streamingStarted(let chatID):
            if selected?.id == server.id {
                reviewTask?.cancel()
                if chatID == visibleChatID { reviewCandidate.reset() }
            }
            ciaoLog.notice("Turn started in \(chatID, privacy: .public); visible \(self.visibleChatID ?? "none", privacy: .public)")
            var next = working[server.id] ?? []
            next.insert(chatID)
            setWorking(next, for: server.id)
        case .streamingDone(let chatID):
            var next = working[server.id] ?? []
            next.remove(chatID)
            setWorking(next, for: server.id)
            Task { await refreshFeed(server.id) }
        case .resultReady(let chatID, let title, let snippet, let workspace, let memoryPass, let quietLoopRun, let eventID):
            var next = working[server.id] ?? []
            next.remove(chatID)
            setWorking(next, for: server.id)
            let reply = selected?.id == server.id && chatID == visibleChatID ? reviewCandidate.reset() : nil
            Task {
                let feed = await refreshFeed(server.id)
                let needsInput = feed?.chats.first { $0.chatID == chatID }?.needsInput
                let needsYou = needsInput ?? false
                guard !memoryPass, !quietLoopRun else { return }
                // The chat on screen also answers with a haptic, even when
                // system notifications are turned off.
                let watching = server.id == selected?.id && chatID == visibleChatID
                    && ForegroundPresentationPolicy.isShowingInApp(notificationServer: server.id, foregroundSnapshot)
                if watching {
                    if !snippet.isEmpty && reviewCandidate.confirm(reply, needsInput: needsInput) {
                        review.recordReply()
                    }
                    (needsYou ? Haptic.warning : Haptic.success).play()
                }
                Notifications.postResult(server: server, chatID: chatID, title: title, snippet: snippet,
                                         workspace: workspace, needsYou: needsYou, eventID: eventID)
            }
        case .chatRead(let chatID):
            Notifications.clear(server: server.id, chatID: chatID)
            Task { await refreshFeed(server.id) }
        case .tasksChanged:
            // The engine says which board changed; every Tasks widget reloads
            // and re-reads its own workspace, as the tray does on the Mac.
            WidgetReloads.request(TaskGlance.kind)
        case .serverHealthAlert(let eventID, let title, let body):
            Notifications.postHealthAlert(server: server, eventID: eventID, title: title, body: body)
        case .ignored: break
        }
    }

    @discardableResult
    func refreshServerAlerts(_ id: UUID) async -> Bool {
        guard let server = servers.first(where: { $0.id == id }),
              let response = try? await CiaoClient(server: server).serverAlerts() else { return false }
        return Notifications.postHealthAlert(response, server: server)
    }

    @discardableResult
    func refreshFeed(_ id: UUID) async -> ChatFeed? {
        guard let server = servers.first(where: { $0.id == id }),
              let session = SessionVault.session(serverID: id) else { return nil }
        let directory = WidgetCache.directory(id, session: session)
        let previous = WidgetSnapshot.load(serverID: id, directory: directory)
        let generation = workingGeneration[id] ?? 0
        do {
            let feed = try await CiaoClient(server: server).chatFeed()
            guard SessionVault.session(serverID: id) == session else { return nil }
            let streamChanged = (workingGeneration[id] ?? 0) != generation
            let snapshot = WidgetSnapshot.applyFeedRefresh(
                feed,
                serverID: id,
                expectedWorkingRevision: previous?.workingRevision,
                preservingWorking: streamChanged ? (working[id] ?? []) : nil,
                now: Date(), directory: directory
            )
            working[id] = snapshot.working
            feeds[id] = feed
            WidgetReloads.request(WidgetSnapshot.kind)
            if id == selected?.id { Notifications.setBadge(feed.attentionCount) }
            return feed
        } catch {
            if case CiaoClientError.signedOut = error { WidgetReloads.request(WidgetSnapshot.kind, TaskGlance.kind, UsageGlance.kind, UsageLimits.kind) }
            return nil
        }
    }
}
