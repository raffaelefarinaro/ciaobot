import AppKit
import CiaobotWidgetData
import Combine
import WebKit

/// What the `/quick` page says about itself in a `hello`.
enum QuickPageState: String, Equatable {
    case checking, ready, unreachable, loadFailed, signIn
}

/// One validated `ciaobotQuickPanel` page message.
enum QuickPanelMessage: Equatable {
    case hello(state: QuickPageState)
    case resize(height: CGFloat)
    case close
    case sending
    case sendFailed
    /// `voice`: the page's Start voice mode created the chat; the main window
    /// opens it in voice mode.
    case created(chatID: String, voice: Bool = false)
    case needsSignIn

    /// The only decoder. Exact key sets; anything else is nil.
    ///   {type:"hello", v:1, state:<QuickPageState raw value>}  {type:"resize", height:<finite number 1...10000>}
    ///   {type:"close"}  {type:"sending"}  {type:"sendFailed"}
    ///   {type:"created", chatId:<ChatLink.isValidChatID>[, voice:<boolean>]}  {type:"needsSignIn"}
    /// Numbers must be NSNumber and not CFBoolean; strings must be String.
    static func decode(_ body: Any) -> QuickPanelMessage? {
        guard let payload = body as? [String: Any], let type = payload["type"] as? String else { return nil }
        switch type {
        case "hello":
            guard payload.count == 3, let v = number(payload["v"]), v.intValue == 1, v.doubleValue == 1,
                  let raw = payload["state"] as? String, let state = QuickPageState(rawValue: raw) else { return nil }
            return .hello(state: state)
        case "resize":
            guard payload.count == 2, let height = number(payload["height"]) else { return nil }
            let value = height.doubleValue
            guard value.isFinite, (1...10_000).contains(value) else { return nil }
            return .resize(height: CGFloat(value))
        case "close":
            return payload.count == 1 ? .close : nil
        case "sending":
            return payload.count == 1 ? .sending : nil
        case "sendFailed":
            return payload.count == 1 ? .sendFailed : nil
        case "needsSignIn":
            return payload.count == 1 ? .needsSignIn : nil
        case "created":
            guard let chatID = payload["chatId"] as? String, ChatLink.isValidChatID(chatID) else { return nil }
            if payload.count == 2 { return .created(chatID: chatID) }
            guard payload.count == 3, let voice = boolean(payload["voice"]) else { return nil }
            return .created(chatID: chatID, voice: voice)
        default:
            return nil
        }
    }

    /// A JavaScript boolean and nothing else; a number is refused.
    private static func boolean(_ value: Any?) -> Bool? {
        guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
        return number.boolValue
    }

    /// A JavaScript number and nothing else; a boolean is refused.
    private static func number(_ value: Any?) -> NSNumber? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        return number
    }
}

enum QuickPanelLayout {
    static let width: CGFloat = 680
    static let minHeight: CGFloat = 72
    /// The page height before its first `resize`.
    static let initialHeight: CGFloat = 132
    /// Every native state (`.loading`, `.signIn`, `.unreachable`).
    static let nativeRowHeight: CGFloat = 72
    /// Above the page's 460 pt layer height.
    static let maxHeight: CGFloat = 520
    /// Gap above the bottom of the visible frame (and the Dock when shown).
    static let bottomInset: CGFloat = 16
    /// The page's desktop composer radius (`--radius-composer` in web/src/styles/app.css).
    static let composerRadius: CGFloat = 15
    /// The page's padding around the composer (`.quick-entry`, `--space-5`).
    static let pageInset: CGFloat = 24

    /// Concentric with the composer across its side and bottom inset (its radius
    /// plus the page's inset), capped at half the height so a short native row
    /// reads as a capsule. The top corners surround the wordmark header instead.
    static func cornerRadius(height: CGFloat) -> CGFloat {
        min(composerRadius + pageInset, max(height, 0) / 2)
    }
}

enum QuickPanelLink {
    static let path = "/quick"

    /// `<origin>/quick`, with no query or fragment.
    static func url(origin: Origin) -> URL? {
        guard var components = URLComponents(url: origin.url, resolvingAgainstBaseURL: false) else { return nil }
        components.percentEncodedPath = path
        components.percentEncodedQuery = nil
        components.fragment = nil
        guard let url = components.url, origin.navigation(url, userInitiated: false) == .inWindow else { return nil }
        return url
    }

    /// Exactly `<origin>/quick`: `/quick?` (an empty query) is refused too.
    static func isQuickURL(_ url: URL?, origin: Origin) -> Bool {
        guard let url, origin.navigation(url, userInitiated: false) == .inWindow,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return false }
        return components.percentEncodedPath == path && components.query == nil && components.fragment == nil
    }

    /// The same origin's sign-in route; a query and fragment are allowed.
    static func isSignInURL(_ url: URL, origin: Origin) -> Bool {
        guard origin.navigation(url, userInitiated: false) == .inWindow,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return false }
        let path = components.percentEncodedPath
        return path == "/login" || path.hasPrefix("/login/")
    }
}

/// Carries validated page messages to the controller. Only the panel page has one.
@MainActor
final class QuickPanelBridge {
    let receive: @MainActor (QuickPanelMessage) -> Void
    /// The page's open panel opened (true) or finished (false). Native, never
    /// from a page message.
    let filePicker: @MainActor (Bool) -> Void
    let showSource: @MainActor () -> Void

    init(receive: @escaping @MainActor (QuickPanelMessage) -> Void,
         filePicker: @escaping @MainActor (Bool) -> Void = { _ in },
         showSource: @escaping @MainActor () -> Void = {}) {
        self.receive = receive
        self.filePicker = filePicker
        self.showSource = showSource
    }
}

/// Presents the open panel for a request, as a sheet on the given window.
typealias QuickPanelFilePanelPresenter = (FilePanelRequest, NSWindow?, @escaping ([URL]?) -> Void) -> Void

// MARK: - The page

/// The WKWebView seam; tests use a fake.
@MainActor
protocol QuickPanelPage: AnyObject {
    /// Read only while the controller holds the page.
    var view: NSView { get }
    /// GET `QuickPanelLink.url(origin:)`.
    func load()
    /// Dispatches `ciaobot-quick-show` on a committed `/quick` document.
    func notifyShown()
    func hideVoice(lostFocus: Bool)
    /// Releases the view: the coordinator, delegates and handlers are dropped.
    func tearDown()
}

@MainActor
protocol QuickPanelPageBuilding {
    func makePage(origin: Origin, store: WKWebsiteDataStore, tlsIdentity: LocalEngineTLSIdentity?,
                  bridge: QuickPanelBridge, onLoadFailure: @escaping @MainActor () -> Void) -> QuickPanelPage
}

/// A second `WKWebView` on the connection's own store, built like
/// `HostChatWebViewConstruction` with the `.quickPanel` profile.
@MainActor
final class QuickPanelWebPage: QuickPanelPage {
    private let origin: Origin
    private let tlsIdentity: LocalEngineTLSIdentity?
    private let onLoadFailure: @MainActor () -> Void
    private var coordinator: WebWindow.Coordinator?
    private var webView: WKWebView!

    init(origin: Origin, store: WKWebsiteDataStore, tlsIdentity: LocalEngineTLSIdentity?,
         bridge: QuickPanelBridge, onLoadFailure: @escaping @MainActor () -> Void,
         presentFilePanel: @escaping QuickPanelFilePanelPresenter = FilePanelPresenter.shared.present(_:attachedTo:completion:)) {
        self.origin = origin
        self.tlsIdentity = tlsIdentity
        self.onLoadFailure = onLoadFailure
        // The main window's open panel, as a sheet on the quick panel. The
        // controller keeps the panel up while it is open.
        weak var pageView: WKWebView?
        let coordinator = WebWindow.Coordinator(
            origin: origin,
            onFailure: { _ in MainActor.assumeIsolated { onLoadFailure() } },
            downloadFailure: { _ in },
            filePanel: { request, completion in
                MainActor.assumeIsolated {
                    bridge.filePicker(true)
                    presentFilePanel(request, pageView?.window) { urls in
                        MainActor.assumeIsolated { bridge.filePicker(false) }
                        completion(urls)
                    }
                }
            },
            downloadDestination: { _, completion in completion(nil) },
            openExternal: { _ in },
            navigationProfile: .quickPanel,
            tlsIdentity: tlsIdentity,
            quickPanel: bridge
        )
        self.coordinator = coordinator
        let webView = WebWindow.Coordinator.makeWebView(origin: origin, coordinator: coordinator, websiteDataStore: store)
        pageView = webView
        self.webView = webView
    }

    var view: NSView { webView }

    func load() {
        guard let coordinator, let webView, let url = QuickPanelLink.url(origin: origin) else { return }
        guard let tlsIdentity else {
            webView.load(URLRequest(url: url))
            return
        }
        // The app's own engine: the same content rules `WebWindow.makeNSView`
        // installs before its first load.
        guard tlsIdentity.origin == origin else {
            onLoadFailure()
            return
        }
        LocalEngineWebSecurity.compileRules(for: tlsIdentity) { [weak self] list in
            guard let self, !coordinator.isReleased, let webView = self.webView else { return }
            guard let list else {
                self.onLoadFailure()
                return
            }
            coordinator.cookieRuleList = list
            webView.configuration.userContentController.add(list)
            webView.load(URLRequest(url: url))
        }
    }

    func notifyShown() {
        guard let coordinator, !coordinator.isReleased, let webView,
              QuickPanelLink.isQuickURL(webView.url, origin: origin) else { return }
        webView.evaluateJavaScript("window.dispatchEvent(new Event('ciaobot-quick-show'))", in: nil, in: .page) { _ in }
    }

    func hideVoice(lostFocus: Bool) {
        coordinator?.hidePanelVoice(lostFocus: lostFocus)
    }

    func tearDown() {
        guard let webView else { return }
        coordinator?.prepareForRelease()
        webView.stopLoading()
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
        webView.removeFromSuperview()
        self.webView = nil
        coordinator = nil
    }
}

@MainActor
struct QuickPanelWebPageBuilder: QuickPanelPageBuilding {
    nonisolated init() {}

    func makePage(origin: Origin, store: WKWebsiteDataStore, tlsIdentity: LocalEngineTLSIdentity?,
                  bridge: QuickPanelBridge, onLoadFailure: @escaping @MainActor () -> Void) -> QuickPanelPage {
        QuickPanelWebPage(origin: origin, store: store, tlsIdentity: tlsIdentity, bridge: bridge, onLoadFailure: onLoadFailure)
    }
}

// MARK: - The panel

/// What the panel shows: the page, or one native state row.
enum QuickPanelState: Equatable {
    case loading, page, signIn, unreachable
}

/// The NSPanel seam; tests use a fake.
@MainActor
protocol QuickPanelHosting: AnyObject {
    var isVisible: Bool { get }
    var isKey: Bool { get }
    var onResignKey: (() -> Void)? { get set }
    var onCancel: (() -> Void)? { get set }
    var onOpenCiaobot: (() -> Void)? { get set }
    /// Nil removes and releases the subview; the host keeps no other reference.
    func setPage(_ view: NSView?)
    func setState(_ state: QuickPanelState)
    func setContentHeight(_ height: CGFloat)
    /// Builds the panel lazily, applies the stored page, state and height,
    /// positions it with the current height, orders it front and makes it key.
    func present()
    /// Page: the page view is first responder; otherwise the content view, so
    /// Escape reaches `cancelOperation`. A no-op before the panel exists.
    func focus(page: Bool)
    /// Ends an attached sheet (the open panel) as cancelled, so its
    /// completion runs and the picker lock is released.
    func endSheet()
    /// Orders the panel out only.
    func dismiss()
}

/// A borderless, non-activating floating panel that can become key, so the
/// page receives typing while the frontmost app stays active.
final class QuickEntryPanel: NSPanel {
    var onCancel: (() -> Void)?

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func cancelOperation(_ sender: Any?) {
        onCancel?()
    }
}

@MainActor
final class QuickEntryPanelHost: NSObject, QuickPanelHosting, NSWindowDelegate {
    var onResignKey: (() -> Void)?
    var onCancel: (() -> Void)?
    var onOpenCiaobot: (() -> Void)?

    private var panel: QuickEntryPanel?
    private var pageView: NSView?
    private var state: QuickPanelState = .loading
    private var contentHeight: CGFloat = QuickPanelLayout.nativeRowHeight
    private var spinner: NSProgressIndicator?
    private var label: NSTextField?
    private var openButton: NSButton?
    private var stateRow: NSStackView?

    var isVisible: Bool { panel?.isVisible ?? false }
    var isKey: Bool { panel?.isKeyWindow ?? false }

    func setPage(_ view: NSView?) {
        if pageView !== view { pageView?.removeFromSuperview() }
        pageView = view
        if panel != nil { installPage() }
    }

    func setState(_ state: QuickPanelState) {
        self.state = state
        applyState()
    }

    func setContentHeight(_ height: CGFloat) {
        contentHeight = height
        guard let panel else { return }
        // Height changes keep the bottom edge fixed, growing upward.
        var frame = panel.frame
        frame.size.height = height
        panel.setFrame(frame, display: true)
        applyCornerRadius()
    }

    func present() {
        let panel = self.panel ?? makePanel()
        installPage()
        applyState()
        let screen = NSScreen.screens.first { NSMouseInRect(NSEvent.mouseLocation, $0.frame, false) } ?? NSScreen.main
        if let visible = screen?.visibleFrame {
            let bottom = visible.minY + QuickPanelLayout.bottomInset
            panel.setFrame(NSRect(x: visible.midX - QuickPanelLayout.width / 2, y: bottom,
                                  width: QuickPanelLayout.width, height: contentHeight), display: true)
        }
        applyCornerRadius()
        panel.orderFrontRegardless()
        panel.makeKey()
    }

    func focus(page: Bool) {
        guard let panel else { return }
        if page, let pageView {
            panel.makeFirstResponder(pageView)
        } else {
            panel.makeFirstResponder(panel.contentView)
        }
    }

    func endSheet() {
        guard let panel, let sheet = panel.attachedSheet else { return }
        panel.endSheet(sheet, returnCode: .cancel)
    }

    func dismiss() {
        panel?.orderOut(nil)
    }

    func windowDidResignKey(_ notification: Notification) {
        onResignKey?()
    }

    private func makePanel() -> QuickEntryPanel {
        let panel = QuickEntryPanel(
            contentRect: NSRect(x: 0, y: 0, width: QuickPanelLayout.width, height: contentHeight),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.delegate = self
        panel.onCancel = { [weak self] in self?.onCancel?() }

        let content = NSVisualEffectView()
        content.material = .popover
        content.blendingMode = .behindWindow
        content.state = .active
        content.wantsLayer = true
        content.layer?.cornerRadius = QuickPanelLayout.cornerRadius(height: contentHeight)
        content.layer?.cornerCurve = .continuous
        content.layer?.masksToBounds = true

        let spinner = NSProgressIndicator()
        spinner.style = .spinning
        spinner.controlSize = .small
        let label = NSTextField(labelWithString: "")
        label.lineBreakMode = .byTruncatingTail
        let open = NSButton(title: QuickPanelController.openTitle, target: self, action: #selector(openCiaobot(_:)))
        open.bezelStyle = .rounded
        let row = NSStackView(views: [spinner, label, open])
        row.orientation = .horizontal
        row.alignment = .centerY
        row.spacing = 12
        row.edgeInsets = NSEdgeInsets(top: 0, left: 20, bottom: 0, right: 20)
        row.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(row)
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            row.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            row.topAnchor.constraint(equalTo: content.topAnchor),
            row.heightAnchor.constraint(equalToConstant: QuickPanelLayout.nativeRowHeight),
        ])
        panel.contentView = content
        self.spinner = spinner
        self.label = label
        self.openButton = open
        self.stateRow = row
        self.panel = panel
        return panel
    }

    /// The shadow follows the clear panel's shape, so it is recomputed with it.
    private func applyCornerRadius() {
        guard let panel, let layer = panel.contentView?.layer else { return }
        let radius = QuickPanelLayout.cornerRadius(height: panel.frame.height)
        guard layer.cornerRadius != radius else { return }
        layer.cornerRadius = radius
        panel.invalidateShadow()
    }

    private func installPage() {
        guard let content = panel?.contentView, let pageView, pageView.superview !== content else { return }
        pageView.removeFromSuperview()
        pageView.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(pageView)
        NSLayoutConstraint.activate([
            pageView.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            pageView.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            pageView.topAnchor.constraint(equalTo: content.topAnchor),
            pageView.bottomAnchor.constraint(equalTo: content.bottomAnchor),
        ])
        applyState()
    }

    private func applyState() {
        guard panel != nil else { return }
        let showsPage = state == .page
        pageView?.isHidden = !showsPage
        stateRow?.isHidden = showsPage
        openButton?.title = QuickPanelController.openTitle
        spinner?.isHidden = state != .loading
        if state == .loading { spinner?.startAnimation(nil) } else { spinner?.stopAnimation(nil) }
        let message: String? = switch state {
        case .signIn: QuickPanelController.signInText
        case .unreachable: QuickPanelController.unreachableText
        case .loading, .page: nil
        }
        label?.stringValue = message ?? ""
        label?.isHidden = message == nil
        openButton?.isHidden = message == nil
    }

    @objc private func openCiaobot(_ sender: Any?) {
        onOpenCiaobot?()
    }
}

// MARK: - Timers

@MainActor
protocol QuickPanelCancellable: AnyObject {
    func cancel()
}

@MainActor
protocol QuickPanelScheduling {
    func schedule(after delay: TimeInterval, _ block: @escaping @MainActor () -> Void) -> QuickPanelCancellable
}

@MainActor
struct MainQueueQuickPanelScheduler: QuickPanelScheduling {
    nonisolated init() {}

    private final class Item: QuickPanelCancellable {
        let work: DispatchWorkItem
        init(_ work: DispatchWorkItem) { self.work = work }
        func cancel() { work.cancel() }
    }

    func schedule(after delay: TimeInterval, _ block: @escaping @MainActor () -> Void) -> QuickPanelCancellable {
        let work = DispatchWorkItem { MainActor.assumeIsolated { block() } }
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
        return Item(work)
    }
}

// MARK: - The controller

/// Owns the New Chat panel and its `/quick` page: lazy until the first show,
/// warm across hides (the composer's draft survives), torn down on
/// disconnect, on a switch to another origin and at quit.
@MainActor
final class QuickPanelController {
    static let firstHelloTimeout: TimeInterval = 8
    static let sendResultTimeout: TimeInterval = 120
    static var unreachableText: String { tr("Ciaobot isn't responding.") }
    static var signInText: String { tr("Sign in to Ciaobot to start a chat.") }
    static var openTitle: String { tr("Open Ciaobot") }

    private struct PageKey: Equatable {
        let originKey: String
        let store: ObjectIdentifier
        let tlsIdentity: LocalEngineTLSIdentity?
    }

    private let session: AppSessionStatus
    private let presentMain: @MainActor () -> Bool
    private let sessionViews: SessionViewTracker?
    private let makeHost: @MainActor () -> QuickPanelHosting
    private let pages: QuickPanelPageBuilding
    private let scheduler: QuickPanelScheduling

    private var host: QuickPanelHosting?
    private var page: QuickPanelPage?
    private var pageKey: PageKey?
    /// Bumped for every built page; a late message or failure from an older
    /// page is dropped.
    private var pageGeneration = 0
    private var helloTimer: QuickPanelCancellable?
    private var sendTimer: QuickPanelCancellable?
    private var lastPageHeight = QuickPanelLayout.initialHeight
    private var subscription: AnyCancellable?
    private var isTornDown = false

    private(set) var state: QuickPanelState = .loading
    /// A `hello` arrived for the current page.
    private(set) var pageAlive = false
    /// A `sending` awaits its `created` or `sendFailed`.
    private(set) var sendPending = false
    /// The page's open panel is up; losing key to it does not hide the panel.
    private(set) var pickerOpen = false

    var isVisible: Bool { host?.isVisible ?? false }

    init(session: AppSessionStatus,
         presentMain: @escaping @MainActor () -> Bool,
         sessionViews: SessionViewTracker? = nil,
         makeHost: @escaping @MainActor () -> QuickPanelHosting = { QuickEntryPanelHost() },
         pages: QuickPanelPageBuilding = QuickPanelWebPageBuilder(),
         scheduler: QuickPanelScheduling = MainQueueQuickPanelScheduler()) {
        self.session = session
        self.presentMain = presentMain
        self.sessionViews = sessionViews
        self.makeHost = makeHost
        self.pages = pages
        self.scheduler = scheduler
        // `@Published` sends before storing: compare the value handed in.
        subscription = session.$connection.sink { [weak self] connection in
            self?.connectionChanged(connection)
        }
    }

    func show() {
        guard !isTornDown else { return }
        guard let origin = session.currentOrigin, let store = session.dataStore else {
            _ = presentMain()
            return
        }
        let key = PageKey(originKey: origin.canonicalKey, store: ObjectIdentifier(store), tlsIdentity: session.tlsIdentity)
        let host = ensureHost()
        if let page, pageKey == key, pageAlive || state == .loading || state == .page {
            host.present()
            host.focus(page: state == .page)
            if pageAlive { page.notifyShown() }
            return
        }
        if page != nil { tearDownPage() }
        pageGeneration += 1
        let generation = pageGeneration
        let bridge = QuickPanelBridge(receive: { [weak self] message in
            guard let self, self.pageGeneration == generation else { return }
            self.receive(message)
        }, filePicker: { [weak self] open in
            guard let self, self.pageGeneration == generation else { return }
            self.pickerChanged(open: open)
        }, showSource: { [weak self] in
            guard let self, self.pageGeneration == generation else { return }
            self.show()
        })
        let page = pages.makePage(origin: origin, store: store, tlsIdentity: session.tlsIdentity, bridge: bridge,
                                  onLoadFailure: { [weak self] in
                                      guard let self, self.pageGeneration == generation else { return }
                                      self.loadFailed()
                                  })
        self.page = page
        pageKey = key
        sessionViews?.attachAuxiliary(page.view)
        pageAlive = false
        lastPageHeight = QuickPanelLayout.initialHeight
        state = .loading
        host.setPage(page.view)
        host.setState(.loading)
        host.setContentHeight(QuickPanelLayout.nativeRowHeight)
        host.present()
        host.focus(page: false)
        helloTimer = scheduler.schedule(after: Self.firstHelloTimeout) { [weak self] in
            guard let self, self.pageGeneration == generation else { return }
            self.firstHelloTimedOut()
        }
        // Last, so a synchronous load failure is not overwritten.
        page.load()
    }

    func toggle() {
        if isVisible { hide() } else { show() }
    }

    /// Orders the panel out only; the page, its draft and any pending send stay.
    /// An explicit close ends voice. A focus change leaves standalone
    /// dictation with its floating controls and the same draft.
    func hide(lostFocus: Bool = false) {
        endPicker()
        page?.hideVoice(lostFocus: lostFocus)
        host?.dismiss()
    }

    /// App quit. Idempotent.
    func tearDown() {
        guard !isTornDown else { return }
        isTornDown = true
        subscription?.cancel()
        subscription = nil
        tearDownPage()
        host?.dismiss()
        host = nil
    }

    private func ensureHost() -> QuickPanelHosting {
        if let host { return host }
        let host = makeHost()
        host.onResignKey = { [weak self] in
            guard let self, !self.pickerOpen else { return }
            self.hide(lostFocus: true)
        }
        host.onCancel = { [weak self] in
            guard let self, self.state != .page else { return }
            self.hide()
        }
        host.onOpenCiaobot = { [weak self] in
            guard let self else { return }
            self.hide()
            _ = self.presentMain()
        }
        self.host = host
        return host
    }

    private func receive(_ message: QuickPanelMessage) {
        switch message {
        case .hello(let pageState):
            pageAlive = true
            cancelHelloTimer()
            switch pageState {
            case .checking: state = .loading
            case .ready, .unreachable, .loadFailed: state = .page
            case .signIn: state = .signIn
            }
            applyState()
        case .needsSignIn:
            cancelHelloTimer()
            state = .signIn
            applyState()
        case .resize(let height):
            lastPageHeight = min(max(height, QuickPanelLayout.minHeight), QuickPanelLayout.maxHeight)
            if state == .page { host?.setContentHeight(lastPageHeight) }
        case .close:
            if isVisible { hide() }
        case .sending:
            sendPending = true
            sendTimer?.cancel()
            sendTimer = scheduler.schedule(after: Self.sendResultTimeout) { [weak self] in
                self?.sendPending = false
                self?.sendTimer = nil
            }
        case .sendFailed:
            sendPending = false
            cancelSendTimer()
        case .created(let chatID, let voice):
            guard isVisible || sendPending else { return }
            sendPending = false
            cancelSendTimer()
            hide()
            if presentMain() { session.openChat(chatID: chatID, startVoice: voice) }
        }
    }

    private func applyState() {
        host?.setState(state)
        host?.setContentHeight(state == .page ? lastPageHeight : QuickPanelLayout.nativeRowHeight)
        host?.focus(page: state == .page)
    }

    private func loadFailed() {
        cancelHelloTimer()
        cancelSendTimer()
        pageAlive = false
        sendPending = false
        state = .unreachable
        applyState()
    }

    /// No `hello` from this load: an older server redirected `/quick` home.
    private func firstHelloTimedOut() {
        helloTimer = nil
        tearDownPage()
        if isVisible {
            hide()
            _ = presentMain()
        }
    }

    private func connectionChanged(_ connection: AppSessionStatus.Connection) {
        guard page != nil, let pageKey else { return }
        switch connection {
        case .disconnected:
            break
        case .connected(let key):
            guard key != pageKey.originKey else { return }
        }
        tearDownPage()
        host?.dismiss()
    }

    private func tearDownPage() {
        cancelHelloTimer()
        cancelSendTimer()
        endPicker()
        host?.setPage(nil)
        page?.tearDown()
        page = nil
        pageKey = nil
        pageAlive = false
        sendPending = false
        pickerOpen = false
    }

    private func pickerChanged(open: Bool) {
        pickerOpen = open
        guard !open else { return }
        // Key returns to the panel only after the sheet ends; if the user
        // clicked another app meanwhile, hide as a resign-key would.
        _ = scheduler.schedule(after: 0) { [weak self] in
            guard let self, !self.pickerOpen, self.isVisible, self.host?.isKey == false else { return }
            self.hide(lostFocus: true)
        }
    }

    private func endPicker() {
        guard pickerOpen else { return }
        pickerOpen = false
        host?.endSheet()
    }

    private func cancelHelloTimer() {
        helloTimer?.cancel()
        helloTimer = nil
    }

    private func cancelSendTimer() {
        sendTimer?.cancel()
        sendTimer = nil
    }
}
