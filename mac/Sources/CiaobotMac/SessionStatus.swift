import CiaobotWidgetData
import Combine
import Foundation
import WebKit

extension QuickAction {
    @MainActor
    func dispatch(to view: WKWebView, target: URL) async throws -> Bool {
        try await view.callAsyncJavaScript("""
            if (location.href !== new URL(expected).href || document.hidden || window.__ciaobotQuickActionsReady !== true)
                return false;
            window.dispatchEvent(new CustomEvent('ciaobot-quick-action', { detail: { action } }));
            return true;
            """, arguments: ["expected": target.absoluteString, "action": rawValue],
            in: nil, contentWorld: .page) as? Bool == true
    }
}

struct QuickActionGate {
    private var action: QuickAction?
    private let navigation: AnyObject
    private let origin: Origin
    private let url: URL
    private var committed = false

    init(action: QuickAction, navigation: AnyObject, origin: Origin, url: URL) {
        self.action = action
        self.navigation = navigation
        self.origin = origin
        self.url = url
    }

    mutating func commit(_ token: AnyObject?) {
        committed = navigation === token
        if !committed { action = nil }
    }

    func matches(_ candidate: URL?) -> Bool {
        guard let candidate, let components = URLComponents(url: candidate, resolvingAgainstBaseURL: false),
              components.percentEncodedPath == url.path, components.query == nil, components.fragment == nil
        else { return false }
        return origin.navigation(candidate, userInitiated: false) == .inWindow
    }

    mutating func take(url: URL?, foreground: Bool, ready: Bool) -> QuickAction? {
        guard committed else { return nil }
        guard foreground, matches(url) else { action = nil; return nil }
        guard ready else { return nil }
        defer { action = nil }
        return action
    }
}

/// The only connection fact the menu bar is allowed to show. It is reported by
/// the connection screen after its credential-free probe succeeds and cleared
/// when that session is left or fails. It is not a sign-in state, a chat count,
/// a notification source, or a server-health claim.
@MainActor
final class AppSessionStatus: ObservableObject {
    enum Connection: Equatable {
        case disconnected
        case connected(String)
    }

    @Published private(set) var connection: Connection = .disconnected

    /// The exact origin the user selected, kept beside the display string so
    /// the tray can build only same-origin URLs. Nil while disconnected.
    private(set) var currentOrigin: Origin?
    /// The connection's own WebKit store. Never the default shared store.
    private(set) var dataStore: WKWebsiteDataStore?
    private(set) var tlsIdentity: LocalEngineTLSIdentity?
    /// The live main web view, used by native actions on the exact
    /// selected origin. Weak: closing or replacing the view clears it naturally.
    private(set) weak var webView: WKWebView?
    /// One selected chat path waiting for a web view to attach. It is cleared
    /// by a connection change and never claimed to have opened until loaded.
    private var pendingPicker: PinnedWidgetDestination?
    private var pendingChatURL: URL?
    /// Invalidates a queued attach load when a newer selection or connection
    /// change supersedes it.
    private var chatNavigationGeneration = 0
    private var quickActionTask: Task<Void, Never>?
    private(set) var quickActionID: UUID?
    private var quickActionRoute: NSKeyValueObservation?

    func cancelQuickAction() {
        quickActionRoute = nil
        quickActionTask?.cancel()
        quickActionTask = nil
        quickActionID = nil
    }

    /// A same-document pushState away and back is also a superseding navigation.
    private func watchQuickActionRoute(_ view: WKWebView, id: UUID, allowing move: (from: URL, to: URL)? = nil) {
        quickActionRoute = view.observe(\.url, options: [.old, .new]) { [weak self] _, change in
            guard change.oldValue != change.newValue else { return }
            if let move, change.oldValue == move.from, change.newValue == move.to { return }
            MainActor.assumeIsolated {
                if self?.quickActionID == id { self?.cancelQuickAction() }
            }
        }
    }

    func openQuickAction(_ action: QuickAction, server: String, targets: ShareTargetProviding,
                         deadline: ContinuousClock.Instant) {
        cancelQuickAction()
        pendingPicker = nil
        pendingChatURL = nil
        dropVoiceStart()
        chatNavigationGeneration += 1
        let id = UUID()
        quickActionID = id
        let coldStart = webView == nil
        quickActionTask = Task { [weak self] in
            await self?.runQuickAction(action, id: id, server: server, targets: targets,
                                       coldStart: coldStart, deadline: deadline)
            // The route guard also covers asynchronous permission and
            // analyzer preparation after the page has requested a listen.
            if self?.quickActionID == id { self?.quickActionTask = nil }
        }
    }

    /// Stay in the live PWA: Home drafts and pending files belong to this
    /// document. A missing, rejected or failed router call must never reload it.
    static func routeQuickChat(in view: WKWebView, from source: URL, chatID: String, target: URL) async -> Bool {
        (try? await view.callAsyncJavaScript("""
            if (document.hidden || location.href !== new URL(source).href ||
                typeof window.__ciaobotOpenQuickChat !== 'function') return false;
            const opened = await window.__ciaobotOpenQuickChat(chatID);
            return opened === true && !document.hidden && location.href === new URL(target).href;
            """, arguments: ["source": source.absoluteString, "chatID": chatID, "target": target.absoluteString],
            in: nil, contentWorld: .page) as? Bool) == true
    }

    private func runQuickAction(_ action: QuickAction, id: UUID, server: String, targets: ShareTargetProviding,
                                coldStart: Bool, deadline: ContinuousClock.Instant) async {
        // A cold launch may still be connecting. Never switch servers or
        // carry an intent through a sign-in, disconnect or replacement.
        while quickActionID == id, .now < deadline {
            if let current = targets.currentServerID, current != server { return }
            guard let view = webView, !view.isLoading, Self.foreground(view),
                  let coordinator = view.navigationDelegate as? WebWindow.Coordinator,
                  let generation = coordinator.currentGeneration,
                  let committed = coordinator.committedNavigation as? WKNavigation,
                  let origin = currentOrigin, coordinator.documentIsOnOrigin(view.url),
                  let source = view.url, targets.currentServerID == server else {
                try? await Task.sleep(for: .milliseconds(100))
                continue
            }
            guard source.path != "/login", source.path != "/onboarding" else { return }
            watchQuickActionRoute(view, id: id)
            @MainActor func unchanged() -> Bool {
                quickActionID == id && webView === view && currentOrigin == origin && .now < deadline &&
                    targets.currentServerID == server && Self.foreground(view) &&
                    view.url == source && coordinator.currentGeneration == generation
            }
            let script = "document.getElementById('ciao-app')?.dataset.workspaceName"
            let workspace = try? await view.evaluateJavaScript(script) as? String
            guard unchanged() else { return }
            guard let workspace, !workspace.isEmpty else {
                try? await Task.sleep(for: .milliseconds(100))
                guard unchanged() else { return }
                continue
            }
            guard let target = try? targets.target(for: server), target.origin == origin else { return }
            let client = ShareDelivery(transport: ShareHTTPClient.transport(for: target))
            guard let chat = try? await client.createGeneralChat(workspace: workspace), unchanged(),
                  (try? await view.evaluateJavaScript(script) as? String) == workspace, unchanged(),
                  let url = ChatLink.url(origin: origin, chatID: chat) else { return }
            let navigation: WKNavigation
            if coldStart {
                quickActionRoute = nil
                guard let load = view.load(URLRequest(url: url)) else { return }
                navigation = load
            } else {
                guard let destination = URL(string: url.path, relativeTo: source)?.absoluteURL else { return }
                watchQuickActionRoute(view, id: id, allowing: (source, destination))
                guard await Self.routeQuickChat(in: view, from: source, chatID: chat, target: url),
                      quickActionID == id, webView === view, currentOrigin == origin,
                      coordinator.committedNavigation(for: generation) === committed,
                      targets.currentServerID == server, view.url == destination, Self.foreground(view) else { return }
                navigation = committed
            }
            // Only the cold load is expected to start a new document.
            await dispatchQuickAction(action, id: id, view: view, coordinator: coordinator,
                                      generation: coldStart ? generation + 1 : generation,
                                      navigation: navigation, url: url, deadline: deadline)
            return
        }
    }

    private func dispatchQuickAction(_ action: QuickAction, id: UUID, view: WKWebView,
                                     coordinator: WebWindow.Coordinator, generation: Int, navigation: WKNavigation,
                                     url: URL, deadline: ContinuousClock.Instant) async {
        guard let origin = currentOrigin else { return }
        var gate = QuickActionGate(action: action, navigation: navigation, origin: origin, url: url)
        while quickActionID == id, .now < deadline {
            try? await Task.sleep(for: .milliseconds(100))
            guard quickActionID == id, webView === view, Self.foreground(view), .now < deadline else { return }
            guard !view.isLoading else { continue }
            guard coordinator.committedNavigation(for: generation) === navigation, gate.matches(view.url) else { return }
            if quickActionRoute == nil { watchQuickActionRoute(view, id: id) }
            let ready = try? await view.evaluateJavaScript("window.__ciaobotQuickActionsReady === true && !document.hidden") as? Bool
            guard quickActionID == id, webView === view, .now < deadline else { return }
            gate.commit(coordinator.committedNavigation(for: generation))
            guard let selected = gate.take(url: view.url, foreground: Self.foreground(view), ready: ready == true) else { continue }
            if selected != .chat {
                coordinator.activateQuickAction(selected) { [weak self, weak view, weak coordinator, gate] in
                    guard let self, let view else { return false }
                    return self.quickActionID == id && .now < deadline &&
                        self.currentOrigin == origin && self.webView === view && Self.foreground(view) &&
                        coordinator?.committedNavigation(for: generation) === navigation && gate.matches(view.url)
                }
            }
            if (try? await selected.dispatch(to: view, target: url)) != true, quickActionID == id {
                cancelQuickAction()
            }
            return
        }
    }

    private static func foreground(_ view: WKWebView) -> Bool {
        NSApp.isActive && view.window?.isKeyWindow == true && view.window?.isVisible == true &&
            view.window?.isMiniaturized == false && !view.isHiddenOrHasHiddenAncestor
    }

    /// A chat the New Chat panel created with Start voice mode. Once its
    /// document has loaded in the main view, the page is asked to open voice
    /// mode (`ciaobot-voice-start`, web/src/lib/voiceHandoff.ts). Any newer
    /// navigation request or connection change drops it.
    private var pendingVoiceStart: (chatID: String, url: URL)?
    private var voiceStartObservation: AnyObject?

    /// Event the PWA's main document listens for (web/src/lib/voiceHandoff.ts).
    static let voiceStartEvent = "ciaobot-voice-start"

    /// Seams for the voice handoff. Production observes `isLoading` and
    /// dispatches the event in the page world; tests replace them.
    var observeLoading: (WKWebView, @escaping @MainActor (Bool) -> Void) -> AnyObject = { webView, changed in
        webView.observe(\.isLoading, options: [.initial, .new]) { view, _ in
            let loading = view.isLoading
            MainActor.assumeIsolated { changed(loading) }
        }
    }
    var documentURL: (WKWebView) -> URL? = { $0.url }
    var dispatchVoiceStart: (WKWebView, String, String) -> Void = { webView, chatID, path in
        webView.callAsyncJavaScript(
            """
            if (location.pathname !== path) return;
            window.dispatchEvent(new CustomEvent(name, { detail: { chatId } }));
            """,
            arguments: ["name": AppSessionStatus.voiceStartEvent, "chatId": chatID, "path": path],
            in: nil, in: .page, completionHandler: nil
        )
    }

    /// The one place a chat URL is handed to this session's own view.
    /// Production calls `WKWebView.load`; tests replace it to observe the exact
    /// view and URL at that boundary. A test process cannot rely on WebKit
    /// delivering a navigation delegate callback before the assertion deadline,
    /// so the load decision itself has to be observable without a server.
    var loadChatURL: (WKWebView, URL) -> Void = { webView, url in
        webView.load(URLRequest(url: url))
    }

    var isConnected: Bool {
        if case .connected = connection { return true }
        return false
    }

    func reportConnected(_ origin: Origin, dataStore: WKWebsiteDataStore? = nil,
                          tlsIdentity: LocalEngineTLSIdentity? = nil) {
        if currentOrigin != nil { cancelQuickAction() }
        if currentOrigin?.canonicalKey != origin.canonicalKey {
            webView = nil
        }
        pendingPicker = nil
        pendingChatURL = nil
        dropVoiceStart()
        chatNavigationGeneration += 1
        currentOrigin = origin
        self.dataStore = dataStore
        self.tlsIdentity = tlsIdentity
        connection = .connected(origin.canonicalKey)
    }

    func reportDisconnected() {
        cancelQuickAction()
        pendingPicker = nil
        currentOrigin = nil
        dataStore = nil
        tlsIdentity = nil
        webView = nil
        pendingChatURL = nil
        dropVoiceStart()
        chatNavigationGeneration += 1
        connection = .disconnected
    }

    /// Called by the WebWindow once WebKit created the connection's view. A
    /// late callback from a replaced connection is refused by origin and by
    /// view identity.
    func attachWebView(_ webView: WKWebView, for origin: Origin) {
        guard currentOrigin?.canonicalKey == origin.canonicalKey else { return }
        self.webView = webView
        guard let url = pendingChatURL else { return }
        pendingChatURL = nil
        chatNavigationGeneration += 1
        let generation = chatNavigationGeneration
        // The representable loads its root after this callback; wait one turn
        // so the pending chat path is the last navigation. Re-check the
        // generation, origin, and that a live view still exists; a newer
        // selection or connection change supersedes this load.
        DispatchQueue.main.async { [weak self] in
            guard let self,
                  self.chatNavigationGeneration == generation,
                  self.currentOrigin?.canonicalKey == origin.canonicalKey,
                  let webView = self.webView else { return }
            self.loadChatURL(webView, url)
            self.watchVoiceStart(webView, url: url, generation: generation)
        }
    }

    /// Opens the intended chat in the existing in-app window. The URL is built
    /// from the selected origin and a single validated path segment; the web
    /// view's navigation delegate then re-checks it like any other navigation.
    /// If the view is not attached yet, the request is queued for the next
    /// attach on this same origin and reported as accepted, not as opened.
    /// `startVoice`: the New Chat panel's Start voice mode created the chat;
    /// its page opens voice mode once loaded.
    @discardableResult
    func openChat(chatID: String, startVoice: Bool = false) -> Bool {
        guard let origin = currentOrigin,
              let url = ChatLink.url(origin: origin, chatID: chatID) else { return false }
        openChatURL(url, voiceChatID: startVoice ? chatID : nil)
        return true
    }

    /// Ask the current page to open its project picker without navigating
    /// away from the current chat or discarding its draft.
    func openNewChat(workspace: String? = nil) {
        cancelQuickAction()
        guard let origin = currentOrigin, let webView, let url = webView.url,
              origin.navigation(url, userInitiated: false) == .inWindow else { return }
        webView.callAsyncJavaScript(
            """
            window.dispatchEvent(new CustomEvent('ciaobot-widget-new-chat', {
                cancelable: true, detail: { workspace }
            }));
            """,
            arguments: ["workspace": workspace as Any? ?? NSNull()],
            in: nil, in: .page, completionHandler: nil
        )
    }

    func openPinnedDestination(_ target: PinnedWidgetDestination) {
        guard currentOrigin == target.origin, target.expiresAt > Date() else { return }
        switch target.action {
        case .chat(let id): openChat(chatID: id)
        case .task(let workspace, let id): openWidgetTask(workspace: workspace, id: id)
        case .newChat: pendingPicker = target
        }
    }

    var canOpenMacSettings: Bool {
        guard let origin = currentOrigin, let webView, let url = webView.url,
              origin.navigation(url, userInitiated: false) == .inWindow,
              let coordinator = webView.navigationDelegate as? WebWindow.Coordinator else { return false }
        return coordinator.canOpenMacSettings
    }

    func openMacSettings() {
        guard canOpenMacSettings else { return }
        // Let the router run unsaved-edit guards instead of reloading the view.
        webView?.evaluateJavaScript("window.dispatchEvent(new Event('ciaobot-open-mac-settings'))")
    }

    func openWidgetTask(workspace: String, id: String?) {
        guard let origin = currentOrigin, let path = TaskGlance.path(workspace: workspace, task: id),
              let url = URL(string: path, relativeTo: origin.url)?.absoluteURL else { return }
        openChatURL(url)
    }

    /// Read with the current web view's own session; no credentials enter the widget group.
    func readWidgetTasks(workspace: String, completion: @escaping (TaskGlance?) -> Void) {
        guard let origin = currentOrigin, let webView, let url = webView.url,
              origin.navigation(url, userInitiated: false) == .inWindow else { completion(nil); return }
        webView.callAsyncJavaScript("""
            if (location.origin !== new URL(expected).origin) return null;
            const options = { credentials: 'same-origin', redirect: 'error', cache: 'no-store' };
            const [tasks, projects] = await Promise.all([
                fetch('/api/tasks?workspace=' + encodeURIComponent(workspace), options), fetch('/api/projects', options)
            ]);
            if (!tasks.ok || !projects.ok) return null;
            const board = await tasks.json();
            const names = Object.fromEntries((await projects.json()).filter(p => p.workspace === workspace).map(p => [p.project_id, p.name]));
            return JSON.stringify({ board, names });
            """, arguments: ["expected": origin.url.absoluteString, "workspace": workspace], in: nil, in: .defaultClient) { [weak self, weak webView] result in
            struct Payload: Decodable { let board: TaskGlance.Board; let names: [String: String] }
            guard let self, let webView, self.webView === webView, self.currentOrigin == origin,
                  case .success(let raw as String) = result,
                  let payload = try? JSONDecoder().decode(Payload.self, from: Data(raw.utf8)), payload.board.workspace == workspace
            else { completion(nil); return }
            completion(TaskGlance(board: payload.board, projects: payload.names))
        }
    }

    func readWidgetUsage(workspace: String, completion: @escaping (UsageGlance?) -> Void) {
        guard let origin = currentOrigin, let webView, let url = webView.url,
              origin.navigation(url, userInitiated: false) == .inWindow else { completion(nil); return }
        webView.callAsyncJavaScript("""
            if (location.origin !== new URL(expected).origin) return null;
            const response = await fetch('/api/stats?range=today&workspace=' + encodeURIComponent(workspace),
                { credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(20000) });
            if (!response.ok) return null;
            const data = await response.json();
            return JSON.stringify({ workspace: data.workspace, today: data.today });
            """, arguments: ["expected": origin.url.absoluteString, "workspace": workspace], in: nil, in: .defaultClient) { [weak self, weak webView] result in
            guard let self, let webView, self.webView === webView, self.currentOrigin == origin,
                  case .success(let raw as String) = result else { completion(nil); return }
            completion(UsageGlance.decode(Data(raw.utf8), workspace: workspace))
        }
    }

    func readWidgetWorkspace(completion: @escaping (String) -> Void) {
        guard let origin = currentOrigin, let webView, let url = webView.url,
              origin.navigation(url, userInitiated: false) == .inWindow else { return }
        webView.evaluateJavaScript("document.getElementById('ciao-app')?.dataset.workspaceName") {
            [weak self, weak webView] result, _ in
            guard let self, let webView, self.webView === webView,
                  self.currentOrigin == origin, let name = result as? String, !name.isEmpty else { return }
            if let target = self.pendingPicker {
                self.pendingPicker = nil
                if target.origin == origin, target.expiresAt > Date(), case .newChat(let workspace) = target.action {
                    self.openNewChat(workspace: workspace)
                }
            }
            completion(name)
        }
    }

    private func openChatURL(_ url: URL, voiceChatID: String? = nil) {
        cancelQuickAction()
        chatNavigationGeneration += 1
        dropVoiceStart()
        if let voiceChatID { pendingVoiceStart = (voiceChatID, url) }
        guard let webView else {
            pendingChatURL = url
            return
        }
        pendingChatURL = nil
        loadChatURL(webView, url)
        watchVoiceStart(webView, url: url, generation: chatNavigationGeneration)
    }

    private func dropVoiceStart() {
        pendingVoiceStart = nil
        voiceStartObservation = nil
    }

    /// Waits for the load that `loadChatURL` started to finish, then asks
    /// that document to start voice mode, once. A load that ends anywhere but
    /// the chat drops the request.
    private func watchVoiceStart(_ webView: WKWebView, url: URL, generation: Int) {
        guard let pending = pendingVoiceStart, pending.url == url, let origin = currentOrigin else { return }
        var sawLoading = false
        voiceStartObservation = observeLoading(webView) { [weak self, weak webView] loading in
            guard let self, let webView else { return }
            if loading {
                sawLoading = true
                return
            }
            guard sawLoading else { return }
            guard self.chatNavigationGeneration == generation, self.webView === webView,
                  self.currentOrigin == origin, let pending = self.pendingVoiceStart, pending.url == url else {
                return
            }
            // Released on the next turn, not inside its own callback.
            let finished = self.voiceStartObservation
            DispatchQueue.main.async { withExtendedLifetime(finished) {} }
            self.dropVoiceStart()
            guard let loaded = self.documentURL(webView),
                  origin.navigation(loaded, userInitiated: false) == .inWindow,
                  loaded.path == url.path else { return }
            self.dispatchVoiceStart(webView, pending.chatID, url.path)
        }
    }
}
