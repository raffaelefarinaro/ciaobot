import XCTest
import WebKit

@testable import CiaobotMac

/// Voice in the New Chat panel (#4074): one native session across the main
/// window and the panel, the stop a hidden panel sends, and the main window's
/// `ciaobot-voice-start` handoff after Start voice mode. No real microphone.
@MainActor
final class QuickPanelVoiceTests: XCTestCase {
    private final class Recording: VoiceRecording {
        var cancelled = false
        func rearm(after end: Double?) {}
        func finish() {}
        func cancel() { cancelled = true }
    }

    private final class Owner: VoiceSessionOwner {
        var yields = 0
        func yieldVoice() { yields += 1 }
    }

    // MARK: - NativeVoice.yield

    func testYieldStopsLiveDictationAndTellsThePageOnce() throws {
        let recording = Recording()
        var callback: NativeVoice.RecognitionCallback?
        var events = [[String: String]]()
        let voice = NativeVoice(emit: { events.append($0) }, listen: { _, handler in
            callback = handler
            return recording
        })
        voice.receive(["op": "listen", "id": "a", "language": "auto", "continuous": true], activated: true)
        try XCTUnwrap(callback)(.partial("half a sentence"))
        events.removeAll()

        voice.yield("Moved.")
        XCTAssertTrue(recording.cancelled)
        XCTAssertEqual(events, [["id": "a", "type": "error", "text": "Moved."]])

        callback?(.final("late words"))
        voice.yield("Moved.")
        XCTAssertEqual(events.count, 1, "A late result or a second yield says nothing more")
    }

    func testYieldWhileIdleSaysNothing() {
        var events = [[String: String]]()
        let voice = NativeVoice(emit: { events.append($0) }, listen: { _, _ in Recording() })
        voice.yield("Moved.")
        XCTAssertTrue(events.isEmpty)

        // An ended turn is idle too: the page already has its result.
        var callback: NativeVoice.RecognitionCallback?
        let done = NativeVoice(emit: { events.append($0) }, listen: { _, handler in
            callback = handler
            return Recording()
        })
        done.receive(["op": "listen", "id": "b", "language": "auto"], activated: true)
        callback?(.error("No speech detected."))
        let count = events.count
        done.yield("Moved.")
        XCTAssertEqual(events.count, count)
    }

    // MARK: - Ownership

    func testANewClaimStopsThePreviousOwnerOnly() {
        let ownership = VoiceOwnership()
        let main = Owner(), panel = Owner()
        ownership.claim(main)
        ownership.claim(main)
        XCTAssertEqual(main.yields, 0, "Claiming again is not a takeover")

        ownership.claim(panel)
        XCTAssertEqual(main.yields, 1)
        XCTAssertTrue(ownership.current === panel)

        ownership.release(main)
        XCTAssertTrue(ownership.current === panel, "A stale owner cannot release the current one")
        ownership.release(panel)
        XCTAssertNil(ownership.current)
        ownership.claim(main)
        XCTAssertEqual(panel.yields, 0, "A released owner is never stopped")
    }

    func testReadAloudTakesOnlyAFreeVoice() {
        let ownership = VoiceOwnership()
        let main = Owner(), panel = Owner()
        ownership.claim(panel)
        ownership.claimIfFree(main)
        XCTAssertTrue(ownership.current === panel)
        XCTAssertEqual(panel.yields, 0)
        ownership.release(panel)
        ownership.claimIfFree(main)
        XCTAssertTrue(ownership.current === main)
    }

    func testOwnershipHoldsItsOwnerWeakly() {
        let ownership = VoiceOwnership()
        var owner: Owner? = Owner()
        ownership.claim(owner!)
        owner = nil
        XCTAssertNil(ownership.current)
    }

    // MARK: - Main-window handoff

    private let origin = Origin("https://example.com")!
    private let chatURL = URL(string: "https://example.com/chat/chat-1")!

    @MainActor
    private final class Harness {
        let session = AppSessionStatus()
        let webView = WKWebView(frame: .zero)
        var loads: [URL] = []
        var observers: [(Bool) -> Void] = []
        var dispatched: [(chatID: String, path: String)] = []
        var url: URL?
    }

    private func makeHarness(attach: Bool = true) -> Harness {
        let h = Harness()
        h.session.reportConnected(origin, dataStore: .nonPersistent())
        h.session.loadChatURL = { [unowned h] _, url in h.loads.append(url) }
        h.session.observeLoading = { [unowned h] _, changed in
            h.observers.append(changed)
            return NSObject()
        }
        h.session.documentURL = { [unowned h] _ in h.url }
        h.session.dispatchVoiceStart = { [unowned h] _, chatID, path in h.dispatched.append((chatID, path)) }
        if attach { h.session.attachWebView(h.webView, for: origin) }
        return h
    }

    func testVoiceStartWaitsForTheChatDocumentAndFiresOnce() throws {
        let h = makeHarness()
        XCTAssertTrue(h.session.openChat(chatID: "chat-1", startVoice: true))
        XCTAssertEqual(h.loads, [chatURL])
        let changed = try XCTUnwrap(h.observers.first)
        changed(false)
        XCTAssertTrue(h.dispatched.isEmpty, "The initial idle value is before the load")
        changed(true)
        h.url = chatURL
        changed(false)
        XCTAssertEqual(h.dispatched.map(\.chatID), ["chat-1"])
        XCTAssertEqual(h.dispatched.map(\.path), ["/chat/chat-1"])
        changed(true)
        changed(false)
        XCTAssertEqual(h.dispatched.count, 1)
    }

    func testAPlainOpenNeverStartsVoice() {
        let h = makeHarness()
        h.session.openChat(chatID: "chat-1")
        XCTAssertEqual(h.loads, [chatURL])
        XCTAssertTrue(h.observers.isEmpty)
    }

    func testALoadThatEndsElsewhereDropsTheVoiceStart() throws {
        let h = makeHarness()
        h.session.openChat(chatID: "chat-1", startVoice: true)
        let changed = try XCTUnwrap(h.observers.first)
        changed(true)
        h.url = URL(string: "https://example.com/login")!
        changed(false)
        h.url = chatURL
        changed(true)
        changed(false)
        XCTAssertTrue(h.dispatched.isEmpty)

        let other = makeHarness()
        other.session.openChat(chatID: "chat-1", startVoice: true)
        other.observers[0](true)
        other.url = URL(string: "https://elsewhere.example/chat/chat-1")!
        other.observers[0](false)
        XCTAssertTrue(other.dispatched.isEmpty, "Another origin never gets the event")
    }

    func testANewerNavigationOrConnectionChangeDropsTheVoiceStart() throws {
        let h = makeHarness()
        h.session.openChat(chatID: "chat-1", startVoice: true)
        let first = try XCTUnwrap(h.observers.first)
        first(true)
        h.session.openChat(chatID: "chat-2")
        h.url = chatURL
        first(false)
        XCTAssertTrue(h.dispatched.isEmpty)

        let d = makeHarness()
        d.session.openChat(chatID: "chat-1", startVoice: true)
        d.observers[0](true)
        d.session.reportDisconnected()
        d.url = chatURL
        d.observers[0](false)
        XCTAssertTrue(d.dispatched.isEmpty)
    }

    func testAQueuedVoiceChatStartsVoiceAfterTheViewAttaches() throws {
        let h = makeHarness(attach: false)
        XCTAssertTrue(h.session.openChat(chatID: "chat-1", startVoice: true))
        XCTAssertTrue(h.loads.isEmpty)
        h.session.attachWebView(h.webView, for: origin)
        let deadline = Date().addingTimeInterval(2)
        while h.observers.isEmpty && Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.01)) }
        XCTAssertEqual(h.loads, [chatURL])
        let changed = try XCTUnwrap(h.observers.first)
        changed(true)
        h.url = chatURL
        changed(false)
        XCTAssertEqual(h.dispatched.map(\.chatID), ["chat-1"])
    }

    /// The real dispatch reaches a page listener on the chat path, and only there.
    func testTheDispatchedEventReachesThePageOnTheChatPath() throws {
        let session = AppSessionStatus()
        let webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 200, height: 200))
        func load(_ url: URL) {
            webView.loadHTMLString("<!doctype html><script>window.__ready = true;</script>", baseURL: url)
            let deadline = Date().addingTimeInterval(20)
            while Date() < deadline {
                if js(webView, "document.readyState === 'complete' && window.__ready === true") as? Bool == true { return }
                RunLoop.main.run(until: Date().addingTimeInterval(0.05))
            }
            XCTFail("The page did not become ready")
        }
        load(chatURL)
        _ = js(webView, """
            window.__starts = [];
            addEventListener('\(AppSessionStatus.voiceStartEvent)', e => window.__starts.push(e.detail.chatId));
            """)
        session.dispatchVoiceStart(webView, "chat-1", "/chat/other")
        session.dispatchVoiceStart(webView, "chat-1", "/chat/chat-1")
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline, (js(webView, "window.__starts.length") as? Int ?? 0) < 1 {
            RunLoop.main.run(until: Date().addingTimeInterval(0.02))
        }
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        XCTAssertEqual(js(webView, "JSON.stringify(window.__starts)") as? String, #"["chat-1"]"#)
    }

    /// Mac and PWA must agree on the event name and the `created` voice flag.
    func testTheHandoffContractMatchesThePWA() throws {
        let web = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("web/src/lib")
        let handoff = try String(contentsOf: web.appendingPathComponent("voiceHandoff.ts"), encoding: .utf8)
        XCTAssertTrue(handoff.contains("VOICE_START_EVENT = '\(AppSessionStatus.voiceStartEvent)'"),
                      "web/src/lib/voiceHandoff.ts renamed the voice start event; update AppSessionStatus.voiceStartEvent")
        let bridge = try String(contentsOf: web.appendingPathComponent("quickPanelBridge.ts"), encoding: .utf8)
        XCTAssertTrue(bridge.contains("{ type: 'created', chatId, voice: true }"),
                      "web/src/lib/quickPanelBridge.ts changed the created voice message; update QuickPanelMessage.decode")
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
}
