import SafariServices
import SwiftUI
import WebKit

extension ServerOrigin {
    func webSession(in cookies: [HTTPCookie]) -> SessionVault.Session? {
        let match = cookies.first {
            $0.name == SessionVault.cookieName && $0.domain.lowercased() == host
                && ($0.expiresDate.map { $0 > Date() } ?? true)
        }
        return match.map { SessionVault.Session(value: $0.value, expires: $0.expiresDate) }
    }

    func allowsBridge(mainFrame: Bool, scheme: String, host: String, port: Int) -> Bool {
        let standard = isSecure ? 443 : 80
        return mainFrame && scheme == self.scheme && host.lowercased() == self.host
            && (port == 0 ? standard : port) == (self.port ?? standard)
    }
}

/// The page colour and theme choice the web app paints with. A server too old to
/// publish its choice leaves `scheme` nil, so the app keeps the device setting.
struct PageAppearance: Equatable {
    let canvas: UIColor
    let scheme: ColorScheme?

    /// `canvas` is a computed CSS colour: `rgb(r, g, b)` with whole channels.
    init?(_ body: [String: Any]) {
        guard let css = body["canvas"] as? String, css.count <= 32,
              let match = css.wholeMatch(of: /rgb\((\d{1,3}), (\d{1,3}), (\d{1,3})\)/) else { return nil }
        let channels = [match.1, match.2, match.3].compactMap { Int($0) }
        guard channels.count == 3, channels.allSatisfy({ $0 <= 255 }) else { return nil }
        canvas = UIColor(red: CGFloat(channels[0]) / 255, green: CGFloat(channels[1]) / 255,
                         blue: CGFloat(channels[2]) / 255, alpha: 1)
        switch body["theme"] as? String {
        case "light": scheme = .light
        case "dark": scheme = .dark
        default: scheme = nil
        }
    }
}

/// One web view per server, each with its own persistent website data store,
/// so every server keeps its own sign-in and switching back is instant.
@MainActor
final class WebViewPool: NSObject {
    private var views: [UUID: WKWebView] = [:]
    private var voices: [UUID: VoiceBridge] = [:]
    var voiceBusy: Bool { voices.values.contains { $0.isRequestActive } }
    private var launch: QuickActionLaunch?

    func cancelQuickAction() {
        launch?.cancel()
        launch = nil
    }

    func stopVoice() {
        cancelQuickAction()
        voices.values.forEach { $0.stop() }
    }

    func backgroundVoice() {
        for view in views.values {
            (view.navigationDelegate as? NavigationDelegate)?.biometrics?.cancel()
        }
        cancelQuickAction()
        voices.values.forEach { $0.background() }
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
    func sessionChanged(_ session: SessionVault.Session?, for id: UUID) {
        (views[id]?.navigationDelegate as? NavigationDelegate)?.downloads?.sessionChanged(session)
    }
    private var observers: [UUID: CookieObserver] = [:]
    private var urlObservations: [UUID: NSKeyValueObservation] = [:]
    func webView(for server: Server) -> WKWebView {
        if let view = views[server.id] { return view }
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = WKWebsiteDataStore(forIdentifier: server.id)
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        let controller = configuration.userContentController
        let biometrics = Self.installNativeBridge(in: controller, server: server, homeSwitcher: { available in
            if available { AppModel.shared.serversWithHomeSwitcher.insert(server.id) }
            else { AppModel.shared.serversWithHomeSwitcher.remove(server.id) }
        }, appearance: { [weak self] appearance in
            AppModel.shared.pageAppearance[server.id] = appearance
            let page = self?.loadedView(for: server.id)
            page?.backgroundColor = appearance.canvas
            page?.underPageBackgroundColor = appearance.canvas
        }, language: { AppModel.shared.languageReported($0, by: server.id) }) { [weak self] page in
            self?.loadedView(for: server.id) === page && ServerStore.shared.server(id: server.id)?.origin == server.origin
        }
        let voice = VoiceBridge(server: server)
        voices[server.id] = voice
        controller.add(voice, name: "ciaoVoice")
        if VoiceEndpointAssets.available {
            controller.addUserScript(WKUserScript(source: "window.ciaoVoiceAutoSend = true",
                                                  injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        controller.addUserScript(WKUserScript(source: "window.ciaoVoicePhrases = true; window.ciaoVoicePause = true; window.ciaoManualVoice = true; window.ciaoVoiceTurns = true; window.ciaoBackgroundPlayback = true; window.ciaoIOSPlaybackControls = true",
                                              injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let intentWorld = WKContentWorld.world(name: VoiceBridge.intentWorldName)
        controller.add(voice, contentWorld: intentWorld, name: "ciaoVoiceIntent")
        controller.addUserScript(WKUserScript(source: VoiceBridge.intentScript,
                                              injectionTime: .atDocumentStart,
                                              forMainFrameOnly: true, in: intentWorld))
        controller.addUserScript(WKUserScript(source: Self.noZoomScript, injectionTime: .atDocumentEnd, forMainFrameOnly: true))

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
        delegate.biometrics = biometrics
        let paired: (WKWebView) -> Bool = { [weak self] page in
            let model = AppModel.shared
            return self?.loadedView(for: server.id) === page && model.selected?.id == server.id
                && model.selected?.origin == server.origin && model.pageState[server.id] == .ready
                && !model.showingAddServer && !model.showingServers
                && page.window?.windowScene?.activationState == .foregroundActive
                && page.url.map(server.origin.matches) == true
        }
        delegate.downloads = ViewerDownload(controller: controller, origin: server.origin, paired: paired)
        delegate.voiceModels = IOSVoiceModelBridge.install(on: controller, server: server, paired: paired)
        delegate.dictationModel = DictationModelBridge.install(in: controller) { page, origin in
            paired(page) && server.origin.allowsBridge(mainFrame: true, scheme: origin.protocol, host: origin.host, port: origin.port)
        }
        delegate.dictationModel?.source = MacVoiceSource(server: server)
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

        urlObservations[server.id] = Self.observeURL(of: view, voice: voice) { view, route in
            delegate.downloads?.locationChanged(to: route)
            delegate.biometrics?.locationChanged(to: route)
            guard AppModel.shared.selectedID == server.id || AppModel.shared.selected?.id == server.id else { return }
            AppModel.shared.visiblePageChanged(server: server.id, page: view)
        }
        AppModel.shared.pageChanged(.loading, for: server.id)
        view.load(URLRequest(url: server.origin.url))
        views[server.id] = view
        return view
    }

    static func observeURL(of view: WKWebView, voice: VoiceBridge,
                           changed: @escaping @MainActor (WKWebView, URL?) -> Void) -> NSKeyValueObservation {
        view.observe(\.url, options: [.new]) { view, change in
            let route = change.newValue ?? nil
            // WKWebView delivers URL KVO on the main thread. A second pushState
            // can replace view.url before the task runs, or before a listen
            // message arrives. Bind/revoke a Home tap on each actual transition.
            MainActor.assumeIsolated {
                if voice.activation.pendingHomeVoice { voice.locationChanged(to: route) }
            }
            Task { @MainActor in
                // Older queued callbacks must not bind or clear a newer tap.
                if !voice.activation.pendingHomeVoice { voice.locationChanged(to: view.url) }
                changed(view, route)
            }
        }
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
            let delegate = view.navigationDelegate as? NavigationDelegate
            delegate?.downloads?.cancel()
            delegate?.biometrics?.cancel()
            delegate?.dictationModel?.reset()
            delegate?.voiceModels?.reset()
            IOSVoiceModelBridge.uninstall(from: controller)
            DictationModelBridge.uninstall(from: controller)
            controller.removeScriptMessageHandler(forName: "ciaoVoice")
            controller.removeScriptMessageHandler(forName: "ciaoVoiceIntent",
                                                  contentWorld: .world(name: VoiceBridge.intentWorldName))
            controller.removeScriptMessageHandler(forName: "ciaobot")
            controller.removeScriptMessageHandler(forName: NativeLanguage.messageName)
            controller.removeScriptMessageHandler(forName: "ciaoServerLabel", contentWorld: .page)
            controller.removeScriptMessageHandler(forName: "ciaoBiometrics", contentWorld: .page)
            controller.removeScriptMessageHandler(forName: "ciaoNotifications", contentWorld: .page)
            if let observer = observers[serverID] { view.configuration.websiteDataStore.httpCookieStore.remove(observer) }
        }
        observers[serverID] = nil
        urlObservations[serverID] = nil
        WKWebsiteDataStore.remove(forIdentifier: serverID) { _ in }
    }

    @discardableResult
    static func installNativeBridge(in controller: WKUserContentController, server: Server,
                                    store: ServerStore = .shared, homeSwitcher: @escaping (Bool) -> Void,
                                    appearance: @escaping (PageAppearance) -> Void = { _ in },
                                    language: @escaping (Any) -> Void = { _ in },
                                    paired: @escaping (WKWebView) -> Bool) -> BiometricLogin {
        let bridge = NativeReplyBridge(server: server, store: store, paired: paired)
        let biometrics = BiometricLogin(server: server, paired: paired)
        controller.addScriptMessageHandler(biometrics, contentWorld: .page, name: "ciaoBiometrics")
        controller.addScriptMessageHandler(bridge, contentWorld: .page, name: "ciaoNotifications")
        controller.addScriptMessageHandler(bridge, contentWorld: .page, name: "ciaoServerLabel")
        controller.add(ScriptBridge(origin: server.origin, paired: paired, homeSwitcher: homeSwitcher,
                                    appearance: appearance), name: "ciaobot")
        controller.add(LanguageBridge(origin: server.origin, paired: paired, report: language), name: NativeLanguage.messageName)
        controller.addUserScript(WKUserScript(source: bridgeScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        controller.addUserScript(WKUserScript(source: homeSwitcherScript, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        controller.addUserScript(WKUserScript(source: appearanceScript, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        return biometrics
    }

    static func notifyServerRename(in page: WKWebView) {
        page.evaluateJavaScript("window.dispatchEvent(new Event('ciaobot-native-server'))")
    }

    private static let homeSwitcherScript = """
    (() => {
      let previous;
      const update = () => {
        const homeSwitcher = !!document.querySelector('[data-ios-home-switcher]');
        if (previous === homeSwitcher) return;
        previous = homeSwitcher;
        window.webkit.messageHandlers.ciaobot.postMessage({homeSwitcher});
      };
      new MutationObserver(update).observe(document, {
        childList: true, subtree: true, attributeFilter: ['data-ios-home-switcher']
      });
      update();
    })();
    """

    /// Reports what the page paints rather than a theme name, so built-in and
    /// custom themes need no list here and older servers work too.
    private static let appearanceScript = """
    (() => {
      let previous;
      const update = () => {
        const canvas = getComputedStyle(document.body).backgroundColor;
        const theme = document.documentElement.dataset.themeChoice || '';
        if (previous === canvas + theme) return;
        previous = canvas + theme;
        window.webkit.messageHandlers.ciaobot.postMessage({canvas, theme});
      };
      new MutationObserver(update).observe(document.documentElement, {
        attributes: true, attributeFilter: ['class', 'style', 'data-color-theme', 'data-theme-choice']
      });
      window.addEventListener('load', update);
      update();
    })();
    """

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
        serverLabel: async () => window.webkit.messageHandlers.ciaoServerLabel.postMessage(null),
        biometricLogin: async (labelOnly = false) => window.webkit.messageHandlers.ciaoBiometrics.postMessage(labelOnly ? true : null),
        offerBiometrics: async (password) => window.webkit.messageHandlers.ciaoBiometrics.postMessage(password),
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
            let session = server.origin.webSession(in: cookies)
            Task { @MainActor in AppModel.shared.sessionChanged(session, for: server.id) }
        }
    }
}

@MainActor
private final class NativeReplyBridge: NSObject, WKScriptMessageHandlerWithReply {
    let server: Server
    let store: ServerStore
    let paired: (WKWebView) -> Bool
    init(server: Server, store: ServerStore, paired: @escaping (WKWebView) -> Bool) {
        self.server = server
        self.store = store
        self.paired = paired
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        let frame = message.frameInfo
        let origin = frame.securityOrigin
        let readsLabel = message.name == "ciaoServerLabel"
        guard server.origin.allowsBridge(mainFrame: frame.isMainFrame, scheme: origin.protocol,
                                         host: origin.host, port: origin.port),
              let page = message.webView, paired(page),
              page.url.map(server.origin.matches) == true else {
            replyHandler(readsLabel ? "" : "unavailable", nil)
            return
        }
        if readsLabel {
            let saved = store.server(id: server.id)
            replyHandler(saved?.origin == server.origin ? saved?.label : "", nil)
            return
        }
        let model = AppModel.shared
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
        case .enable: (title, button) = (tr("Turn on chat notifications?"), tr("Turn On"))
        case .disable: (title, button) = (tr("Turn off chat notifications?"), tr("Turn Off"))
        case .openSettings: (title, button) = (tr("Open iOS notification settings?"), tr("Open Settings"))
        case .status: return false
        }
        var message = tr("Notification settings apply to all Ciaobot servers on this device.")
        if action == .disable { message += " " + tr("This also clears existing notifications and the app badge.") }
        return await withCheckedContinuation { reply in
            let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: tr("Cancel"), style: .cancel) { _ in reply.resume(returning: false) })
            alert.addAction(UIAlertAction(title: button, style: action == .disable ? .destructive : .default) { _ in
                reply.resume(returning: true)
            })
            presenter.present(alert, animated: true)
        }
    }
}

@MainActor
private final class ScriptBridge: NSObject, WKScriptMessageHandler {
    let origin: ServerOrigin
    let paired: (WKWebView) -> Bool
    let homeSwitcher: (Bool) -> Void
    let appearance: (PageAppearance) -> Void
    init(origin: ServerOrigin, paired: @escaping (WKWebView) -> Bool, homeSwitcher: @escaping (Bool) -> Void,
         appearance: @escaping (PageAppearance) -> Void) {
        self.origin = origin
        self.paired = paired
        self.homeSwitcher = homeSwitcher
        self.appearance = appearance
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let frame = message.frameInfo
        let source = frame.securityOrigin
        guard origin.allowsBridge(mainFrame: frame.isMainFrame, scheme: source.protocol, host: source.host, port: source.port),
              let page = message.webView, paired(page), page.url.map(origin.matches) == true,
              let body = message.body as? [String: Any] else { return }
        if let available = body["homeSwitcher"] as? Bool {
            homeSwitcher(available)
        } else if let painted = PageAppearance(body) {
            appearance(painted)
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

/// The page's interface language, which native text and the widgets follow.
@MainActor
private final class LanguageBridge: NSObject, WKScriptMessageHandler {
    let origin: ServerOrigin
    let paired: (WKWebView) -> Bool
    let report: (Any) -> Void
    init(origin: ServerOrigin, paired: @escaping (WKWebView) -> Bool, report: @escaping (Any) -> Void) {
        self.origin = origin
        self.paired = paired
        self.report = report
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let frame = message.frameInfo
        let source = frame.securityOrigin
        guard origin.allowsBridge(mainFrame: frame.isMainFrame, scheme: source.protocol, host: source.host, port: source.port),
              let page = message.webView, paired(page), page.url.map(origin.matches) == true else { return }
        report(message.body)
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
    weak var biometrics: BiometricLogin?
    weak var dictationModel: DictationModelBridge?
    weak var voiceModels: IOSVoiceModelBridge?
    weak var launch: QuickActionLaunch?
    var downloads: ViewerDownload?
    init(origin: ServerOrigin, serverID: UUID) {
        self.origin = origin
        self.serverID = serverID
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        if ViewerDownload.isOriginal(url) { return .cancel }
        if url.scheme == "about" || url.scheme == "blob" || url.scheme == "data" { return .allow }
        if origin.matches(url) { return .allow }
        if action.targetFrame?.isMainFrame == false && action.navigationType == .other { return .allow }
        open(url)
        return .cancel
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url {
            guard !ViewerDownload.isOriginal(url) else { return nil }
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
            await MainActor.run { AppModel.shared.pageFailed(.notAnswering(origin), for: serverID) }
            return .cancel
        }
        return .allow
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        biometrics?.cancel()
        downloads?.cancel()
        launch?.started(navigation)
        dictationModel?.reset()
        voiceModels?.reset()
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
                AppModel.shared.pageFailed(.notAnswering(origin), for: serverID)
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
        let reason: PageFailure
        switch code {
        case NSURLErrorNotConnectedToInternet: reason = .offline
        case NSURLErrorAppTransportSecurityRequiresSecureConnection: reason = .insecure
        case NSURLErrorCannotFindHost, NSURLErrorCannotConnectToHost, NSURLErrorTimedOut: reason = .unreachable(origin)
        case NSURLErrorServerCertificateUntrusted, NSURLErrorServerCertificateHasBadDate, NSURLErrorServerCertificateHasUnknownRoot: reason = .untrusted
        default: reason = .other(error.localizedDescription)
        }
        Task { @MainActor in
            guard AppModel.shared.pageState[serverID] != .ready else { return }
            AppModel.shared.pageChanged(.failed(reason), for: serverID)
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
