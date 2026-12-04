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

    func testOrdersNeedsYouThenWorkingThenUnread() {
        let rows = ChatTiers.tiered([chat("r"), chat("u", unread: true), chat("w"), chat("n", needs: true)], working: ["w"])
        XCTAssertEqual(rows.map(\.chat.chatID), ["n", "w", "u", "r"])
        XCTAssertEqual(rows.map(\.tier), [.needsYou, .working, .unread, .recent])
    }

    func testDecodesEvents() {
        XCTAssertEqual(ChatEvent.decode(Data(#"{"type":"chat_streaming_started","chat_id":"abc"}"#.utf8)), .streamingStarted("abc"))
        XCTAssertEqual(ChatEvent.decode(Data(#"{"type":"snapshot","active_streams":[{"chat_id":"a"},{"chat_id":"b"}]}"#.utf8)), .snapshot(["a", "b"]))
        XCTAssertEqual(ChatEvent.decode(Data(#"{"type":"chat_result_ready","chat_id":"a","title":"T","snippet":"S","memory_pass":1}"#.utf8)),
                       .resultReady(chatID: "a", title: "T", snippet: "S", workspace: "", memoryPass: false, quietLoopRun: false))
        XCTAssertEqual(ChatEvent.decode(Data(#"{"type":"other"}"#.utf8)), .ignored)
        XCTAssertNil(ChatEvent.decode(Data(#"{"type":"chat_read","chat_id":"../x"}"#.utf8)))
    }

    func testShareTitle() {
        XCTAssertEqual(ShareTitle.make(from: "  \n"), "From iPhone")
        XCTAssertEqual(ShareTitle.make(from: "Summarise this\nmore"), "Summarise this")
        XCTAssertEqual(ShareTitle.make(from: String(repeating: "a", count: 80)).count, 60)
    }
}
