import XCTest
import AppKit
import WebKit

@testable import CiaobotMac

/// One ordered record of what the host and the pages were asked to do, so a
/// test can prove the view is detached from the host before the page is torn
/// down.
@MainActor
private final class QuickPanelEventLog {
    var events: [String] = []
}

@MainActor
private final class FakeQuickPanelHost: QuickPanelHosting {
    private let log: QuickPanelEventLog
    var isVisible = false
    var isKey = false
    /// Stands in for the sheet's cancelled completion running.
    var onEndSheet: (() -> Void)?
    private(set) var endSheetCount = 0
    var onResignKey: (() -> Void)?
    var onCancel: (() -> Void)?
    var onOpenCiaobot: (() -> Void)?
    /// Held weakly: the host keeps no reference that could keep the view alive.
    weak var page: NSView?
    private(set) var setPageCalls: [ObjectIdentifier?] = []
    private(set) var states: [QuickPanelState] = []
    private(set) var heights: [CGFloat] = []
    private(set) var focusCalls: [Bool] = []
    private(set) var presentCount = 0
    private(set) var dismissCount = 0

    init(log: QuickPanelEventLog) { self.log = log }

    func setPage(_ view: NSView?) {
        page = view
        setPageCalls.append(view.map(ObjectIdentifier.init))
        log.events.append(view == nil ? "host.setPage(nil)" : "host.setPage")
    }

    func setState(_ state: QuickPanelState) { states.append(state) }
    func setContentHeight(_ height: CGFloat) { heights.append(height) }

    func present() {
        presentCount += 1
        isVisible = true
        isKey = true
        log.events.append("host.present")
    }

    func focus(page: Bool) {
        focusCalls.append(page)
        log.events.append("host.focus(\(page))")
    }

    func endSheet() {
        endSheetCount += 1
        log.events.append("host.endSheet")
        onEndSheet?()
    }

    func dismiss() {
        dismissCount += 1
        isVisible = false
        isKey = false
        log.events.append("host.dismiss")
    }
}

@MainActor
private final class FakeQuickPanelPage: QuickPanelPage {
    private let log: QuickPanelEventLog
    private var backing: NSView! = NSView()
    let onLoadFailure: @MainActor () -> Void
    let bridge: QuickPanelBridge
    var duringLoad: (() -> Void)?
    private(set) var loadCount = 0
    private(set) var notifyCount = 0
    private(set) var stopVoiceCount = 0
    private(set) var tearDownCount = 0

    init(log: QuickPanelEventLog, bridge: QuickPanelBridge, onLoadFailure: @escaping @MainActor () -> Void) {
        self.log = log
        self.bridge = bridge
        self.onLoadFailure = onLoadFailure
    }

    var view: NSView { backing }

    func load() {
        loadCount += 1
        log.events.append("page.load")
        duringLoad?()
    }

    func notifyShown() {
        notifyCount += 1
        log.events.append("page.notifyShown")
    }

    func hideVoice(lostFocus: Bool) {
        if lostFocus {
            log.events.append("page.backgroundVoice")
            return
        }
        stopVoiceCount += 1
        log.events.append("page.stopVoice")
    }

    func tearDown() {
        tearDownCount += 1
        backing = nil
        log.events.append("page.tearDown")
    }

    func send(_ message: QuickPanelMessage) { bridge.receive(message) }
    func picker(open: Bool) { bridge.filePicker(open) }
}

@MainActor
private final class FakeQuickPanelPages: QuickPanelPageBuilding {
    struct Call {
        let origin: Origin
        let store: ObjectIdentifier
        let tlsIdentity: LocalEngineTLSIdentity?
    }

    private let log: QuickPanelEventLog
    private(set) var calls: [Call] = []
    private(set) var pages: [FakeQuickPanelPage] = []
    /// Runs inside the next page's `load()`.
    var nextDuringLoad: ((FakeQuickPanelPage) -> Void)?

    init(log: QuickPanelEventLog) { self.log = log }

    func makePage(origin: Origin, store: WKWebsiteDataStore, tlsIdentity: LocalEngineTLSIdentity?,
                  bridge: QuickPanelBridge, onLoadFailure: @escaping @MainActor () -> Void) -> QuickPanelPage {
        calls.append(Call(origin: origin, store: ObjectIdentifier(store), tlsIdentity: tlsIdentity))
        let page = FakeQuickPanelPage(log: log, bridge: bridge, onLoadFailure: onLoadFailure)
        if let hook = nextDuringLoad {
            nextDuringLoad = nil
            page.duringLoad = { [unowned page] in hook(page) }
        }
        pages.append(page)
        return page
    }
}

@MainActor
private final class ManualQuickPanelScheduler: QuickPanelScheduling {
    final class Token: QuickPanelCancellable {
        let delay: TimeInterval
        let block: @MainActor () -> Void
        private(set) var isCancelled = false
        init(delay: TimeInterval, block: @escaping @MainActor () -> Void) {
            self.delay = delay
            self.block = block
        }
        func cancel() { isCancelled = true }
    }

    private(set) var scheduled: [Token] = []
    var delays: [TimeInterval] { scheduled.map(\.delay) }
    var pending: [Token] { scheduled.filter { !$0.isCancelled } }

    func schedule(after delay: TimeInterval, _ block: @escaping @MainActor () -> Void) -> QuickPanelCancellable {
        let token = Token(delay: delay, block: block)
        scheduled.append(token)
        return token
    }

    /// Fires like a dispatch work item: a cancelled one never runs.
    func fire(_ token: Token) {
        guard !token.isCancelled else { return }
        token.block()
    }
}

@MainActor
final class QuickPanelControllerTests: XCTestCase {
    private let origin = Origin("https://example.com")!
    private var session: AppSessionStatus!
    private var store: WKWebsiteDataStore!
    /// The session holds its view weakly; keep it alive so `openChat` loads at once.
    private var webView: WKWebView!
    private var loads: [URL] = []
    private var log: QuickPanelEventLog!
    private var pages: FakeQuickPanelPages!
    private var scheduler: ManualQuickPanelScheduler!
    private var hosts: [FakeQuickPanelHost] = []
    private var presentMainCount = 0
    private var presentMainResult = true

    override func setUp() {
        super.setUp()
        session = AppSessionStatus()
        store = .nonPersistent()
        session.reportConnected(origin, dataStore: store)
        session.loadChatURL = { [unowned self] _, url in self.loads.append(url) }
        webView = WKWebView(frame: .zero)
        session.attachWebView(webView, for: origin)
        loads = []
        log = QuickPanelEventLog()
        pages = FakeQuickPanelPages(log: log)
        scheduler = ManualQuickPanelScheduler()
        hosts = []
        presentMainCount = 0
        presentMainResult = true
    }

    override func tearDown() {
        session = nil
        store = nil
        webView = nil
        super.tearDown()
    }

    private func makeController(sessionViews: SessionViewTracker? = nil) -> QuickPanelController {
        QuickPanelController(
            session: session,
            presentMain: { [unowned self] in
                self.presentMainCount += 1
                return self.presentMainResult
            },
            sessionViews: sessionViews,
            makeHost: { [unowned self] in
                let host = FakeQuickPanelHost(log: self.log)
                self.hosts.append(host)
                return host
            },
            pages: pages,
            scheduler: scheduler
        )
    }

    private var host: FakeQuickPanelHost { hosts[0] }
    private var page: FakeQuickPanelPage { pages.pages.last! }

    private func index(of event: String) -> Int? { log.events.firstIndex(of: event) }

    // MARK: - Show

    func testShowWhileDisconnectedPresentsTheMainWindowAndBuildsNothing() {
        session.reportDisconnected()
        let controller = makeController()
        controller.show()
        XCTAssertEqual(presentMainCount, 1)
        XCTAssertTrue(hosts.isEmpty)
        XCTAssertTrue(pages.calls.isEmpty)
    }

    func testFirstShowBuildsOnePageOnTheSessionStoreAndWaitsForHello() {
        let controller = makeController()
        controller.show()
        XCTAssertEqual(pages.calls.count, 1)
        XCTAssertEqual(pages.calls[0].origin.canonicalKey, "https://example.com:443")
        XCTAssertEqual(pages.calls[0].store, ObjectIdentifier(session.dataStore!))
        XCTAssertNil(pages.calls[0].tlsIdentity)
        XCTAssertEqual(page.loadCount, 1)
        XCTAssertEqual(host.presentCount, 1)
        XCTAssertEqual(host.states.last, .loading)
        XCTAssertEqual(host.heights.last, QuickPanelLayout.nativeRowHeight)
        XCTAssertEqual(host.page, page.view)
        XCTAssertEqual(scheduler.delays, [QuickPanelController.firstHelloTimeout])
        XCTAssertEqual(controller.state, .loading)
        XCTAssertFalse(controller.pageAlive)
        XCTAssertTrue(controller.isVisible)
        // The page loads last, after the host is set up.
        XCTAssertEqual(log.events.last, "page.load")
    }

    func testASynchronousLoadFailureIsNotOverwritten() {
        pages.nextDuringLoad = { $0.onLoadFailure() }
        let controller = makeController()
        controller.show()
        XCTAssertEqual(controller.state, .unreachable)
        XCTAssertEqual(host.states.last, .unreachable)
        XCTAssertTrue(scheduler.pending.isEmpty, "No first-hello timer may be pending after a load failure")
    }

    func testFocusFollowsTheState() throws {
        let controller = makeController()
        controller.show()
        XCTAssertEqual(host.focusCalls.last, false)
        page.send(.hello(state: .ready))
        XCTAssertEqual(host.focusCalls.last, true)
        page.send(.needsSignIn)
        XCTAssertEqual(host.focusCalls.last, false)
        page.send(.hello(state: .ready))
        controller.hide()
        log.events.removeAll()
        controller.show()
        let present = try XCTUnwrap(index(of: "host.present"))
        XCTAssertEqual(log.events[present + 1], "host.focus(true)")
    }

    func testHeightsFollowTheState() {
        let controller = makeController()
        controller.show()
        XCTAssertEqual(host.heights.last, QuickPanelLayout.nativeRowHeight)
        page.send(.hello(state: .ready))
        XCTAssertEqual(host.heights.last, QuickPanelLayout.initialHeight)
        page.send(.resize(height: 300))
        XCTAssertEqual(host.heights.last, 300)
        page.send(.needsSignIn)
        XCTAssertEqual(host.heights.last, QuickPanelLayout.nativeRowHeight)
        let count = host.heights.count
        page.send(.resize(height: 250))
        XCTAssertEqual(host.heights.count, count, "A resize while signed out changes no height")
        page.send(.hello(state: .ready))
        XCTAssertEqual(host.heights.last, 250)
        _ = controller
    }

    // MARK: - Hello

    func testHelloReadyRevealsThePageAndCancelsTheTimer() {
        let controller = makeController()
        controller.show()
        let timer = scheduler.scheduled[0]
        page.send(.hello(state: .ready))
        XCTAssertEqual(controller.state, .page)
        XCTAssertTrue(controller.pageAlive)
        XCTAssertEqual(host.states.last, .page)
        XCTAssertTrue(timer.isCancelled)
        scheduler.fire(timer)
        XCTAssertEqual(page.tearDownCount, 0)
        XCTAssertEqual(presentMainCount, 0)
    }

    func testHelloCheckingKeepsTheSpinnerButCountsAsAlive() {
        let controller = makeController()
        controller.show()
        let timer = scheduler.scheduled[0]
        page.send(.hello(state: .checking))
        XCTAssertEqual(controller.state, .loading)
        XCTAssertTrue(controller.pageAlive)
        XCTAssertTrue(timer.isCancelled)
        scheduler.fire(timer)
        XCTAssertEqual(page.tearDownCount, 0)
        XCTAssertEqual(presentMainCount, 0)
    }

    func testHelloInEveryPageStateMapsToTheRightNativeState() {
        let table: [(QuickPageState, QuickPanelState)] = [
            (.checking, .loading), (.ready, .page), (.unreachable, .page), (.loadFailed, .page), (.signIn, .signIn),
        ]
        for (pageState, expected) in table {
            let controller = makeController()
            controller.show()
            page.send(.hello(state: pageState))
            XCTAssertEqual(controller.state, expected, "\(pageState)")
            XCTAssertEqual(hosts.last?.states.last, expected, "\(pageState)")
            controller.tearDown()
        }
    }

    func testFirstHelloTimeoutFallsBackToTheMainWindow() throws {
        let controller = makeController()
        controller.show()
        scheduler.fire(scheduler.scheduled[0])
        XCTAssertEqual(host.setPageCalls.last, .some(nil))
        let detach = try XCTUnwrap(index(of: "host.setPage(nil)"))
        let tearDown = try XCTUnwrap(index(of: "page.tearDown"))
        XCTAssertLessThan(detach, tearDown)
        XCTAssertEqual(page.tearDownCount, 1)
        XCTAssertEqual(host.dismissCount, 1)
        XCTAssertFalse(controller.isVisible)
        XCTAssertEqual(presentMainCount, 1)
    }

    func testFirstHelloTimeoutWhileHiddenOnlyTearsDown() {
        let controller = makeController()
        controller.show()
        controller.hide()
        scheduler.fire(scheduler.scheduled[0])
        XCTAssertEqual(page.tearDownCount, 1)
        XCTAssertEqual(presentMainCount, 0)
        controller.show()
        XCTAssertEqual(pages.calls.count, 2)
    }

    // MARK: - Warm page

    func testHideKeepsTheWarmPageAndAShowNotifiesIt() {
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .ready))
        let scheduledBefore = scheduler.scheduled.count
        controller.hide()
        controller.show()
        XCTAssertEqual(pages.calls.count, 1)
        XCTAssertEqual(page.tearDownCount, 0)
        XCTAssertEqual(page.notifyCount, 1)
        XCTAssertEqual(scheduler.scheduled.count, scheduledBefore)
    }

    func testALiveSignedOutPageIsNotifiedNotRebuilt() {
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .signIn))
        controller.hide()
        controller.show()
        XCTAssertEqual(pages.calls.count, 1)
        XCTAssertEqual(page.notifyCount, 1)
        page.send(.hello(state: .ready))
        XCTAssertEqual(controller.state, .page)
    }

    func testAPageThatSaidHelloIsNeverReloaded() {
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .ready))
        let scheduledBefore = scheduler.scheduled.count
        for _ in 0..<3 {
            controller.hide()
            controller.show()
        }
        XCTAssertEqual(pages.calls.count, 1)
        XCTAssertEqual(page.loadCount, 1)
        XCTAssertEqual(page.tearDownCount, 0)
        XCTAssertEqual(scheduler.scheduled.count, scheduledBefore)
    }

    func testLoadFailureAfterHelloRebuildsOnNextShow() {
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .ready))
        let first = page
        first.onLoadFailure()
        XCTAssertEqual(controller.state, .unreachable)
        XCTAssertFalse(controller.pageAlive)
        controller.show()
        XCTAssertEqual(first.tearDownCount, 1)
        XCTAssertEqual(pages.calls.count, 2)
    }

    // MARK: - Dismiss and toggle

    func testToggleHidesAVisiblePanelAndShowsAHiddenOne() {
        let controller = makeController()
        controller.toggle()
        XCTAssertTrue(controller.isVisible)
        XCTAssertEqual(pages.calls.count, 1)
        controller.toggle()
        XCTAssertFalse(controller.isVisible)
        XCTAssertEqual(host.dismissCount, 1)
        controller.toggle()
        XCTAssertTrue(controller.isVisible)
        XCTAssertEqual(host.presentCount, 2)
    }

    func testCloseMessageHidesWithoutTearingDown() {
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .ready))
        page.send(.close)
        XCTAssertFalse(controller.isVisible)
        XCTAssertEqual(host.dismissCount, 1)
        XCTAssertEqual(page.tearDownCount, 0)
    }

    func testResignKeyHides() {
        let controller = makeController()
        controller.show()
        host.onResignKey?()
        XCTAssertFalse(controller.isVisible)
        XCTAssertEqual(page.tearDownCount, 0)
    }

    func testResignKeyWhileThePickerIsOpenKeepsThePanel() {
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .ready))
        page.picker(open: true)
        XCTAssertTrue(controller.pickerOpen)
        host.onResignKey?()
        XCTAssertTrue(controller.isVisible, "The open panel taking key must not dismiss the quick panel")
        XCTAssertEqual(host.dismissCount, 0)
        XCTAssertEqual(page.tearDownCount, 0)
        page.picker(open: false)
        XCTAssertFalse(controller.pickerOpen)
        host.onResignKey?()
        XCTAssertFalse(controller.isVisible, "After the picker closes, losing key hides the panel again")
        XCTAssertEqual(page.tearDownCount, 0)
    }

    func testHidingWhileThePickerIsOpenEndsTheSheetFirst() throws {
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .ready))
        page.picker(open: true)
        host.onEndSheet = { [unowned self] in self.page.picker(open: false) }
        log.events.removeAll()
        controller.toggle()
        let end = try XCTUnwrap(index(of: "host.endSheet"))
        let dismiss = try XCTUnwrap(log.events.lastIndex(of: "host.dismiss"))
        XCTAssertLessThan(end, dismiss)
        XCTAssertEqual(host.endSheetCount, 1)
        XCTAssertFalse(controller.pickerOpen)
        XCTAssertFalse(controller.isVisible)
        XCTAssertEqual(page.tearDownCount, 0)
    }

    func testHidingWithoutAPickerEndsNoSheet() {
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .ready))
        controller.toggle()
        page.send(.close)
        XCTAssertEqual(host.endSheetCount, 0)
    }

    func testDisconnectWhileThePickerIsOpenEndsTheSheetBeforeTeardown() throws {
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .ready))
        page.picker(open: true)
        log.events.removeAll()
        session.reportDisconnected()
        let end = try XCTUnwrap(index(of: "host.endSheet"))
        let tearDown = try XCTUnwrap(index(of: "page.tearDown"))
        let dismiss = try XCTUnwrap(index(of: "host.dismiss"))
        XCTAssertLessThan(end, tearDown)
        XCTAssertLessThan(end, dismiss)
        XCTAssertFalse(controller.pickerOpen)
    }

    func testPickerClosingAfterThePanelLostKeyHidesIt() {
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .ready))
        page.picker(open: true)
        host.isKey = false
        host.onResignKey?()
        XCTAssertTrue(controller.isVisible)
        let scheduledBefore = scheduler.scheduled.count
        page.picker(open: false)
        XCTAssertEqual(scheduler.scheduled.count, scheduledBefore + 1, "Key settles after the sheet ends; check on the next turn")
        XCTAssertEqual(scheduler.delays.last, 0)
        scheduler.fire(scheduler.scheduled.last!)
        XCTAssertFalse(controller.isVisible, "The user clicked elsewhere while the picker was open")
        XCTAssertEqual(page.tearDownCount, 0)
    }

    func testPickerClosingWhileThePanelIsKeyKeepsIt() {
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .ready))
        page.picker(open: true)
        page.picker(open: false)
        scheduler.fire(scheduler.scheduled.last!)
        XCTAssertTrue(controller.isVisible)
        XCTAssertEqual(host.dismissCount, 0)
    }

    func testTearingDownThePageClearsAnOpenPicker() {
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .ready))
        page.picker(open: true)
        session.reportDisconnected()
        XCTAssertFalse(controller.pickerOpen)
    }

    func testNativeEscapeHidesOnlyWhileNoPageIsShown() {
        let controller = makeController()
        controller.show()
        host.onCancel?()
        XCTAssertFalse(controller.isVisible, "Escape in the spinner state hides")
        controller.show()
        page.send(.hello(state: .ready))
        host.onCancel?()
        XCTAssertTrue(controller.isVisible, "Escape belongs to the page once it is shown")
    }

    func testOpenCiaobotHidesAndPresentsMain() {
        let controller = makeController()
        controller.show()
        page.send(.needsSignIn)
        host.onOpenCiaobot?()
        XCTAssertFalse(controller.isVisible)
        XCTAssertEqual(presentMainCount, 1)
    }

    // MARK: - Sends

    func testCreatedHidesPresentsMainAndOpensTheChat() throws {
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .ready))
        page.send(.created(chatID: "chat-1"))
        XCTAssertFalse(controller.isVisible)
        XCTAssertEqual(host.dismissCount, 1)
        XCTAssertEqual(presentMainCount, 1)
        XCTAssertEqual(loads.count, 1)
        let url = try XCTUnwrap(loads.first)
        XCTAssertEqual(url.path, "/chat/chat-1")
        XCTAssertEqual(origin.navigation(url, userInitiated: false), .inWindow)
    }

    func testCreatedForVoiceOpensTheChatAndStartsVoiceThere() throws {
        var observed = 0
        session.observeLoading = { _, _ in
            observed += 1
            return NSObject()
        }
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .ready))
        page.send(.created(chatID: "chat-1", voice: true))
        XCTAssertFalse(controller.isVisible)
        XCTAssertEqual(page.stopVoiceCount, 1, "The panel's own dictation stops before the handoff")
        XCTAssertEqual(presentMainCount, 1)
        XCTAssertEqual(loads.map(\.path), ["/chat/chat-1"])
        XCTAssertEqual(observed, 1, "The main window waits for the chat to load, then starts voice")

        controller.show()
        page.send(.created(chatID: "chat-2"))
        XCTAssertEqual(loads.map(\.path), ["/chat/chat-1", "/chat/chat-2"])
        XCTAssertEqual(observed, 1, "A plain created keeps the existing handoff")
    }

    func testFocusLossBackgroundsDictationButExplicitCloseStopsIt() throws {
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .ready))
        controller.hide()
        XCTAssertEqual(page.stopVoiceCount, 1)
        XCTAssertLessThan(try XCTUnwrap(index(of: "page.stopVoice")), try XCTUnwrap(index(of: "host.dismiss")))
        controller.show()
        host.onResignKey?()
        XCTAssertNotNil(index(of: "page.backgroundVoice"))
        XCTAssertEqual(page.stopVoiceCount, 1)
        let shown = page.notifyCount
        page.bridge.showSource()
        XCTAssertTrue(controller.isVisible)
        XCTAssertEqual(page.notifyCount, shown + 1)
        page.send(.close)
        XCTAssertEqual(page.stopVoiceCount, 2)
        controller.show()
        controller.toggle()
        XCTAssertEqual(page.stopVoiceCount, 3)
    }

    func testCreatedWhileHiddenIsIgnored() {
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .ready))
        controller.hide()
        page.send(.created(chatID: "chat-1"))
        XCTAssertEqual(presentMainCount, 0)
        XCTAssertTrue(loads.isEmpty)
    }

    func testASendSurvivesFocusLossAndOpensTheChat() {
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .ready))
        page.send(.sending)
        XCTAssertTrue(controller.sendPending)
        XCTAssertEqual(scheduler.delays.last, QuickPanelController.sendResultTimeout)
        host.onResignKey?()
        XCTAssertEqual(host.dismissCount, 1)
        XCTAssertEqual(page.tearDownCount, 0)
        page.send(.created(chatID: "chat-1"))
        XCTAssertFalse(controller.sendPending)
        XCTAssertEqual(presentMainCount, 1)
        XCTAssertEqual(loads.map(\.path), ["/chat/chat-1"])
        page.send(.created(chatID: "chat-2"))
        XCTAssertEqual(presentMainCount, 1)
        XCTAssertEqual(loads.map(\.path), ["/chat/chat-1"])
    }

    func testASendSurvivesAToggleToo() {
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .ready))
        page.send(.sending)
        controller.toggle()
        XCTAssertFalse(controller.isVisible)
        page.send(.created(chatID: "chat-1"))
        XCTAssertEqual(presentMainCount, 1)
        XCTAssertEqual(loads.map(\.path), ["/chat/chat-1"])
    }

    func testSendFailedWhileHiddenStaysHidden() {
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .ready))
        page.send(.sending)
        let sendTimer = scheduler.scheduled.last!
        host.onResignKey?()
        page.send(.sendFailed)
        XCTAssertFalse(controller.sendPending)
        XCTAssertTrue(sendTimer.isCancelled)
        XCTAssertFalse(controller.isVisible)
        XCTAssertEqual(presentMainCount, 0)
        XCTAssertEqual(page.tearDownCount, 0)
        page.send(.created(chatID: "chat-1"))
        XCTAssertEqual(presentMainCount, 0)
        controller.show()
        XCTAssertEqual(pages.calls.count, 1)
        XCTAssertEqual(page.notifyCount, 1)
    }

    func testSendResultTimeoutDropsALateCreatedWhileHidden() {
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .ready))
        page.send(.sending)
        host.onResignKey?()
        scheduler.fire(scheduler.scheduled.last!)
        XCTAssertFalse(controller.sendPending)
        page.send(.created(chatID: "chat-1"))
        XCTAssertEqual(presentMainCount, 0)
        XCTAssertTrue(loads.isEmpty)

        controller.show()
        page.send(.sending)
        scheduler.fire(scheduler.scheduled.last!)
        page.send(.created(chatID: "chat-2"))
        XCTAssertEqual(presentMainCount, 1)
        XCTAssertEqual(loads.map(\.path), ["/chat/chat-2"])
    }

    func testDisconnectDuringASendDropsIt() {
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .ready))
        let livePage = page
        livePage.send(.sending)
        session.reportDisconnected()
        XCTAssertFalse(controller.sendPending)
        livePage.send(.created(chatID: "chat-1"))
        XCTAssertEqual(presentMainCount, 0)
        XCTAssertTrue(loads.isEmpty)
    }

    func testCreatedDoesNotOpenTheChatWhenTheWindowCannotBePresented() {
        presentMainResult = false
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .ready))
        page.send(.created(chatID: "chat-1"))
        XCTAssertEqual(presentMainCount, 1)
        XCTAssertTrue(loads.isEmpty)
    }

    // MARK: - Native states

    func testNeedsSignInShowsTheNativeSignInState() {
        let controller = makeController()
        controller.show()
        let timer = scheduler.scheduled[0]
        page.send(.needsSignIn)
        XCTAssertEqual(controller.state, .signIn)
        XCTAssertEqual(host.states.last, .signIn)
        XCTAssertEqual(host.heights.last, QuickPanelLayout.nativeRowHeight)
        XCTAssertTrue(timer.isCancelled)
        scheduler.fire(timer)
        XCTAssertEqual(page.tearDownCount, 0)
        XCTAssertEqual(presentMainCount, 0)
        controller.hide()
        controller.show()
        XCTAssertEqual(pages.calls.count, 2, "Before any hello, a signed-out page is rebuilt on the next show")

        page.send(.hello(state: .checking))
        page.send(.needsSignIn)
        controller.hide()
        controller.show()
        XCTAssertEqual(pages.calls.count, 2, "After a hello, the next show only notifies")
        XCTAssertEqual(page.notifyCount, 1)
    }

    func testLoadFailureShowsTheUnreachableStateAndRebuildsOnNextShow() {
        let controller = makeController()
        controller.show()
        let first = page
        first.onLoadFailure()
        XCTAssertEqual(controller.state, .unreachable)
        XCTAssertEqual(host.states.last, .unreachable)
        XCTAssertEqual(host.heights.last, QuickPanelLayout.nativeRowHeight)
        XCTAssertTrue(scheduler.pending.isEmpty)
        controller.hide()
        controller.show()
        XCTAssertEqual(first.tearDownCount, 1)
        XCTAssertEqual(pages.calls.count, 2)
        XCTAssertEqual(controller.state, .loading)
    }

    func testResizeIsClampedToTheLayoutBounds() {
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .ready))
        page.send(.resize(height: 10))
        XCTAssertEqual(host.heights.last, QuickPanelLayout.minHeight)
        page.send(.resize(height: 5000))
        XCTAssertEqual(host.heights.last, QuickPanelLayout.maxHeight)
        page.send(.resize(height: 300))
        XCTAssertEqual(host.heights.last, 300)
        _ = controller
    }

    // MARK: - Connection changes and teardown

    func testDisconnectTearsDownThePageAndReleasesTheTrackedView() throws {
        let tracker = SessionViewTracker()
        let controller = makeController(sessionViews: tracker)
        controller.show()
        XCTAssertFalse(tracker.isReleased)
        session.reportDisconnected()
        let detach = try XCTUnwrap(index(of: "host.setPage(nil)"))
        let tearDown = try XCTUnwrap(index(of: "page.tearDown"))
        XCTAssertLessThan(detach, tearDown)
        XCTAssertEqual(page.tearDownCount, 1)
        XCTAssertEqual(host.dismissCount, 1)
        var released: Bool?
        let reported = expectation(description: "released")
        tracker.whenReleased(timeout: 1) {
            released = $0
            reported.fulfill()
        }
        wait(for: [reported], timeout: 3)
        XCTAssertEqual(released, true)
    }

    func testSubscribingWithoutAPageDoesNothing() {
        let controller = makeController()
        XCTAssertTrue(hosts.isEmpty)
        XCTAssertTrue(pages.calls.isEmpty)
        XCTAssertEqual(presentMainCount, 0)
        XCTAssertFalse(controller.isVisible)
    }

    func testServerSwitchTearsDownTheOldPage() {
        let controller = makeController()
        controller.show()
        let first = page
        let other = Origin("https://other.example")!
        session.reportConnected(other, dataStore: .nonPersistent())
        XCTAssertEqual(first.tearDownCount, 1)
        XCTAssertEqual(host.dismissCount, 1)
        controller.show()
        XCTAssertEqual(pages.calls.count, 2)
        XCTAssertEqual(pages.calls[1].origin.canonicalKey, "https://other.example:443")
    }

    func testSameOriginReportKeepsThePage() {
        let controller = makeController()
        controller.show()
        session.reportConnected(origin, dataStore: store)
        XCTAssertEqual(page.tearDownCount, 0)
        controller.show()
        XCTAssertEqual(pages.calls.count, 1)
    }

    func testTearDownIsIdempotent() throws {
        let controller = makeController()
        controller.show()
        page.send(.hello(state: .ready))
        page.send(.sending)
        let livePage = page
        let theHost = host
        controller.tearDown()
        XCTAssertTrue(scheduler.scheduled.allSatisfy(\.isCancelled))
        let detach = try XCTUnwrap(index(of: "host.setPage(nil)"))
        let tearDown = try XCTUnwrap(index(of: "page.tearDown"))
        XCTAssertLessThan(detach, tearDown)
        XCTAssertEqual(livePage.tearDownCount, 1)
        XCTAssertEqual(theHost.dismissCount, 1)
        let events = log.events
        controller.tearDown()
        XCTAssertEqual(log.events, events)
        controller.show()
        XCTAssertEqual(pages.calls.count, 1)
        XCTAssertEqual(presentMainCount, 0)
        XCTAssertEqual(hosts.count, 1)
        XCTAssertFalse(controller.isVisible)
        session.reportDisconnected()
        XCTAssertEqual(log.events, events)
    }
}

final class QuickPanelLayoutTests: XCTestCase {
    func testCornerIsConcentricWithTheComposer() {
        XCTAssertEqual(QuickPanelLayout.cornerRadius(height: 150), 39)
        XCTAssertEqual(QuickPanelLayout.cornerRadius(height: QuickPanelLayout.maxHeight), 39)
    }

    func testShortRowCornerIsCappedAtHalfItsHeight() {
        XCTAssertEqual(QuickPanelLayout.cornerRadius(height: QuickPanelLayout.nativeRowHeight), 36)
        XCTAssertEqual(QuickPanelLayout.cornerRadius(height: 0), 0)
    }

    /// The radius and inset mirror the /quick page; a page change must move them too.
    func testLayoutMatchesTheQuickPage() throws {
        let web = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("web/src")
        let css = try String(contentsOf: web.appendingPathComponent("styles/app.css"), encoding: .utf8)
        XCTAssertTrue(css.contains("--radius-composer: \(Int(QuickPanelLayout.composerRadius))px;"),
                      "--radius-composer in web/src/styles/app.css drifted; update QuickPanelLayout.composerRadius")
        XCTAssertTrue(css.contains("--space-5: \(Int(QuickPanelLayout.pageInset))px;"),
                      "--space-5 in web/src/styles/app.css drifted; update QuickPanelLayout.pageInset")
        let view = try String(contentsOf: web.appendingPathComponent("components/QuickEntryView.vue"), encoding: .utf8)
        XCTAssertNotNil(view.range(of: #"\.quick-entry\s*\{[^}]*padding:\s*var\(--space-5\)"#, options: .regularExpression),
                        ".quick-entry padding in QuickEntryView.vue is no longer var(--space-5); update QuickPanelLayout.pageInset")
    }
}
