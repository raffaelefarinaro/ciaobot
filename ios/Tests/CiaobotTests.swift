import Combine
import UserNotifications
import XCTest
@testable import Ciaobot

final class ServerOriginTests: XCTestCase {
    func testCanonicalisesAndDropsDefaultPort() {
        XCTAssertEqual(ServerOrigin("HTTPS://Mac.Tail1.ts.net:443/chat/x?q=1")?.description, "https://mac.tail1.ts.net")
        XCTAssertEqual(ServerOrigin("http://192.168.1.20:8443")?.description, "http://192.168.1.20:8443")
        XCTAssertEqual(ServerOrigin("mac.tail1.ts.net")?.description, "https://mac.tail1.ts.net")
    }

    func testRefusesCredentialsAndOtherSchemes() {
        XCTAssertNil(ServerOrigin("https://user:pw@mac.local"))
        XCTAssertNil(ServerOrigin("ftp://mac.local"))
        XCTAssertNil(ServerOrigin("javascript:alert(1)"))
        XCTAssertNil(ServerOrigin(""))
    }

    func testPairingNeedsAnExplicitScheme() {
        XCTAssertNotNil(PairingCode.origin(from: "https://mac.tail1.ts.net"))
        XCTAssertNil(PairingCode.origin(from: "4006381333931"))
        XCTAssertNil(PairingCode.origin(from: "WIFI:S:home;T:WPA;P:secret;;"))
    }

    func testDefaultLabelShortensTailscaleNames() {
        XCTAssertEqual(ServerOrigin("https://studio.tail1.ts.net")?.defaultLabel, "studio")
        XCTAssertEqual(ServerOrigin("http://10.0.0.2:8443")?.defaultLabel, "10.0.0.2:8443")
    }

    func testMatchesOnlyTheSameOrigin() {
        let origin = ServerOrigin("https://mac.ts.net")!
        XCTAssertTrue(origin.matches(URL(string: "https://mac.ts.net/chat/abc")!))
        XCTAssertFalse(origin.matches(URL(string: "https://mac.ts.net:8443/")!))
        XCTAssertFalse(origin.matches(URL(string: "http://mac.ts.net/")!))
        XCTAssertFalse(origin.matches(URL(string: "https://evil.example/")!))
    }
}

final class DeepLinkTests: XCTestCase {
    func testWidgetTaskAndComposeKeepTheirServerAndWorkspace() throws {
        let server = UUID()
        for target in [String(repeating: "a", count: 32), TaskGlance.compose] {
            let link = DeepLink.task(server: server, workspace: "Work & notes", id: target)
            XCTAssertEqual(DeepLink(url: link.url), link)
            let path = try XCTUnwrap(TaskGlance.path(workspace: "Work & notes", task: target))
            let parts = try XCTUnwrap(URLComponents(string: path))
            XCTAssertEqual(parts.path, "/widget/tasks/" + target)
            XCTAssertEqual(parts.queryItems?.first?.value, "Work & notes")
        }
    }

    func testForgottenWidgetTargetDoesNotUseAnotherSavedServer() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = ServerStore(defaults: defaults)
        let first = store.add(try XCTUnwrap(ServerOrigin("https://first.test")))
        let second = store.add(try XCTUnwrap(ServerOrigin("https://second.test")))
        store.selectedID = second.id
        XCTAssertEqual(store.linkTarget(first.id)?.id, first.id)
        store.remove(first.id)
        XCTAssertNil(store.linkTarget(first.id))
        XCTAssertEqual(store.linkTarget(nil)?.id, second.id)
    }

    func testExplicitMalformedNewChatTargetDoesNotFollowCurrent() {
        XCTAssertNil(DeepLink(url: URL(string: "ciaobot://new/not-a-server")!))
        XCTAssertNil(DeepLink(url: URL(string: "ciaobot://new/\(UUID())/extra")!))
    }

    func testRoundTrips() {
        let id = UUID()
        for link in [DeepLink.open, .addServer, .newChat(server: nil), .newChat(server: id), .chat(server: id, chatID: "abc_123")] {
            XCTAssertEqual(DeepLink(url: link.url), link)
        }
    }

    func testRefusesInvalidChatIDs() {
        XCTAssertNil(DeepLink(url: URL(string: "ciaobot://chat/\(UUID().uuidString)/..%2Fetc")!))
        XCTAssertNil(DeepLink(url: URL(string: "https://chat/x")!))
    }
}

final class ChatTierTests: XCTestCase {
    private func chat(_ id: String, needs: Bool = false, unread: Bool = false) -> ChatSummary {
        ChatSummary(chatID: id, title: id, workspace: "w", lastActivityAt: "", unread: unread, needsInput: needs)
    }

    func testOrdersNeedsYouThenUnreadThenWorking() {
        let rows = ChatTiers.tiered([chat("r"), chat("u", unread: true), chat("w"), chat("n", needs: true)], working: ["w"])
        XCTAssertEqual(rows.map(\.chat.chatID), ["n", "u", "w", "r"])
        XCTAssertEqual(rows.map(\.tier), [.needsYou, .unread, .working, .earlier])
    }

    func testDecodesEvents() {
        XCTAssertEqual(ChatEvent.decode(Data(#"{"type":"chat_streaming_started","chat_id":"abc"}"#.utf8)), .streamingStarted("abc"))
        XCTAssertEqual(ChatEvent.decode(Data(#"{"type":"snapshot","active_streams":[{"chat_id":"a"},{"chat_id":"b"}]}"#.utf8)), .snapshot(["a", "b"]))
        XCTAssertEqual(ChatEvent.decode(Data(#"{"type":"chat_result_ready","chat_id":"a","title":"T","snippet":"S","event_id":"id-1","memory_pass":1}"#.utf8)),
                       .resultReady(chatID: "a", title: "T", snippet: "S", workspace: "", memoryPass: false, quietLoopRun: false, eventID: "id-1"))
        XCTAssertEqual(ChatEvent.decode(Data(#"{"type":"other"}"#.utf8)), .ignored)
        XCTAssertNil(ChatEvent.decode(Data(#"{"type":"chat_read","chat_id":"../x"}"#.utf8)))
        XCTAssertEqual(ChatEvent.decode(Data(#"{"type":"tasks_changed","workspace":"Work"}"#.utf8)), .tasksChanged(workspace: "Work"))
        XCTAssertEqual(ChatEvent.decode(Data(#"{"type":"tasks_changed"}"#.utf8)), .ignored)
    }

    func testShareTitle() {
        XCTAssertEqual(ShareTitle.make(from: "  \n"), "From iPhone")
        XCTAssertEqual(ShareTitle.make(from: "Summarise this\nmore"), "Summarise this")
        XCTAssertEqual(ShareTitle.make(from: String(repeating: "a", count: 80)).count, 60)
    }

    func testFeedFoldsWidgetProjectsAndColors() throws {
        let json = """
        {"chats":[{"chat_id":"a1","title":"T","workspace":"Personal","last_activity_at":"2026-12-04T10:00:00.123456+00:00","unread":false,"needs_input":false},
                  {"chat_id":"b2","title":"U","workspace":"Gone","last_activity_at":"","unread":true,"needs_input":false}],
         "attention_count":1,
         "widget_workspaces":[{"name":"Personal","color":"cyan","chats":[{"chat_id":"a1","project_name":"Turkish"}]}]}
        """
        let feed = try JSONDecoder().decode(ChatFeed.self, from: Data(json.utf8))
        XCTAssertEqual(feed.chats[0].project, "Turkish")
        XCTAssertEqual(feed.chats[0].workspaceColor, "cyan")
        XCTAssertNil(feed.chats[1].project)
        XCTAssertNil(feed.chats[1].workspaceColor)
        let expected = ISO8601DateFormatter().date(from: "2026-12-04T10:00:00Z")!.timeIntervalSince1970 + 0.123
        XCTAssertEqual(try XCTUnwrap(feed.chats[0].lastActivity).timeIntervalSince1970, expected, accuracy: 0.001)
        XCTAssertNil(feed.chats[1].lastActivity)
        // The snapshot round trip keeps the folded fields.
        let again = try JSONDecoder().decode(ChatFeed.self, from: JSONEncoder().encode(feed))
        XCTAssertEqual(again, feed)
        // Older engines: no widget page, no projects, still decodes.
        let old = try JSONDecoder().decode(ChatFeed.self, from: Data(#"{"chats":[],"attention_count":0}"#.utf8))
        XCTAssertEqual(old.chats, [])
    }

    func testTimestampsWithoutOffsetOrTime() {
        XCTAssertEqual(ChatSummary.parseTimestamp("2026-12-04T10:00:00"), ISO8601DateFormatter().date(from: "2026-12-04T10:00:00Z"))
        XCTAssertEqual(ChatSummary.parseTimestamp("2026-12-04"), ISO8601DateFormatter().date(from: "2026-12-04T00:00:00Z"))
        XCTAssertNil(ChatSummary.parseTimestamp("soon"))
    }
}

@MainActor
final class NativeTextTests: XCTestCase {
    override func tearDown() async throws { AppModel.shared.languageReported("auto") }

    func testAReportedLanguageRedrawsNativeText() async {
        let model = AppModel.shared
        model.languageReported("en")
        let failure = PageFailure.offline
        XCTAssertEqual(failure.message, "This phone is offline.")
        var redraws = 0
        let observer = model.objectWillChange.sink { redraws += 1 }
        defer { observer.cancel() }
        model.languageReported("de")
        XCTAssertEqual(model.language, "de")
        XCTAssertEqual(redraws, 1)
        XCTAssertEqual(failure.message, "Dieses iPhone ist offline.")
        XCTAssertEqual(CiaoClientError.server(503, "").errorDescription, "Der Server hat mit 503 geantwortet.")
        let categories = await UNUserNotificationCenter.current().notificationCategories()
        XCTAssertEqual(Set(categories.flatMap(\.actions).map(\.title)), ["Antworten", "Beantworten"])
    }

    func testSiriTextIsInTheAppBundle() throws {
        for language in NativeLanguage.supported where language != "en" {
            let path = try XCTUnwrap(Bundle.main.path(forResource: language, ofType: "lproj"))
            let bundle = try XCTUnwrap(Bundle(path: path))
            let phrase = bundle.localizedString(forKey: "Ask ${applicationName}", value: nil, table: "AppShortcuts")
            XCTAssertNotEqual(phrase, "Ask ${applicationName}", language)
            let summary = bundle.localizedString(forKey: "Ask Ciaobot ${message}", value: nil, table: nil)
            XCTAssertNotEqual(summary, "Ask Ciaobot ${message}", language)
        }
    }
}

final class ForegroundPresentationPolicyTests: XCTestCase {
    private let server = UUID()

    private func snapshot(active: Bool = true, selected: UUID? = nil, ready: Bool = true, covered: Bool = false) -> ForegroundSnapshot {
        ForegroundSnapshot(sceneIsActive: active, selectedServer: selected ?? server, pageIsReady: ready, pageIsCovered: covered)
    }

    func testActiveSceneWithMatchingPageReceiptPresentsNothing() {
        XCTAssertEqual(ForegroundPresentationPolicy.options(notificationServer: server, snapshot(), acknowledged: true), [])
        XCTAssertEqual(ForegroundPresentationPolicy.options(notificationServer: server, snapshot(), acknowledged: false), ForegroundPresentationPolicy.shown)
    }

    func testInactiveOrBackgroundScenePresents() {
        XCTAssertEqual(ForegroundPresentationPolicy.options(notificationServer: server, snapshot(active: false), acknowledged: true),
                       ForegroundPresentationPolicy.shown)
    }

    func testAnotherServersResultPresents() {
        XCTAssertEqual(ForegroundPresentationPolicy.options(notificationServer: server, snapshot(selected: UUID()), acknowledged: true),
                       ForegroundPresentationPolicy.shown)
    }

    func testPageStillLoadingOrFailedPresents() {
        XCTAssertEqual(ForegroundPresentationPolicy.options(notificationServer: server, snapshot(ready: false), acknowledged: true),
                       ForegroundPresentationPolicy.shown)
    }

    func testPageCoveredByANativeScreenPresents() {
        XCTAssertEqual(ForegroundPresentationPolicy.options(notificationServer: server, snapshot(covered: true), acknowledged: true),
                       ForegroundPresentationPolicy.shown)
    }

    func testNotificationWithoutAServerPresents() {
        XCTAssertEqual(ForegroundPresentationPolicy.options(notificationServer: nil, snapshot(), acknowledged: true),
                       ForegroundPresentationPolicy.shown)
        XCTAssertNil(ForegroundPresentationPolicy.server(in: ["server": "not-a-uuid"]))
        XCTAssertEqual(ForegroundPresentationPolicy.server(in: ["server": server.uuidString, "chat": "c1"]), server)
    }
}
