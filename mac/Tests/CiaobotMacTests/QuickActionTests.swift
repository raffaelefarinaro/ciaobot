import AppIntents
import CiaobotWidgetData
import XCTest
@testable import CiaobotMac

final class QuickActionTests: XCTestCase {
    func testCreatesOnlyAnEmptyChatInThisWorkspacesAutoGeneral() async throws {
        let delivery = ShareDelivery { request in
            if request.path == "/api/projects" {
                let projects = """
                [{"name":"General","workspace":"Other","is_auto":true,"project_id":"other"},
                 {"name":"General","workspace":"Work","is_auto":false,"project_id":"manual"},
                 {"name":"General","workspace":"Work","is_auto":true,"project_id":"work"}]
                """
                return ShareHTTPResponse(status: 200, body: Data(projects.utf8))
            }
            XCTAssertEqual(request.path, "/api/projects/work/chats")
            XCTAssertEqual(request.method, "POST")
            XCTAssertEqual(try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.body)), ["title": "New Chat"])
            return ShareHTTPResponse(status: 201, body: Data(#"{"chat_id":"new"}"#.utf8))
        }
        let chat = try await delivery.createGeneralChat(workspace: "Work")
        XCTAssertEqual(chat, "new")
        let missing = try await delivery.createGeneralChat(workspace: "Missing")
        XCTAssertNil(missing)
    }

    @MainActor
    func testOnlyTypedIntentWithServerReachesHost() async throws {
        let source = WidgetServerChoice.thisMac.id
        var received: [String] = []
        QuickActionIntent.open = nil
        _ = try await QuickActionIntent(.dictate, server: source).perform()
        _ = try await QuickActionIntent(.chat, server: source).perform()
        QuickActionIntent.open = { action, server, deadline in
            XCTAssertGreaterThan(deadline, ContinuousClock.now)
            XCTAssertEqual(server, source)
            received.append(action.rawValue)
        }
        defer { QuickActionIntent.open = nil }
        XCTAssertEqual(received, ["chat"], "Only the newest cold launch is delivered")
        for action in QuickAction.allCases.dropFirst() {
            _ = try await QuickActionIntent(action, server: source).perform()
        }
        XCTAssertEqual(received, ["chat", "voice", "dictate"])
        XCTAssertNil(WidgetLink(url: URL(string: "ciaobot-widget://voice")!))
    }

    func testOnlyTheExactCommittedNavigationCanRedeemOnce() throws {
        let navigation = NSObject()
        let origin = try XCTUnwrap(Origin("https://example.test:443"))
        let url = URL(string: "https://example.test/chat/created")!
        for action in QuickAction.allCases {
            var gate = QuickActionGate(action: action, navigation: navigation, origin: origin, url: url)
            XCTAssertNil(gate.take(url: url, foreground: true, ready: true))
            gate.commit(navigation)
            XCTAssertNil(gate.take(url: url, foreground: true, ready: false))
            XCTAssertEqual(gate.take(url: url, foreground: true, ready: true), action)
            XCTAssertNil(gate.take(url: url, foreground: true, ready: true))
        }
        var stale = QuickActionGate(action: .voice, navigation: navigation, origin: origin, url: url)
        stale.commit(NSObject())
        XCTAssertNil(stale.take(url: url, foreground: true, ready: true))
        for destination in [url, URL(string: "https://elsewhere.test/chat/created")!, url.appendingPathComponent("other")] {
            var gate = QuickActionGate(action: .dictate, navigation: navigation, origin: origin, url: url)
            gate.commit(navigation)
            XCTAssertNil(gate.take(url: destination, foreground: destination != url, ready: true))
            XCTAssertNil(gate.take(url: url, foreground: true, ready: true))
        }
    }
}
