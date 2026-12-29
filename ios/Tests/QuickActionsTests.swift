import XCTest
import WebKit
@testable import Ciaobot

final class QuickActionsTests: XCTestCase {
    func testDictationTranscriptCannotAuthorizeAnotherListenEvenIfConversationFlagChanges() {
        let chat = URL(string: "https://studio.local/chat/abc")!
        var gate = VoiceActivation()
        gate.record(.dictate, at: chat)
        XCTAssertTrue(gate.consume(at: chat, continuous: true))
        gate.completed("final", text: "draft")
        XCTAssertFalse(gate.canListenAgain())
        XCTAssertFalse(gate.consume(at: chat, manual: true))
    }

    func testVoiceQuickActionStartsManualConversationAndFollowUp() {
        let chat = URL(string: "https://studio.local/chat/abc")!
        var gate = VoiceActivation()
        gate.record(.voice, at: chat)
        XCTAssertTrue(gate.consume(at: chat, manual: true))
        gate.completed("final", text: "hello")
        XCTAssertTrue(gate.canListenAgain())
        XCTAssertTrue(gate.consume(at: chat, manual: true))
        gate.completed("final", text: "again")
        gate.endConversation()
        gate.completed("end")
        XCTAssertFalse(gate.consume(at: chat, manual: true))
    }

    @MainActor
    func testColdIntentDeliveryIsOnceAndRetainsOriginalDeadline() {
        let dispatcher = QuickActionDispatcher()
        let server = UUID()
        let deadline = ContinuousClock.now + .seconds(2)
        dispatcher.submit(.voice, server: server, deadline: deadline)
        var actions: [QuickAction] = []
        dispatcher.install { action, id, expires in
            XCTAssertEqual(id, server)
            XCTAssertEqual(expires, deadline)
            actions.append(action)
        }
        dispatcher.install { action, _, _ in actions.append(action) }
        dispatcher.submit(.chat, server: nil)
        XCTAssertEqual(actions, [.voice, .chat])
    }

    func testInterruptedWidgetPreparationCannotResumeAcrossForegroundTransition() {
        var gate = VoiceActivation()
        let chat = URL(string: "https://studio.local/chat/abc")!
        gate.record(.voice, at: chat)
        XCTAssertTrue(gate.consume(at: chat, manual: true))
        XCTAssertTrue(gate.canStartCapture(foreground: true))
        XCTAssertFalse(gate.canStartCapture(foreground: false))
        gate.interruptPreparation()
        XCTAssertFalse(gate.canStartCapture(foreground: true))
        gate.record()
        XCTAssertTrue(gate.consume(manual: true))
        gate.interruptPreparation()
        XCTAssertTrue(gate.canStartCapture(foreground: true))
    }

    func testInterruptionDuringPreparationDoesNotApplyToEstablishedConversation() {
        var gate = VoiceActivation()
        let chat = URL(string: "https://studio.local/chat/abc")!
        gate.record(.voice, at: chat)
        XCTAssertTrue(gate.consume(at: chat, manual: true))
        gate.captureStarted()
        XCTAssertFalse(gate.interruptPreparation())
        gate.completed("final", text: "hello")
        XCTAssertTrue(gate.consume(at: chat, manual: true))
    }

    @MainActor
    private func homePage(_ existing: WKWebView? = nil) async throws -> WKWebView {
        let window = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first)
        let page = existing ?? WKWebView()
        page.frame = window.bounds
        window.addSubview(page)
        page.loadSimulatedRequest(URLRequest(url: URL(string: "https://studio.local/")!), responseHTML: """
            <script>
              const drafts = new WeakMap([[document, {text: 'unsent', file: new File(['abc'], 'memo.txt')}]]);
              window.__ciaobotOpenQuickChat = async id => {
                history.pushState({}, '', '/chat/' + id);
                await Promise.resolve();
                return true;
              };
            </script>
            """)
        let deadline = ContinuousClock.now + .seconds(5)
        while page.isLoading && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
        return page
    }

    @MainActor
    func testCommittedOriginWaitsForLoadAndDelayedRouterRegistration() async throws {
        final class Page: WKWebView {
            var finishingLoad = false
            override var isLoading: Bool { finishingLoad || super.isLoading }
        }
        let page = Page()
        _ = try await homePage(page)
        defer { page.removeFromSuperview() }
        _ = try XCTUnwrap(page.backForwardList.currentItem)
        page.finishingLoad = true
        _ = try await page.evaluateJavaScript("""
            const install = window.__ciaobotOpenQuickChat;
            delete window.__ciaobotOpenQuickChat;
            """)
        let target = URL(string: "https://studio.local/chat/fresh")!
        let launch = QuickActionLaunch()
        let opening = Task { await launch.openCreatedChat(target, in: page, deadline: .now + .seconds(3)) }
        try await Task.sleep(for: .milliseconds(120))
        page.finishingLoad = false
        try await Task.sleep(for: .milliseconds(150))
        _ = try await page.evaluateJavaScript("window.__ciaobotOpenQuickChat = install; true")
        let delivered = await opening.value
        XCTAssertTrue(delivered)
        XCTAssertEqual(page.url, target)
    }

    @MainActor
    func testLeavingOriginBeforeRouterRegistrationCancelsOpening() async throws {
        let page = try await homePage()
        defer { page.removeFromSuperview() }
        _ = try await page.evaluateJavaScript("const install = window.__ciaobotOpenQuickChat; delete window.__ciaobotOpenQuickChat")
        let launch = QuickActionLaunch()
        let target = URL(string: "https://studio.local/chat/fresh")!
        let opening = Task { await launch.openCreatedChat(target, in: page, deadline: .now + .seconds(3)) }
        try await Task.sleep(for: .milliseconds(120))
        _ = try await page.evaluateJavaScript("""
            history.pushState({}, '', '/other');
            history.pushState({}, '', '/');
            window.__ciaobotOpenQuickChat = install; true
            """)
        let delivered = await opening.value
        XCTAssertFalse(delivered)
        XCTAssertEqual(page.url, URL(string: "https://studio.local/"))
    }

    @MainActor
    func testColdPageLoadsFreshChatButNeverReplacesAnotherOrigin() async throws {
        final class Page: WKWebView {
            var requested: URL?
            override func load(_ request: URLRequest) -> WKNavigation? {
                requested = request.url
                return nil
            }
        }
        let target = URL(string: "https://studio.local/chat/fresh")!
        let cold = Page()
        _ = await QuickActionLaunch().openCreatedChat(target, in: cold, deadline: .now + .seconds(5))
        XCTAssertEqual(cold.requested, target)

        let warm = try await homePage()
        defer { warm.removeFromSuperview() }
        let other = URL(string: "https://studio.local:9000/chat/fresh")!
        let delivered = await QuickActionLaunch().openCreatedChat(other, in: warm, deadline: .now + .seconds(5))
        XCTAssertFalse(delivered)
        XCTAssertEqual(warm.url, URL(string: "https://studio.local/"))
    }

    @MainActor
    func testWarmChatPreservesInMemoryDraftAndFileEvenForLateCreation() async throws {
        let page = try await homePage()
        defer { page.removeFromSuperview() }
        for late in [false, true] {
            let target = URL(string: "https://studio.local/chat/\(late ? "late" : "fresh")")!
            let request = QuickActionLaunch()
            let deliver = await request.openCreatedChat(target, in: page, deadline: .now + .seconds(late ? -1 : 5))
            XCTAssertEqual(deliver, !late)
            XCTAssertEqual(page.url, target)
            let draft = try await page.evaluateJavaScript("drafts.get(document).text + ':' + drafts.get(document).file.name")
            XCTAssertEqual(draft as? String, "unsent:memo.txt")
        }
    }

    @MainActor
    func testFailedOrStaleSPARoutingNeverReloadsOrAuthorizes() async throws {
        let page = try await homePage()
        defer { page.removeFromSuperview() }
        let target = URL(string: "https://studio.local/chat/abc")!
        for hook in ["undefined", "async () => false", "async () => { throw Error() }", "async () => true",
                     "async () => { history.pushState({}, '', '/other'); history.pushState({}, '', '/chat/abc'); return true }"] {
            _ = try await page.evaluateJavaScript("window.__ciaobotOpenQuickChat = \(hook); true")
            let request = QuickActionLaunch()
            let deliver = await request.openCreatedChat(target, in: page, deadline: .now + .milliseconds(500))
            XCTAssertFalse(deliver, hook)
            XCTAssertFalse(page.isLoading)
            let draft = try await page.evaluateJavaScript("drafts.get(document).file.name")
            XCTAssertEqual(draft as? String, "memo.txt")
        }
        let cancelled = QuickActionLaunch()
        cancelled.cancel()
        _ = try await page.evaluateJavaScript("window.__ciaobotOpenQuickChat = async () => { window.called = true; return true }; true")
        let delivered = await cancelled.openCreatedChat(target, in: page, deadline: .now + .seconds(5))
        XCTAssertFalse(delivered)
        let called = try await page.evaluateJavaScript("!!window.called")
        XCTAssertEqual(called as? Bool, false)
    }

    @MainActor
    func testStalledRouterTimesOutWithoutReloading() async throws {
        let page = try await homePage()
        defer { page.removeFromSuperview() }
        _ = try await page.evaluateJavaScript("""
            window.__ciaobotOpenQuickChat = () => new Promise(resolve => setTimeout(() => resolve(false), 3000)); true
            """)
        let start = ContinuousClock.now
        let target = URL(string: "https://studio.local/chat/abc")!
        let deliver = await QuickActionLaunch().openCreatedChat(target, in: page, deadline: start + .milliseconds(100))
        XCTAssertFalse(deliver)
        XCTAssertLessThan(ContinuousClock.now - start, .seconds(2))
        let draft = try await page.evaluateJavaScript("drafts.get(document).text")
        XCTAssertEqual(draft as? String, "unsent")
    }

    @MainActor
    func testCreationFailureLeavesWarmPageIntact() async throws {
        let page = try await homePage()
        defer { page.removeFromSuperview() }
        let server = Server(origin: ServerOrigin("https://studio.local")!)
        let launch = QuickActionLaunch()
        await withCheckedContinuation { done in
            launch.start(.voice, server: server, page: page, voice: VoiceBridge(server: server),
                         deadline: .now + .seconds(5)) { done.resume() }
        }
        XCTAssertFalse(page.isLoading)
        let draft = try await page.evaluateJavaScript("drafts.get(document).text")
        XCTAssertEqual(draft as? String, "unsent")
    }

    func testIntentOnlyAuthorizesOneMatchingListenOnExactChat() {
        let chat = URL(string: "https://studio.local/chat/abc")!
        let now = Date()
        for action in [QuickAction.voice, .dictate, .chat] {
            var activation = VoiceActivation()
            let continuous = action == .dictate
            let manual = action == .voice
            activation.record(action, at: chat, now: now)
            XCTAssertFalse(activation.canListenAgain(now: now))
            XCTAssertEqual(activation.consume(at: chat, continuous: continuous, manual: manual, now: now), action != .chat)
            XCTAssertFalse(activation.consume(at: chat, continuous: continuous, manual: manual, now: now))
            activation.record(action, at: chat, now: now)
            XCTAssertFalse(activation.consume(at: chat, continuous: !continuous, manual: !manual, now: now))
            activation.record(action, at: chat, now: now)
            XCTAssertFalse(activation.consume(at: chat.appending(path: "other"), continuous: continuous, manual: manual, now: now))
            activation.record(action, at: chat, now: now)
            XCTAssertFalse(activation.consume(at: chat, continuous: continuous, manual: manual,
                                             now: now.addingTimeInterval(2)))
        }
    }

    func testLinksCannotRequestMicrophone() {
        XCTAssertNil(DeepLink(url: URL(string: "ciaobot://voice")!))
        XCTAssertNil(DeepLink(url: URL(string: "ciaobot://dictate")!))
        XCTAssertEqual(DeepLink(url: URL(string: "ciaobot://new?action=voice")!), .newChat(server: nil))
    }

    @MainActor
    func testDispatchRequiresReadyComposerAndCurrentRoute() async throws {
        let window = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first)
        let page = WKWebView(frame: window.bounds)
        window.addSubview(page)
        defer { page.removeFromSuperview() }
        _ = try await page.evaluateJavaScript("""
            window.log = [];
            window.addEventListener('ciaobot-quick-action', e => log.push(e.detail.action));
            """)
        let target = URL(string: "about:blank")!
        func dispatch(_ url: URL) async throws -> Bool {
            try await QuickAction.voice.dispatch(to: page, target: url)
        }
        let early = try await dispatch(target)
        XCTAssertFalse(early)
        _ = try await page.evaluateJavaScript("window.__ciaobotQuickActionsReady = true")
        let stale = try await dispatch(URL(string: "https://other.local/chat/a")!)
        XCTAssertFalse(stale)
        let sent = try await dispatch(target)
        XCTAssertTrue(sent)
        let events = try await page.evaluateJavaScript("log")
        XCTAssertEqual(events as? [String], ["voice"])
    }
}
