import Foundation
import XCTest
@testable import CiaobotMac
@testable import CiaobotWidgetData

final class UsageGlanceTests: XCTestCase {
    private let response = Data("""
        {"workspace":"Work","today":{"messages_sent":0,"chats_opened":2,"chats_archived":1,
         "projects_worked_on":3,"tasks_completed":4,"avg_messages_sent_30d":0.4},
         "projects":[{"name":"Private project"}]}
        """.utf8)

    func testOnlyTodayIsRetainedForTheRequestedWorkspace() throws {
        let usage = try XCTUnwrap(UsageGlance.decode(response, workspace: "Work"))
        XCTAssertEqual(usage.today.messages_sent, 0)
        XCTAssertEqual(usage.today.avg_messages_sent_30d, 0.4)
        XCTAssertNil(usage.today.avg_tasks_completed_30d)
        XCTAssertFalse(String(decoding: try JSONEncoder().encode(usage), as: UTF8.self).contains("Private project"))
        XCTAssertNil(UsageGlance.decode(response, workspace: "Other"))
        XCTAssertNil(UsageGlance.decode(Data(#"{"workspace":"Work","today":{}}"#.utf8), workspace: "Work"))
    }

    @MainActor
    func testDemandForUsageDoesNotReadTheWrongBoardOrBypassExpiry() async throws {
        let origin = try XCTUnwrap(Origin("https://second.test"))
        let feed = ChatListPayload(chats: [], attentionCount: 0, widgetWorkspaces: [
            .init(name: "Other", color: "amber", chats: []),
            .init(name: "Work", color: "blue", chats: [])
        ])
        let server = WidgetServerChoice(origin: origin.canonicalKey, label: "Second")
        let work = WidgetWorkspaceBoard(serverID: server.id, name: "Work", color: "blue")
        var reads = [String]()
        let content = try await PinnedWidgetReader.content(origin: origin, feed: feed, preference: nil,
            requested: { $0 == work.usageRequestID }, usage: { name in
                reads.append(name)
                return self.response
            }) { name in
                XCTAssertEqual(name, "Other")
                throw PinnedWidgetReader.Failure.unavailable
            }
        XCTAssertEqual(reads, ["Work"])
        XCTAssertNil(content.usageBoard(workspaceID: nil)?.usage)
        XCTAssertNil(content.usageBoard(workspaceID: "deleted"))
        XCTAssertEqual(content.usageBoard(workspaceID: work.id)?.usage?.workspace, "Work")
        let snapshot = WidgetSnapshot(content: content, routeKey: nil, updatedAt: .now)
        XCTAssertNil(snapshot.visibleContent(at: snapshot.expiresAt).usageBoard(workspaceID: work.id))
    }
}
