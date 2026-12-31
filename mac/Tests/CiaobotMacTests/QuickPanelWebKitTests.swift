import XCTest
import WebKit
import AppKit

@testable import CiaobotMac

/// Drives the `ciaobotQuickPanel` handler, its decoder and the `.quickPanel`
/// navigation profile with real `WKWebView`s in never-shown windows.
@MainActor
final class QuickPanelWebKitTests: XCTestCase {
    private static var retained: [AnyObject] = []
    private let origin = Origin("https://example.com")!
    private let quickURL = URL(string: "https://example.com/quick")!

    private final class Recorder {
        var messages: [QuickPanelMessage] = []
    }

    private struct Harness {
        let coordinator: WebWindow.Coordinator
        let webView: WKWebView
        let recorder: Recorder
    }

    private func makeHarness(profile: WebWindowNavigationProfile = .quickPanel, withBridge: Bool = true) -> Harness {
        let recorder = Recorder()
        let bridge = withBridge ? QuickPanelBridge { recorder.messages.append($0) } : nil
        let coordinator = WebWindow.Coordinator(
            origin: origin,
            onFailure: nil,
            downloadFailure: { _ in },
            filePanel: { _, completion in completion(nil) },
            downloadDestination: { _, completion in completion(nil) },
            openExternal: { _ in },
            navigationProfile: profile,
            quickPanel: bridge
        )
        let webView = WebWindow.Coordinator.makeWebView(origin: origin, coordinator: coordinator)
        webView.frame = NSRect(x: 0, y: 0, width: 400, height: 300)
        let window = NSWindow(contentRect: webView.frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.contentView = webView
        // Never ordered front, like AppSettingsWebKitTests: shown windows
        // starve the WebKit tests that run later.
        Self.retained.append(window)
        Self.retained.append(coordinator)
        if let bridge { Self.retained.append(bridge) }
        return Harness(coordinator: coordinator, webView: webView, recorder: recorder)
    }

    private func load(_ h: Harness) {
        h.webView.loadHTMLString(
            "<!doctype html><html><body><p>quick</p><script>window.__ready = true;</script></body></html>",
            baseURL: quickURL
        )
        let deadline = Date().addingTimeInterval(20)
        while Date() < deadline {
            if js(h.webView, "document.readyState === 'complete' && window.__ready === true") as? Bool == true { return }
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        }
        XCTFail("The page did not become ready")
    }

    private func js(_ webView: WKWebView, _ script: String) -> Any? {
        var result: Any?
        var done = false
        webView.evaluateJavaScript(script) { value, _ in
            result = value
            done = true
        }
        let deadline = Date().addingTimeInterval(2)
        while !done && Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.01)) }
        return result
    }

    private func handle(_ h: Harness, isMainFrame: Bool = true, scheme: String = "https", host: String = "example.com",
                        port: Int = 443, view: WKWebView? = nil, documentURL: URL? = URL(string: "https://example.com/quick"),
                        body: Any = ["type": "close"]) -> QuickPanelMessage? {
        h.coordinator.handleQuickPanelMessage(isMainFrame: isMainFrame, scheme: scheme, host: host, port: port,
                                              view: view ?? h.webView, documentURL: documentURL, body: body)
    }

    func testOnlyThePanelViewHasTheQuickHandler() {
        let main = makeHarness(profile: .main, withBridge: false)
        load(main)
        XCTAssertEqual(js(main.webView, "typeof window.webkit.messageHandlers.ciaobotQuickPanel") as? String, "undefined")

        let mainWithBridge = makeHarness(profile: .main, withBridge: true)
        load(mainWithBridge)
        XCTAssertEqual(js(mainWithBridge.webView, "typeof window.webkit.messageHandlers.ciaobotQuickPanel") as? String,
                       "undefined", "A main-profile view never gets the handler, even when handed a bridge")

        let panel = makeHarness()
        load(panel)
        XCTAssertEqual(js(panel.webView, "typeof window.webkit.messageHandlers.ciaobotQuickPanel") as? String, "object")

        let panelWithoutBridge = makeHarness(withBridge: false)
        load(panelWithoutBridge)
        XCTAssertEqual(js(panelWithoutBridge.webView, "typeof window.webkit.messageHandlers.ciaobotQuickPanel") as? String,
                       "undefined")
    }

    func testValidMessagesFromTheQuickDocumentReachTheBridge() {
        let h = makeHarness()
        load(h)
        _ = js(h.webView, """
        (() => {
          const bridge = window.webkit.messageHandlers.ciaobotQuickPanel;
          bridge.postMessage({type: 'hello', v: 1, state: 'ready'});
          bridge.postMessage({type: 'resize', height: 300});
          bridge.postMessage({type: 'close'});
          bridge.postMessage({type: 'sending'});
          bridge.postMessage({type: 'sendFailed'});
          bridge.postMessage({type: 'created', chatId: 'abc-1'});
          bridge.postMessage({type: 'needsSignIn'});
          return true;
        })()
        """)
        let expected: [QuickPanelMessage] = [
            .hello(state: .ready), .resize(height: 300), .close, .sending, .sendFailed,
            .created(chatID: "abc-1"), .needsSignIn,
        ]
        let deadline = Date().addingTimeInterval(5)
        while h.recorder.messages.count < expected.count && Date() < deadline {
            RunLoop.main.run(until: Date().addingTimeInterval(0.02))
        }
        XCTAssertEqual(h.recorder.messages, expected)
    }

    func testDecodeRefusesEveryMalformedShape() {
        let bodies: [Any] = [
            ["type": "hello", "v": 2, "state": "ready"],
            ["type": "hello", "v": true, "state": "ready"],
            ["type": "hello", "v": 1],
            ["type": "hello", "v": 1, "state": "bogus"],
            ["type": "hello", "v": 1, "state": 1],
            ["type": "hello"],
            ["type": "sending", "x": 1],
            ["type": "sendFailed", "error": "x"],
            ["type": "resize", "height": "300"],
            ["type": "resize", "height": true],
            ["type": "resize", "height": Double.nan],
            ["type": "resize", "height": 0],
            ["type": "resize", "height": 10_001],
            ["type": "resize", "height": 300, "x": 1],
            ["type": "created", "chatId": "../x"],
            ["type": "created", "chatId": "a/b"],
            ["type": "created", "chatId": ""],
            ["type": "created", "chatId": String(repeating: "a", count: 201)],
            ["type": "created", "chatId": "é"],
            ["type": "created", "chatId": 42],
            ["type": "created", "chatId": "abc-1", "voice": 1],
            ["type": "created", "chatId": "abc-1", "voice": "true"],
            ["type": "created", "chatId": "abc-1", "voice": NSNull()],
            ["type": "created", "chatId": "abc-1", "voice": true, "x": 1],
            ["type": "created", "chatId": "abc-1", "x": true],
            ["type": "created", "chatId": "../x", "voice": true],
            ["type": "close", "x": 1],
            ["type": "open"],
            "close",
            [1, 2],
            NSNull(),
        ]
        for body in bodies {
            XCTAssertNil(QuickPanelMessage.decode(body), "\(body)")
        }
        // The valid shapes, for contrast.
        XCTAssertEqual(QuickPanelMessage.decode(["type": "hello", "v": 1, "state": "signIn"]), .hello(state: .signIn))
        XCTAssertEqual(QuickPanelMessage.decode(["type": "resize", "height": 300]), .resize(height: 300))
        XCTAssertEqual(QuickPanelMessage.decode(["type": "created", "chatId": "abc-1"]), .created(chatID: "abc-1"))
        XCTAssertEqual(QuickPanelMessage.decode(["type": "created", "chatId": "abc-1", "voice": true]),
                       .created(chatID: "abc-1", voice: true))
        XCTAssertEqual(QuickPanelMessage.decode(["type": "created", "chatId": "abc-1", "voice": false]),
                       .created(chatID: "abc-1"))
    }

    // MARK: - Voice

    func testOnlyThePanelPageAndTheMainWindowGetTheVoiceBridge() {
        let panel = makeHarness()
        load(panel)
        XCTAssertEqual(js(panel.webView, "typeof window.webkit.messageHandlers.ciaoVoice") as? String, "object")
        XCTAssertEqual(js(panel.webView, "window.ciaoVoicePhrases") as? Bool, true)
        XCTAssertEqual(js(panel.webView, "window.ciaoVoicePause") as? Bool, true)
        XCTAssertEqual(js(panel.webView, "typeof window.webkit.messageHandlers.ciaoVoiceIntent") as? String, "undefined",
                       "The activation channel lives in its own content world")

        let panelWithoutBridge = makeHarness(withBridge: false)
        load(panelWithoutBridge)
        XCTAssertEqual(js(panelWithoutBridge.webView, "typeof window.webkit.messageHandlers.ciaoVoice") as? String, "undefined")

        let hostChat = makeHarness(profile: .hostChat, withBridge: true)
        load(hostChat)
        XCTAssertEqual(js(hostChat.webView, "typeof window.webkit.messageHandlers.ciaoVoice") as? String, "undefined")
    }

    func testPanelVoiceOnlyAcceptsTheCommittedQuickDocument() {
        let h = makeHarness()
        load(h)
        func accepts(main: Bool = true, host: String = "example.com", port: Int = 443) -> Bool {
            h.coordinator.acceptsVoice(view: h.webView, main: main, scheme: "https", host: host, port: port)
        }
        XCTAssertTrue(accepts())
        XCTAssertFalse(accepts(main: false))
        XCTAssertFalse(accepts(host: "foreign.example"))
        XCTAssertFalse(accepts(port: 444))
        XCTAssertFalse(h.coordinator.acceptsVoice(view: makeHarness().webView, main: true, scheme: "https",
                                                  host: "example.com", port: 443))

        // The same origin but not `/quick` (a page that rewrote its URL).
        _ = js(h.webView, "history.pushState({}, '', '/chat/x')")
        XCTAssertFalse(accepts())
        _ = js(h.webView, "history.pushState({}, '', '/quick')")
        XCTAssertTrue(accepts())

        h.coordinator.handleProvisionalStart(from: h.webView, navigation: NSObject())
        XCTAssertFalse(accepts(), "A document that has not committed yet gets no voice")

        let released = makeHarness()
        load(released)
        released.coordinator.prepareForRelease()
        XCTAssertFalse(released.coordinator.acceptsVoice(view: released.webView, main: true, scheme: "https",
                                                         host: "example.com", port: 443))
    }

    /// A listen without a trusted click is refused exactly like the main
    /// window's: no microphone, an `activation` error to the page.
    func testPanelListenWithoutAClickIsRefused() {
        let h = makeHarness()
        load(h)
        _ = js(h.webView, """
            window.addEventListener('ciao-voice', e => window.voiceResult = e.detail);
            window.webkit.messageHandlers.ciaoVoice.postMessage({op:'listen',id:'q1',language:'auto',manual:true});
            """)
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline && js(h.webView, "!!window.voiceResult") as? Bool != true {
            RunLoop.main.run(until: Date().addingTimeInterval(0.01))
        }
        XCTAssertEqual(js(h.webView, "window.voiceResult?.type") as? String, "error")
        XCTAssertEqual(js(h.webView, "window.voiceResult?.reason") as? String, "activation")
    }

    func testCoordinatorRefusesMessagesOutsideTheCommittedQuickDocument() {
        let h = makeHarness()
        let other = makeHarness()
        XCTAssertEqual(handle(h), .close)
        XCTAssertNil(handle(h, isMainFrame: false))
        XCTAssertNil(handle(h, host: "foreign.example"))
        XCTAssertNil(handle(h, scheme: "http"))
        XCTAssertNil(handle(h, view: other.webView))
        XCTAssertNil(handle(h, documentURL: URL(string: "https://example.com/")))
        XCTAssertNil(handle(h, documentURL: URL(string: "https://example.com/quick?x=1")))
        XCTAssertNil(handle(h, documentURL: nil))
        XCTAssertNil(handle(h, body: ["type": "close", "x": 1]))

        h.coordinator.handleProvisionalStart(from: h.webView, navigation: NSObject())
        XCTAssertNil(handle(h), "A message before the new document commits belongs to the old one")

        let released = makeHarness()
        XCTAssertEqual(handle(released), .close)
        released.coordinator.prepareForRelease()
        XCTAssertNil(handle(released))
    }

    func testQuickNavigationAllowsOnlyTheQuickRoute() {
        let coordinator = makeHarness().coordinator
        func allowed(_ string: String, main: Bool? = true, method: String = "GET", download: Bool = false) -> Bool {
            coordinator.quickPanelActionAllowed(url: URL(string: string)!, targetFrameIsMain: main, navigationType: .other,
                                                shouldPerformDownload: download, httpMethod: method)
        }
        XCTAssertTrue(allowed("https://example.com/quick"))
        XCTAssertFalse(allowed("https://example.com/quick?x=1"))
        XCTAssertFalse(allowed("https://example.com/quick?"))
        XCTAssertFalse(allowed("https://example.com/quick#a"))
        XCTAssertFalse(allowed("https://example.com/quick/"))
        XCTAssertFalse(allowed("https://example.com/"))
        XCTAssertFalse(allowed("https://example.com/chat/x"))
        XCTAssertFalse(allowed("https://foreign.example/quick"))
        XCTAssertFalse(allowed("https://example.com/quick", main: false))
        XCTAssertFalse(allowed("https://example.com/quick", main: nil))
        XCTAssertFalse(allowed("https://example.com/quick", method: "POST"))
        XCTAssertFalse(allowed("https://example.com/quick", download: true))

        let main = makeHarness(profile: .main, withBridge: false).coordinator
        XCTAssertFalse(main.quickPanelActionAllowed(url: quickURL, targetFrameIsMain: true, navigationType: .other,
                                                    shouldPerformDownload: false, httpMethod: "GET"))
    }

    func testBlockedSignInRedirectReportsNeedsSignIn() {
        let h = makeHarness()
        func decide(_ string: String) -> WKNavigationActionPolicy? {
            var decided: WKNavigationActionPolicy?
            h.coordinator.decideQuickPanelAction(url: URL(string: string)!, targetFrameIsMain: true, navigationType: .other,
                                                 shouldPerformDownload: false, httpMethod: "GET") { decided = $0 }
            return decided
        }
        XCTAssertEqual(decide("https://example.com/login"), .cancel)
        XCTAssertEqual(h.recorder.messages, [.needsSignIn])
        XCTAssertEqual(decide("https://example.com/login?returnTo=%2Fquick"), .cancel)
        XCTAssertEqual(h.recorder.messages, [.needsSignIn, .needsSignIn])
        XCTAssertEqual(decide("https://example.com/settings"), .cancel)
        XCTAssertEqual(h.recorder.messages, [.needsSignIn, .needsSignIn])
        XCTAssertEqual(decide("https://example.com/quick"), .allow)
        XCTAssertEqual(h.recorder.messages, [.needsSignIn, .needsSignIn])
    }

    func testQuickResponsesAllowOnlyTheQuickDocument() {
        let coordinator = makeHarness().coordinator
        XCTAssertTrue(coordinator.quickPanelResponseAllowed(url: quickURL, canShowMIMEType: true, isAttachment: false))
        XCTAssertFalse(coordinator.quickPanelResponseAllowed(url: quickURL, canShowMIMEType: false, isAttachment: false))
        XCTAssertFalse(coordinator.quickPanelResponseAllowed(url: quickURL, canShowMIMEType: true, isAttachment: true))
        XCTAssertFalse(coordinator.quickPanelResponseAllowed(url: URL(string: "https://example.com/")!,
                                                             canShowMIMEType: true, isAttachment: false))
        XCTAssertFalse(coordinator.quickPanelResponseAllowed(url: URL(string: "https://foreign.example/quick")!,
                                                             canShowMIMEType: true, isAttachment: false))
        let main = makeHarness(profile: .main, withBridge: false).coordinator
        XCTAssertFalse(main.quickPanelResponseAllowed(url: quickURL, canShowMIMEType: true, isAttachment: false))
    }

    func testQuickPanelNeverCreatesPopups() {
        let panel = makeHarness().coordinator
        XCTAssertFalse(panel.permitsPopupCreation)
        XCTAssertNil(panel.createAllowedPopup { XCTFail("must not create"); return nil })

        let main = makeHarness(profile: .main, withBridge: false).coordinator
        var called = false
        _ = main.createAllowedPopup { called = true; return nil }
        XCTAssertTrue(called)
    }

    func testPageTearDownReleasesTheWebView() {
        let tracker = SessionViewTracker()
        weak var view: NSView?
        autoreleasepool {
            var page: QuickPanelWebPage? = QuickPanelWebPage(
                origin: origin, store: .nonPersistent(), tlsIdentity: nil,
                bridge: QuickPanelBridge { _ in }, onLoadFailure: {}
            )
            view = page?.view
            tracker.attachAuxiliary(page!.view)
            page?.tearDown()
            page = nil
        }
        var released: Bool?
        let reported = expectation(description: "released")
        tracker.whenReleased(timeout: 2) {
            released = $0
            reported.fulfill()
        }
        wait(for: [reported], timeout: 5)
        XCTAssertEqual(released, true)
        XCTAssertNil(view)
    }

    private final class PickerRecorder {
        var requests: [FilePanelRequest] = []
        var windows: [NSWindow?] = []
        var selection: [URL]?
        var pickerStates: [Bool] = []
    }

    /// A real panel page whose open-panel presenter is a fake, in a never-shown
    /// window. Returns the page, its window and the recorder.
    private func makePickerPage() -> (QuickPanelWebPage, NSWindow, PickerRecorder) {
        let recorder = PickerRecorder()
        let page = QuickPanelWebPage(
            origin: origin, store: .nonPersistent(), tlsIdentity: nil,
            bridge: QuickPanelBridge(receive: { _ in }, filePicker: { recorder.pickerStates.append($0) }),
            onLoadFailure: {},
            presentFilePanel: { request, window, completion in
                recorder.requests.append(request)
                recorder.windows.append(window)
                completion(recorder.selection)
            }
        )
        page.view.frame = NSRect(x: 0, y: 0, width: 400, height: 300)
        let window = NSWindow(contentRect: page.view.frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.contentView = page.view
        Self.retained.append(window)
        Self.retained.append(page)
        return (page, window, recorder)
    }

    private func loadPickerFixture(_ webView: WKWebView) {
        webView.loadHTMLString("""
        <!doctype html><html><body>
        <input id="multi" type="file" multiple><input id="dir" type="file" webkitdirectory multiple>
        <script>
          window.picked = null;
          for (const id of ['multi', 'dir']) document.getElementById(id).addEventListener('change', e => {
            window.picked = Array.from(e.target.files).map(f => f.name).join(',');
          });
          window.__ready = true;
        </script></body></html>
        """, baseURL: quickURL)
        let deadline = Date().addingTimeInterval(20)
        while Date() < deadline {
            if js(webView, "document.readyState === 'complete' && window.__ready === true") as? Bool == true { return }
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        }
        XCTFail("The page did not become ready")
    }

    private func waitFor(_ timeout: TimeInterval = 3, _ condition: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if condition() { return true }
            RunLoop.main.run(until: Date().addingTimeInterval(0.02))
        }
        return condition()
    }

    func testThePanelPageOpensTheFilePickerOnItsWindowAndReturnsTheSelection() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("quick-picker-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let first = directory.appendingPathComponent("first.txt")
        let second = directory.appendingPathComponent("second.txt")
        try Data("one".utf8).write(to: first)
        try Data("two".utf8).write(to: second)

        let (page, window, recorder) = makePickerPage()
        let webView = try XCTUnwrap(page.view as? WKWebView)
        loadPickerFixture(webView)

        recorder.selection = [first, second]
        _ = js(webView, "document.getElementById('multi').click(); true")
        XCTAssertTrue(waitFor { recorder.requests.count == 1 })
        XCTAssertEqual(recorder.requests.first?.allowsMultipleSelection, true)
        XCTAssertEqual(recorder.requests.first?.allowsDirectories, false)
        XCTAssertTrue(recorder.windows.first.flatMap { $0 } === window, "The picker is attached to the panel's window")
        XCTAssertTrue(waitFor { self.js(webView, "window.picked") as? String == "first.txt,second.txt" })
        XCTAssertEqual(recorder.pickerStates, [true, false])

        recorder.selection = [directory]
        _ = js(webView, "document.getElementById('dir').click(); true")
        XCTAssertTrue(waitFor { recorder.requests.count == 2 })
        XCTAssertEqual(recorder.requests.last?.allowsDirectories, true)
        XCTAssertEqual(recorder.pickerStates, [true, false, true, false])
    }

    func testCancellingThePanelPickerReturnsNoSelection() throws {
        let (page, _, recorder) = makePickerPage()
        let webView = try XCTUnwrap(page.view as? WKWebView)
        loadPickerFixture(webView)
        recorder.selection = nil
        _ = js(webView, "document.getElementById('multi').click(); true")
        XCTAssertTrue(waitFor { recorder.requests.count == 1 })
        XCTAssertTrue(waitFor { recorder.pickerStates == [true, false] })
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        XCTAssertNil(js(webView, "window.picked") as? String, "A cancelled picker selects nothing")
    }

    func testTheMainWindowStillUsesItsOwnFilePanelHandler() throws {
        var requests: [FilePanelRequest] = []
        let coordinator = WebWindow.Coordinator(
            origin: origin, onFailure: nil, downloadFailure: { _ in },
            filePanel: { request, completion in
                requests.append(request)
                completion(nil)
            },
            downloadDestination: { _, completion in completion(nil) }, openExternal: { _ in }
        )
        let webView = WebWindow.Coordinator.makeWebView(origin: origin, coordinator: coordinator)
        webView.frame = NSRect(x: 0, y: 0, width: 400, height: 300)
        let window = NSWindow(contentRect: webView.frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.contentView = webView
        Self.retained.append(window)
        Self.retained.append(coordinator)
        loadPickerFixture(webView)
        _ = js(webView, "document.getElementById('dir').click(); true")
        XCTAssertTrue(waitFor { requests.count == 1 })
        XCTAssertEqual(requests.first, FilePanelRequest(allowsMultipleSelection: true, allowsDirectories: true, isMainFrame: true))
    }

    /// The presenter's one-picker lock is released when the panel's sheet is
    /// ended as cancelled, so the main window's Attach is not refused later.
    func testFilePanelPresenterReleasesItsLockWhenTheSheetIsCancelled() {
        var pending: [([URL]?) -> Void] = []
        var windows: [NSWindow?] = []
        let presenter = FilePanelPresenter { _, window, finish in
            windows.append(window)
            pending.append(finish)
        }
        let request = FilePanelRequest(allowsMultipleSelection: false, allowsDirectories: false, isMainFrame: true)
        let sheetHost = NSWindow(contentRect: .zero, styleMask: [.titled], backing: .buffered, defer: true)

        var first: [URL]?? = .none
        presenter.present(request, attachedTo: sheetHost) { first = .some($0) }
        XCTAssertTrue(presenter.isActive)
        XCTAssertTrue(windows.first.flatMap { $0 } === sheetHost)

        var refused: [URL]?? = .none
        presenter.present(request) { refused = .some($0) }
        XCTAssertEqual(refused, .some(nil), "A second picker is refused while one is open")
        XCTAssertEqual(pending.count, 1)

        // `endSheet(_:returnCode: .cancel)` runs the sheet's completion with no selection.
        pending[0](nil)
        XCTAssertEqual(first, .some(nil))
        XCTAssertFalse(presenter.isActive)

        presenter.present(request) { _ in }
        XCTAssertEqual(pending.count, 2, "The main window's picker is not refused after the panel's sheet was ended")
        XCTAssertNil(windows.last.flatMap { $0 })
    }

    func testQuickLinkBuildsAndRecognisesOnlyTheQuickRoute() {
        XCTAssertEqual(QuickPanelLink.url(origin: origin)?.absoluteString, "https://example.com/quick")
        XCTAssertTrue(QuickPanelLink.isQuickURL(quickURL, origin: origin))
        XCTAssertFalse(QuickPanelLink.isQuickURL(nil, origin: origin))
        XCTAssertFalse(QuickPanelLink.isQuickURL(URL(string: "https://example.com/quick?"), origin: origin))
        XCTAssertTrue(QuickPanelLink.isSignInURL(URL(string: "https://example.com/login")!, origin: origin))
        XCTAssertTrue(QuickPanelLink.isSignInURL(URL(string: "https://example.com/login/x?y=1#z")!, origin: origin))
        XCTAssertFalse(QuickPanelLink.isSignInURL(URL(string: "https://example.com/loginx")!, origin: origin))
        XCTAssertFalse(QuickPanelLink.isSignInURL(URL(string: "https://foreign.example/login")!, origin: origin))
    }
}
