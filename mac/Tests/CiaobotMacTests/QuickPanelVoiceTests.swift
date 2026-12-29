import XCTest
import WebKit

@testable import CiaobotMac

/// Voice in the New Chat panel (#4074): one native session across the main
/// window and the panel, the stop a hidden panel sends, and the main window's
/// `ciaobot-voice-start` handoff after Start voice mode. No real microphone.
@MainActor
final class QuickPanelVoiceTests: XCTestCase {
    private final class Recording: VoiceRecording {
        var mayStart: (() -> Bool)?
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
        }, fluid: { _, _ in nil })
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

    func testAdmitClaimsWhenActivatedAndOtherwiseOnlyAFreeVoice() {
        let ownership = VoiceOwnership()
        let main = Owner(), panel = Owner()
        XCTAssertTrue(ownership.admit(panel, activated: true))
        XCTAssertFalse(ownership.admit(main, activated: false), "Read-aloud never plays over another view")
        XCTAssertTrue(ownership.current === panel)
        XCTAssertEqual(panel.yields, 0)
        XCTAssertTrue(ownership.admit(panel, activated: false), "The owner itself may read aloud")
        ownership.release(panel)
        XCTAssertTrue(ownership.admit(main, activated: false))
        XCTAssertTrue(ownership.current === main)
        XCTAssertTrue(ownership.admit(panel, activated: true))
        XCTAssertEqual(main.yields, 1)
    }

    // MARK: - Two bridges

    private final class FakeRecording: VoiceRecording {
        var mayStart: (() -> Bool)?
        var cancelled = false
        func rearm(after end: Double?) {}
        func finish() {}
        func cancel() { cancelled = true }
    }

    @MainActor
    private final class FakePlayback: VoicePlayback {
        var started = 0
        var stopped = false
        var event: (@MainActor (PlaybackEvent) -> Void)?
        func start(_ speech: SpeechPlan, language: String, rate: Float, output: String,
                   event: @escaping @MainActor (PlaybackEvent) -> Void) {
            started += 1
            self.event = event
            event(.ready)
        }
        func monitor(language: String, result: @escaping NativeVoice.RecognitionCallback) -> VoiceRecording? { nil }
        var pauses = [Bool]()
        func setPaused(_ paused: Bool) { pauses.append(paused) }
        func stop() { stopped = true }
    }

    /// One real `VoiceBridge` with fake audio; `handle` is the entry its
    /// `ciaoVoice` handler uses once the document is accepted.
    @MainActor
    private final class Side {
        let bridge: VoiceBridge
        var events: [[String: String]] = []
        var recordings: [FakeRecording] = []
        var callbacks: [NativeVoice.RecognitionCallback] = []
        let playback = FakePlayback()
        private static var retained: [AnyObject] = []

        init(ownership: VoiceOwnership, origin: Origin) {
            let coordinator = WebWindow.Coordinator(
                origin: origin, onFailure: nil, downloadFailure: { _ in },
                filePanel: { _, completion in completion(nil) },
                downloadDestination: { _, completion in completion(nil) }, openExternal: { _ in })
            Self.retained.append(coordinator)
            weak var weakSelf: Side?
            let playback = self.playback
            bridge = VoiceBridge(controller: WKUserContentController(), coordinator: coordinator,
                                 ownership: ownership, makeVoice: { emit in
                NativeVoice(emit: emit, listen: { _, callback in
                    let recording = FakeRecording()
                    weakSelf?.recordings.append(recording)
                    weakSelf?.callbacks.append(callback)
                    return recording
                }, fluid: { _, _ in nil }, playback: { playback })
            })
            weakSelf = self
        }

        func send(_ body: [String: Any]) {
            bridge.handle(body, visible: true) { [weak self] in self?.events.append($0) }
        }

        func listen(_ id: String, extra: [String: Any] = [:]) {
            bridge.activate()
            send(["op": "listen", "id": id, "language": "auto"].merging(extra) { $1 })
        }

        func speak(_ id: String) {
            send(["op": "speak", "id": id, "language": "auto", "text": "Hello", "monitor": true])
        }
    }

    private func sides() -> (VoiceOwnership, Side, Side) {
        let ownership = VoiceOwnership()
        return (ownership, Side(ownership: ownership, origin: origin), Side(ownership: ownership, origin: origin))
    }

    func testVoicePanelFollowsDisplayChangesIncludingPointerOverDock() {
        let main = NSRect(x: 0, y: 0, width: 1440, height: 900)
        let left = NSRect(x: -1920, y: -180, width: 1920, height: 1080)
        let visible = NSRect(x: -1920, y: -100, width: 1920, height: 980)
        var placement = VoicePanelPlacement()
        func move(_ x: CGFloat, _ y: CGFloat) -> NSPoint? {
            placement.origin(pointer: NSPoint(x: x, y: y), screens: [(main, main), (left, visible)],
                             fallback: main, width: 328)
        }
        XCTAssertEqual(move(-500, -150), NSPoint(x: -1124, y: -84))
        XCTAssertNil(move(-120, 300))
        XCTAssertEqual(move(200, 300), NSPoint(x: 556, y: 16))
        XCTAssertNil(move(400, 500))
        XCTAssertEqual(move(-500, 200), NSPoint(x: -1124, y: -84))
    }

    func testFloatingPanelLeavesKeyboardInTheCurrentApp() {
        let controls = BackgroundVoiceControls(dictating: true, paused: false, canPause: true,
                                              showSource: {}, toggle: {}, stop: {})
        let panel = BackgroundVoicePanel(controls: controls)
        XCTAssertFalse(panel.canBecomeKey)
        XCTAssertFalse(panel.canBecomeMain)
        XCTAssertFalse(panel.canHide)
        XCTAssertFalse(panel.hidesOnDeactivate)
        XCTAssertTrue(panel.styleMask.contains(.nonactivatingPanel))
        XCTAssertTrue(panel.collectionBehavior.contains([.canJoinAllSpaces, .fullScreenAuxiliary]))
        XCTAssertEqual(panel.contentView?.acceptsFirstMouse(for: nil), true)
        XCTAssertEqual(panel.frame.size, NSSize(width: 328, height: 62))
    }

    func testCoveredDictationKeepsOnlyTheActiveCapture() {
        let (ownership, main, panel) = sides()
        main.listen("draft", extra: ["continuous": true, "background": true])
        main.bridge.activate()
        main.bridge.covered()
        XCTAssertFalse(main.recordings[0].cancelled)
        main.send(["op": "listen", "id": "draft", "language": "auto"])
        XCTAssertFalse(main.events.contains { $0["type"] == "error" })
        XCTAssertTrue(ownership.current === main.bridge)
        main.send(["op": "listen", "id": "untrusted", "language": "auto"])
        XCTAssertEqual(main.recordings.count, 1)
        XCTAssertEqual(main.events.last?["reason"], "activation")
        panel.listen("other")
        XCTAssertTrue(main.recordings[0].cancelled)
        panel.bridge.covered()
        XCTAssertTrue(panel.recordings[0].cancelled)
        XCTAssertNil(ownership.current)
    }

    func testSourceFocusTracksOnlyCurrentStandaloneRequest() {
        let (_, main, _) = sides()
        func focus(_ id: String, _ focused: Bool) {
            main.send(["op": "sourceFocus", "id": id, "focused": focused])
        }
        main.listen("draft", extra: ["continuous": true, "background": true])
        focus("draft", false)
        focus("other", true)
        main.bridge.returnToSource?()
        XCTAssertEqual(main.events.last, ["id": "draft", "type": "showSource"])
        focus("draft", true)
        XCTAssertNil(main.bridge.returnToSource)
        XCTAssertFalse(main.recordings[0].cancelled)
        focus("draft", false)
        main.bridge.reset()
        XCTAssertNil(main.bridge.returnToSource)
        main.send(["op": "speak", "id": "read", "language": "auto", "text": "Hello", "background": true])
        focus("draft", false)
        XCTAssertNil(main.bridge.returnToSource)
        focus("read", false)
        XCTAssertNotNil(main.bridge.returnToSource)
        main.playback.event?(.end)
        XCTAssertNil(main.bridge.returnToSource)
    }

    func testLegacyDictationStillStopsWhenHidden() {
        let (_, main, _) = sides()
        main.listen("draft", extra: ["continuous": true])
        main.bridge.covered()
        XCTAssertTrue(main.recordings[0].cancelled)
    }

    func testCoveredReadingRequiresTheJustFinishedChunk() {
        let (_, main, _) = sides()
        let speech: [String: Any] = ["op": "speak", "id": "first", "language": "auto",
                                     "text": "First", "background": true]
        main.send(speech)
        main.bridge.covered()
        XCTAssertFalse(main.playback.stopped)
        var next = speech
        next["id"] = "next"
        next["previousId"] = "first"
        var rejected: [String: String]?
        main.bridge.handle(next, visible: false) { rejected = $0 }
        XCTAssertEqual(rejected, ["id": "next", "type": "stopped"])
        XCTAssertEqual(main.playback.started, 1)
        main.playback.event?(.end)
        main.bridge.covered()
        main.bridge.handle(speech, visible: false) { _ in }
        XCTAssertEqual(main.playback.started, 1)
        main.bridge.handle(next, visible: false) { _ in }
        XCTAssertEqual(main.playback.started, 2)
        main.bridge.handle(next, visible: false) { _ in }
        XCTAssertEqual(main.playback.started, 2)
        main.bridge.reset()
        XCTAssertTrue(main.playback.stopped)
    }

    func testPausedReadingCannotResumeWhileHiddenOrAfterHandoff() {
        let (ownership, main, panel) = sides()
        main.send(["op": "speak", "id": "r", "language": "auto", "text": "Hello"])
        main.send(["op": "pause", "id": "r"])
        let resume = ["op": "resume", "id": "r"]
        main.bridge.handle(resume, visible: false) { _ in }
        XCTAssertEqual(main.playback.pauses, [true])
        XCTAssertTrue(ownership.current === main.bridge)
        panel.listen("p1")
        main.send(resume)
        XCTAssertTrue(main.playback.stopped)
        XCTAssertEqual(main.playback.pauses, [true])
        XCTAssertTrue(ownership.current === panel.bridge)
    }

    func testAClickedListenTakesTheVoiceAndTellsTheOtherPageOnce() {
        let (ownership, main, panel) = sides()
        main.listen("m1")
        XCTAssertTrue(ownership.current === main.bridge)
        panel.listen("p1")
        XCTAssertTrue(main.recordings[0].cancelled)
        XCTAssertEqual(main.events.filter { $0["type"] == "error" },
                       [["id": "m1", "type": "error", "text": VoiceBridge.movedText]])
        XCTAssertTrue(ownership.current === panel.bridge)
        XCTAssertFalse(panel.recordings[0].cancelled)
    }

    func testAnUnclickedListenTakesNothing() {
        let (ownership, main, panel) = sides()
        main.listen("m1")
        panel.send(["op": "listen", "id": "p1", "language": "auto"])
        XCTAssertTrue(panel.recordings.isEmpty)
        XCTAssertEqual(panel.events.last?["reason"], "activation")
        XCTAssertFalse(main.recordings[0].cancelled)
        XCTAssertTrue(ownership.current === main.bridge)
    }

    func testWidgetAuthorizesOneCurrentListenAndResetRevokesIt() {
        let (_, main, _) = sides()
        func listen(_ id: String) { main.send(["op": "listen", "id": id, "language": "auto"]) }
        main.bridge.activateQuickAction(.voice) { false }
        listen("stale")
        XCTAssertTrue(main.recordings.isEmpty)
        main.bridge.activateQuickAction(.voice) { true }
        main.bridge.reset()
        listen("afterReset")
        XCTAssertTrue(main.recordings.isEmpty)
        main.bridge.activateQuickAction(.chat) { true }
        listen("chat")
        main.bridge.activateQuickAction(.dictate) { true }
        listen("wrongMode")
        XCTAssertTrue(main.recordings.isEmpty)
        main.bridge.activateQuickAction(.dictate) { true }
        main.send(["op": "listen", "id": "draft", "language": "auto", "continuous": true])
        XCTAssertEqual(main.recordings.count, 1)
        main.bridge.reset()
        main.bridge.activateQuickAction(.voice) { true }
        listen("widget")
        XCTAssertEqual(main.recordings.count, 2)
        main.send(["op": "cancel", "id": "widget"])
        listen("replay")
        XCTAssertEqual(main.recordings.count, 2)
        XCTAssertEqual(main.events.last?["reason"], "activation")
    }

    func testDelayedWidgetCaptureRechecksAuthorizationAfterPermission() throws {
        let (_, main, _) = sides()
        var current = true
        main.bridge.activateQuickAction(.voice) { current }
        main.send(["op": "listen", "id": "waiting", "language": "auto"])
        let mayStart = try XCTUnwrap(main.recordings.first?.mayStart)
        XCTAssertTrue(mayStart())
        current = false
        XCTAssertFalse(mayStart(), "Leaving the foreground while TCC or the analyzer is preparing revokes the start")
    }

    func testManualWordsAllowOneMoreManualRecordingInThatConversation() {
        let (_, main, panel) = sides()
        func listen(_ id: String, _ extra: [String: Any] = ["manual": true]) {
            main.send(["op": "listen", "id": id, "language": "auto"].merging(extra) { _, new in new })
        }
        func say(_ id: String, _ text: String) {
            main.callbacks.last?(.recording)
            main.send(["op": "finish", "id": id])
            main.callbacks.last?(.final(text))
        }
        main.bridge.activate()
        listen("first")
        say("first", "")
        listen("silent")
        XCTAssertEqual(main.recordings.count, 1, "Nothing was said")
        main.bridge.activate()
        listen("second")
        say("second", "hello")
        listen("dictation", ["continuous": true])
        XCTAssertEqual(main.recordings.count, 2, "It only allows a manual turn")
        main.bridge.activate()
        listen("third")
        say("third", "hello")
        listen("again")
        XCTAssertEqual(main.recordings.count, 4)
        say("again", "")
        listen("spent")
        XCTAssertEqual(main.recordings.count, 4, "One answer allows one recording")
        main.bridge.activate()
        listen("fourth")
        say("fourth", "more")
        // Another view that records keeps its microphone.
        panel.listen("p1")
        listen("steal")
        XCTAssertEqual(main.recordings.count, 5)
        XCTAssertFalse(panel.recordings[0].cancelled)
        panel.send(["op": "end"])
        main.bridge.activate()
        listen("fifth")
        say("fifth", "bye")
        main.send(["op": "conversation", "active": false])
        listen("after")
        XCTAssertEqual(main.recordings.count, 6)
    }

    func testManualKeyOnlyAuthorizesOneManualFollowUpInAnOpenConversation() {
        let (_, main, _) = sides()
        func listen(_ id: String) {
            main.send(["op": "listen", "id": id, "language": "auto", "manual": true])
        }
        main.bridge.activateManualKey()
        listen("outside")
        XCTAssertTrue(main.recordings.isEmpty)
        main.bridge.activateQuickAction(.voice) { true }
        listen("widget")
        main.callbacks.first?(.recording)
        main.send(["op": "finish", "id": "widget"])
        main.callbacks.first?(.final(""))
        listen("automatic")
        XCTAssertEqual(main.recordings.count, 1)
        main.bridge.activateManualKey()
        main.send(["op": "listen", "id": "draft", "language": "auto", "continuous": true])
        XCTAssertEqual(main.recordings.count, 1)
        main.bridge.activateManualKey()
        listen("second")
        listen("replay")
        XCTAssertEqual(main.recordings.count, 2)
        main.send(["op": "conversation", "active": false])
        main.bridge.activateManualKey()
        listen("after")
        XCTAssertEqual(main.recordings.count, 2)
    }

    func testOnlyConversationFinalAllowsFollowUp() throws {
        for dictating in [true, false] {
            let (ownership, main, _) = sides()
            main.bridge.activateQuickAction(dictating ? .dictate : .voice) { true }
            main.send(["op": "listen", "id": "first", "language": "auto", "continuous": dictating])
            if dictating { main.callbacks.first?(.recording) }
            // An unadmitted listen must not change how the first capture ends.
            main.send(["op": "listen", "id": "spoof", "language": "auto", "continuous": !dictating])
            main.send(["op": "finish", "id": "first"])
            try XCTUnwrap(main.callbacks.first)(.final("book a table"))
            XCTAssertEqual(main.events.last?["type"], "final")
            XCTAssertEqual(ownership.current === main.bridge, !dictating)
            main.send(["op": "listen", "id": "next", "language": "auto"])
            XCTAssertEqual(main.recordings.count, dictating ? 1 : 2)
            if dictating { XCTAssertEqual(main.events.last?["reason"], "activation") }
        }
    }

    func testAMalformedClickedListenDoesNotStopTheOtherView() {
        let (ownership, main, panel) = sides()
        main.listen("m1")
        panel.bridge.activate()
        panel.send(["op": "listen", "id": "p1", "language": "not a language"])
        panel.listen("p2", extra: ["bogus": 1])
        XCTAssertTrue(panel.recordings.isEmpty)
        XCTAssertFalse(main.recordings[0].cancelled)
        XCTAssertTrue(main.events.filter { $0["type"] == "error" }.isEmpty)
        XCTAssertTrue(ownership.current === main.bridge)
    }

    /// Review #4083 R1: a voice-mode reply arriving in the main window while
    /// the panel dictates must not play into the panel's microphone.
    func testAnUnactivatedReplyIsRefusedWhileAnotherViewDictates() {
        let (ownership, main, panel) = sides()
        panel.listen("p1")
        main.speak("m1")
        XCTAssertEqual(main.playback.started, 0)
        XCTAssertEqual(main.events.last, ["id": "m1", "type": "error", "reason": "busy", "text": NativeVoice.busyText])
        XCTAssertFalse(panel.recordings[0].cancelled)
        XCTAssertTrue(ownership.current === panel.bridge)
    }

    func testReadAloudPlaysWhenTheVoiceIsFreeAndReleasesItWhenDone() throws {
        let (ownership, main, panel) = sides()
        main.speak("m1")
        XCTAssertEqual(main.playback.started, 1)
        XCTAssertTrue(ownership.current === main.bridge)
        try XCTUnwrap(main.playback.event)(.end)
        XCTAssertEqual(main.events.last?["type"], "end")
        XCTAssertNil(ownership.current, "A finished read-aloud frees the voice")
        panel.speak("p1")
        XCTAssertEqual(panel.playback.started, 1)
        XCTAssertTrue(ownership.current === panel.bridge)
    }

    func testAClickedListenStopsAnotherViewsReadAloud() {
        let (ownership, main, panel) = sides()
        main.speak("m1")
        panel.listen("p1")
        XCTAssertTrue(main.playback.stopped)
        XCTAssertEqual(main.events.last, ["id": "m1", "type": "error", "text": VoiceBridge.movedText])
        XCTAssertTrue(ownership.current === panel.bridge)
    }

    /// The review's scenario end to end: a voice-mode turn ends in the main
    /// window, the panel dictates, and the main window's reply then arrives.
    func testAReplyAfterThePanelTookTheVoiceIsRefused() throws {
        let (ownership, main, panel) = sides()
        main.listen("m1")
        main.send(["op": "finish", "id": "m1"])
        try XCTUnwrap(main.callbacks.first)(.final("book a table"))
        XCTAssertEqual(main.events.last?["type"], "final")
        XCTAssertTrue(ownership.current === main.bridge, "A view keeps the voice while its follow-up is due")

        panel.listen("p1")
        XCTAssertTrue(ownership.current === panel.bridge)
        main.speak("m2")
        XCTAssertEqual(main.playback.started, 0)
        XCTAssertEqual(main.events.last?["reason"], "busy")
        XCTAssertFalse(panel.recordings[0].cancelled)
    }

    func testAnActivatedReplyInTheOwningViewPlaysAndKeepsTheVoice() throws {
        let (ownership, main, _) = sides()
        main.listen("m1")
        main.send(["op": "finish", "id": "m1"])
        try XCTUnwrap(main.callbacks.first)(.final("book a table"))
        main.speak("m2")
        XCTAssertEqual(main.playback.started, 1)
        try XCTUnwrap(main.playback.event)(.end)
        XCTAssertTrue(ownership.current === main.bridge, "The reply's follow-up listen is still due")
        main.send(["op": "end"])
        XCTAssertNil(ownership.current)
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
