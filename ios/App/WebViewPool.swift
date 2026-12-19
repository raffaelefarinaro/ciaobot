import SafariServices
import SwiftUI
import WebKit

extension ServerOrigin {
    func allowsBridge(mainFrame: Bool, scheme: String, host: String, port: Int) -> Bool {
        let standard = isSecure ? 443 : 80
        return mainFrame && scheme == self.scheme && host.lowercased() == self.host
            && (port == 0 ? standard : port) == (self.port ?? standard)
    }
}

/// One web view per server, each with its own persistent website data store,
/// so every server keeps its own sign-in and switching back is instant.
@MainActor
final class WebViewPool: NSObject {
    private var views: [UUID: WKWebView] = [:]
    private var voices: [UUID: VoiceBridge] = [:]
    private var launch: QuickActionLaunch?

    func cancelQuickAction() {
        launch?.cancel()
        launch = nil
    }

    func stopVoice() {
        cancelQuickAction()
        voices.values.forEach { $0.stop() }
    }

    func interruptQuickAction() {
        cancelQuickAction()
        voices.values.forEach { $0.interruptQuickAction() }
    }

    func start(_ action: QuickAction, on server: Server, deadline: ContinuousClock.Instant) {
        cancelQuickAction()
        let page = webView(for: server)
        guard let delegate = page.navigationDelegate as? NavigationDelegate,
              let voice = voices[server.id] else { return }
        let request = QuickActionLaunch()
        launch = request
        delegate.launch = request
        request.start(action, server: server, page: page, voice: voice, deadline: deadline) { [weak self, weak request] in
            if self?.launch === request { self?.launch = nil }
        }
    }
    func loadedView(for id: UUID) -> WKWebView? { views[id] }
    private var observers: [UUID: CookieObserver] = [:]
    private var urlObservations: [UUID: NSKeyValueObservation] = [:]
    func webView(for server: Server) -> WKWebView {
        if let view = views[server.id] { return view }
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = WKWebsiteDataStore(forIdentifier: server.id)
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        let controller = configuration.userContentController
        controller.add(ScriptBridge(serverID: server.id), name: "ciaobot")
        Self.installNotificationBridge(in: controller, server: server) { [weak self] page in
            self?.loadedView(for: server.id) === page && ServerStore.shared.server(id: server.id)?.origin == server.origin
        }
        let voice = VoiceBridge(server: server)
        voices[server.id] = voice
        controller.add(voice, name: "ciaoVoice")
        controller.addUserScript(WKUserScript(source: "window.ciaoVoicePhrases = true",
                                              injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let intentWorld = WKContentWorld.world(name: VoiceBridge.intentWorldName)
        controller.add(voice, contentWorld: intentWorld, name: "ciaoVoiceIntent")
        controller.addUserScript(WKUserScript(source: VoiceBridge.intentScript,
                                              injectionTime: .atDocumentStart,
                                              forMainFrameOnly: true, in: intentWorld))
        Self.installScripts(in: controller)

        let view = WKWebView(frame: .zero, configuration: configuration)
        // The edge swipe belongs to the PWA, which opens its sidebar with it.
        view.allowsBackForwardNavigationGestures = false
        view.isInspectable = true
        view.scrollView.contentInsetAdjustmentBehavior = .never
        view.scrollView.bouncesZoom = false
        view.isOpaque = false
        view.backgroundColor = UIColor(named: "CanvasColor")
        view.underPageBackgroundColor = UIColor(named: "CanvasColor")
        let delegate = NavigationDelegate(origin: server.origin, serverID: server.id)
        delegate.voice = voice
        objc_setAssociatedObject(view, &NavigationDelegate.key, delegate, .OBJC_ASSOCIATION_RETAIN)
        view.navigationDelegate = delegate
        view.uiDelegate = delegate

        let observer = CookieObserver(server: server)
        configuration.websiteDataStore.httpCookieStore.add(observer)
        observer.read(from: configuration.websiteDataStore.httpCookieStore)
        observers[server.id] = observer
        let store = configuration.websiteDataStore.httpCookieStore
        delegate.onFinish = { [weak observer] in observer?.read(from: store) }

        urlObservations[server.id] = view.observe(\.url, options: [.new]) { view, _ in
            Task { @MainActor in
                voice.locationChanged(to: view.url)
                guard AppModel.shared.selectedID == server.id || AppModel.shared.selected?.id == server.id else { return }
                AppModel.shared.visibleChatID = Self.chatID(in: view.url)
            }
        }
        AppModel.shared.pageChanged(.loading, for: server.id)
        view.load(URLRequest(url: server.origin.url))
        views[server.id] = view
        return view
    }

    func reloadFromOrigin(_ serverID: UUID) {
        guard let server = ServerStore.shared.server(id: serverID) else { return }
        webView(for: server).load(URLRequest(url: server.origin.url))
    }

    func navigate(_ serverID: UUID?, path: String) {
        cancelQuickAction()
        guard let serverID, let server = ServerStore.shared.server(id: serverID) else { return }
        let view = webView(for: server)
        let target = URL(string: server.origin.description + path) ?? server.origin.url
        // The PWA is a single-page app: a same-document route change keeps its
        // state and socket; a full load is only needed when it is not up yet.
        if !view.isLoading, !path.contains("?"), view.url.map(server.origin.matches) == true {
            let js = "window.history.pushState({}, '', \(Self.jsString(path))); window.dispatchEvent(new PopStateEvent('popstate'));"
            view.evaluateJavaScript(js)
        } else {
            view.load(URLRequest(url: target))
        }
    }

    func reload(_ serverID: UUID) {
        views[serverID]?.reload()
    }

    func discard(_ serverID: UUID) {
        if AppModel.shared.selected?.id == serverID { cancelQuickAction() }
        voices.removeValue(forKey: serverID)?.stop()
        if let view = views.removeValue(forKey: serverID) {
            let controller = view.configuration.userContentController
            controller.removeScriptMessageHandler(forName: "ciaoVoice")
            controller.removeScriptMessageHandler(forName: "ciaoVoiceIntent",
                                                  contentWorld: .world(name: VoiceBridge.intentWorldName))
            controller.removeScriptMessageHandler(forName: "ciaobot")
            controller.removeScriptMessageHandler(forName: "ciaoNotifications", contentWorld: .page)
            if let observer = observers[serverID] { view.configuration.websiteDataStore.httpCookieStore.remove(observer) }
        }
        observers[serverID] = nil
        urlObservations[serverID] = nil
        WKWebsiteDataStore.remove(forIdentifier: serverID) { _ in }
    }

    static func installNotificationBridge(in controller: WKUserContentController, server: Server,
                                          paired: @escaping (WKWebView) -> Bool) {
        controller.addScriptMessageHandler(NotificationBridge(server: server, paired: paired),
                                           contentWorld: .page, name: "ciaoNotifications")
        controller.addUserScript(WKUserScript(source: bridgeScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    private static func installScripts(in controller: WKUserContentController) {
        if let url = Bundle.main.url(forResource: "SidebarServer", withExtension: "js"),
           let script = try? String(contentsOf: url, encoding: .utf8) {
            controller.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        }
        controller.addUserScript(WKUserScript(source: noZoomScript, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
    }

    static func chatID(in url: URL?) -> String? {
        guard let parts = url?.pathComponents, parts.count == 3, parts[1] == "chat", ChatSummary.isValidID(parts[2]) else { return nil }
        return parts[2]
    }

    private static func jsString(_ value: String) -> String {
        let data = try? JSONSerialization.data(withJSONObject: [value])
        let array = data.flatMap { String(data: $0, encoding: .utf8) } ?? "[\"/\"]"
        return String(array.dropFirst().dropLast())
    }

    /// An app, not a page: no pinch zoom and no zoom-in when a small input
    /// takes focus. WKWebView honours the viewport limits by default.
    private static let noZoomScript = """
    (() => {
      let meta = document.querySelector('meta[name=viewport]');
      if (!meta) { meta = document.createElement('meta'); meta.name = 'viewport'; document.head.appendChild(meta); }
      const kept = (meta.content || 'width=device-width, initial-scale=1').split(',').map((part) => part.trim())
        .filter((part) => part && !/^(maximum-scale|minimum-scale|user-scalable)=/.test(part));
      meta.content = kept.concat(['maximum-scale=1', 'user-scalable=no']).join(', ');
    })();
    """

    /// Only a fixed vocabulary is accepted; nothing else crosses the bridge.
    private static let bridgeScript = """
    (() => {
      const post = (message) => { try { window.webkit.messageHandlers.ciaobot.postMessage(message) } catch (_) {} };
      window.ciaobotNative = Object.freeze({
        platform: 'ios',
        haptic: (kind) => post({ haptic: String(kind) }),
        switchServer: () => post({ action: 'switchServer' }),
        notifications: async (action) => {
          try { return await window.webkit.messageHandlers.ciaoNotifications.postMessage(action) }
          catch (_) { return 'unavailable' }
        },
      });
      document.documentElement.classList.add('ciaobot-ios');
    })();
    """
}

/// Copies the `ciao_session` cookie into the shared keychain whenever the web
/// view's cookie jar changes, and removes it on sign-out.
private final class CookieObserver: NSObject, WKHTTPCookieStoreObserver {
    let server: Server
    init(server: Server) { self.server = server }

    func cookiesDidChange(in cookieStore: WKHTTPCookieStore) { read(from: cookieStore) }

    func read(from cookieStore: WKHTTPCookieStore) {
        cookieStore.getAllCookies { [server] cookies in
            ciaoLog.debug("Cookies for \(server.origin.host, privacy: .public): \(cookies.map { "\($0.name)@\($0.domain)" }.joined(separator: ","), privacy: .public)")
            let match = cookies.first {
                $0.name == SessionVault.cookieName && $0.domain.lowercased() == server.origin.host
                    && ($0.expiresDate.map { $0 > Date() } ?? true)
            }
            let session = match.map { SessionVault.Session(value: $0.value, expires: $0.expiresDate) }
            Task { @MainActor in AppModel.shared.sessionChanged(session, for: server.id) }
        }
    }
}

@MainActor
private final class NotificationBridge: NSObject, WKScriptMessageHandlerWithReply {
    let server: Server
    let paired: (WKWebView) -> Bool
    init(server: Server, paired: @escaping (WKWebView) -> Bool) {
        self.server = server
        self.paired = paired
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        let frame = message.frameInfo
        let origin = frame.securityOrigin
        let model = AppModel.shared
        guard server.origin.allowsBridge(mainFrame: frame.isMainFrame, scheme: origin.protocol,
                                         host: origin.host, port: origin.port),
              let page = message.webView, paired(page),
              page.url.map(server.origin.matches) == true else {
            replyHandler("unavailable", nil)
            return
        }
        func active() -> Bool {
            ForegroundPresentationPolicy.isShowingInApp(notificationServer: server.id, model.foregroundSnapshot)
                && paired(page)
                && page.window?.isKeyWindow == true && !page.isLoading
                && page.window?.windowScene?.activationState == .foregroundActive
                && page.url.map(server.origin.matches) == true
        }
        guard let action = NotificationAction(message.body, active: active()) else {
            replyHandler("unavailable", nil)
            return
        }
        Task { @MainActor in
            let result = await Notifications.perform(action, active: active, session: {
                SessionVault.session(serverID: self.server.id)
            }) {
                await self.confirm(action, on: page)
            }
            replyHandler(result, nil)
        }
    }

    // WKScriptMessage has no public user-activation flag. Require a tap outside
    // web content so even an authenticated page cannot change another server's
    // notification delivery using a scripted click.
    private func confirm(_ action: NotificationAction, on page: WKWebView) async -> Bool {
        guard let presenter = page.window?.rootViewController, presenter.presentedViewController == nil,
              presenter.viewIfLoaded?.window === page.window else { return false }
        let title: String
        let button: String
        switch action {
        case .enable: (title, button) = ("Turn on chat notifications?", "Turn On")
        case .disable: (title, button) = ("Turn off chat notifications?", "Turn Off")
        case .openSettings: (title, button) = ("Open iOS notification settings?", "Open Settings")
        case .status: return false
        }
        var message = "Notification settings apply to all Ciaobot servers on this device."
        if action == .disable { message += " This also clears existing notifications and the app badge." }
        return await withCheckedContinuation { reply in
            let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in reply.resume(returning: false) })
            alert.addAction(UIAlertAction(title: button, style: action == .disable ? .destructive : .default) { _ in
                reply.resume(returning: true)
            })
            presenter.present(alert, animated: true)
        }
    }
}

private final class ScriptBridge: NSObject, WKScriptMessageHandler {
    let serverID: UUID
    init(serverID: UUID) { self.serverID = serverID }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame,
              let origin = ServerStore.shared.server(id: serverID)?.origin,
              message.frameInfo.securityOrigin.host.lowercased() == origin.host,
              let body = message.body as? [String: Any] else { return }
        if let available = body["sidebarServers"] as? Bool {
            Task { @MainActor in
                if available { AppModel.shared.sidebarServers.insert(serverID) }
                else { AppModel.shared.sidebarServers.remove(serverID) }
            }
        } else if body["action"] as? String == "switchServer" {
            Task { @MainActor in
                Haptic.selection.play()
                AppModel.shared.showingServers = true
            }
        } else if let kind = (body["haptic"] as? String).flatMap(Haptic.init(rawValue:)) {
            Task { @MainActor in kind.play() }
        }
    }
}

/// Keeps navigation on the server's own origin. Links elsewhere open in an
/// in-app Safari view; `mailto:`, `tel:` and similar go to the system.
private final class NavigationDelegate: NSObject, WKNavigationDelegate, WKUIDelegate {
    static var key = 0
    let origin: ServerOrigin
    let serverID: UUID
    var onFinish: (() -> Void)?
    weak var voice: VoiceBridge?
    weak var launch: QuickActionLaunch?
    init(origin: ServerOrigin, serverID: UUID) {
        self.origin = origin
        self.serverID = serverID
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        if url.scheme == "about" || url.scheme == "blob" || url.scheme == "data" { return .allow }
        if origin.matches(url) { return .allow }
        if action.targetFrame?.isMainFrame == false && action.navigationType == .other { return .allow }
        open(url)
        return .cancel
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url {
            if origin.matches(url) { webView.load(action.request) } else { open(url) }
        }
        return nil
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        // A gateway error for the page itself (Tailscale serve with Ciaobot
        // off answers 502) is a server that's down, not a page to show.
        if navigationResponse.isForMainFrame, let http = navigationResponse.response as? HTTPURLResponse,
           http.statusCode >= 500 {
            let (serverID, origin) = (serverID, origin)
            await MainActor.run { AppModel.shared.pageFailed(ServerProbe.downReason(origin), for: serverID) }
            return .cancel
        }
        return .allow
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        launch?.started(navigation)
        voice?.stop()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        launch?.finished(navigation, in: webView)
        // The cookie observer can miss a cookie set by a redirect, so the
        // sign-in is re-read whenever a page finishes loading.
        onFinish?()
        let (serverID, origin) = (serverID, origin)
        Task { @MainActor in
            // A cached shell can finish loading with Ciaobot off, leaving an
            // empty page: only call it ready once the server answers.
            if await ServerProbe.isUp(origin) {
                AppModel.shared.pageChanged(.ready, for: serverID)
            } else {
                AppModel.shared.pageFailed(ServerProbe.downReason(origin), for: serverID)
            }
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        launch?.failed(navigation)
        report(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        launch?.failed(navigation)
        report(error)
    }

    private func report(_ error: Error) {
        let code = (error as NSError).code
        // A navigation the page replaced or that a policy cancelled is not a failure.
        guard code != NSURLErrorCancelled, code != 102 else { return }
        let message: String
        switch code {
        case NSURLErrorNotConnectedToInternet: message = "This phone is offline."
        case NSURLErrorAppTransportSecurityRequiresSecureConnection:
            message = "iOS only allows plain HTTP to addresses on your local network. Use the HTTPS (Tailscale) address."
        case NSURLErrorCannotFindHost, NSURLErrorCannotConnectToHost, NSURLErrorTimedOut:
            message = origin.isSecure ? "Make sure Tailscale is on and the computer is awake." : "Make sure this phone is on the same network as the computer."
        case NSURLErrorServerCertificateUntrusted, NSURLErrorServerCertificateHasBadDate, NSURLErrorServerCertificateHasUnknownRoot:
            message = "Its certificate isn't trusted by this phone."
        default: message = error.localizedDescription
        }
        Task { @MainActor in
            guard AppModel.shared.pageState[serverID] != .ready else { return }
            AppModel.shared.pageChanged(.failed(message), for: serverID)
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        launch?.cancel()
        voice?.stop()
        // iOS reclaimed the page's process (common after time in the
        // background). The view stays blank until a reload commits, so cover it
        // again: if the server is down, the reload's failure shows the reason
        // and Try Again instead of an empty screen.
        Task { @MainActor in AppModel.shared.pageLost(serverID) }
        webView.reload()
    }

    @MainActor
    private func open(_ url: URL) {
        if url.scheme == "http" || url.scheme == "https" {
            let safari = SFSafariViewController(url: url)
            UIApplication.shared.topViewController?.present(safari, animated: true)
        } else {
            UIApplication.shared.open(url)
        }
    }
}

extension UIApplication {
    var topViewController: UIViewController? {
        var top = connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first?.rootViewController
        while let presented = top?.presentedViewController { top = presented }
        return top
    }
}

struct ServerWebView: UIViewRepresentable {
    let server: Server
    let pool: WebViewPool

    func makeUIView(context: Context) -> UIView {
        let container = UIView()
        container.backgroundColor = UIColor(named: "CanvasColor")
        attach(to: container)
        return container
    }

    func updateUIView(_ container: UIView, context: Context) {
        attach(to: container)
    }

    private func attach(to container: UIView) {
        let view = pool.webView(for: server)
        guard view.superview !== container else { return }
        container.subviews.forEach { $0.removeFromSuperview() }
        view.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(view)
        NSLayoutConstraint.activate([
            view.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            view.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            view.topAnchor.constraint(equalTo: container.topAnchor),
            view.bottomAnchor.constraint(equalTo: container.bottomAnchor),
        ])
    }
}
