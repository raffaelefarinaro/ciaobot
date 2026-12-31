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
        let content = try await PinnedWidgetReader.content(origin: origin, feed: feed, preference: nil,
            requested: { $0 == work.usageRequestID }) { name in
                XCTAssertEqual(name, "Other")
                return Data(#"{"workspace":"Other","tasks":[]}"#.utf8)
            }
        XCTAssertEqual(content.tasks?.workspace, "Other")
        XCTAssertNil(content.usageBoard(workspaceID: work.id)?.usage)
        let snapshot = WidgetFeed.pinnedSnapshot(content, previous: nil)
        let usage = try XCTUnwrap(UsageGlance.decode(response, workspace: "Work"))
        let updated = try XCTUnwrap(WidgetFeed.applyingUsage(usage, signedOut: false, board: work, to: snapshot))
        XCTAssertNil(updated.content.usageBoard(workspaceID: nil)?.usage)
        XCTAssertNil(updated.content.usageBoard(workspaceID: "deleted"))
        XCTAssertEqual(updated.content.usageBoard(workspaceID: work.id)?.usage, usage)
        XCTAssertEqual(updated.expiresAt, snapshot.expiresAt)
        XCTAssertEqual(updated.routeKey, snapshot.routeKey)
        XCTAssertEqual(updated.content.tasks, snapshot.content.tasks)
        XCTAssertEqual(updated.content.workspaceBoards?.first?.routeKey, try XCTUnwrap(snapshot.content.workspaceBoards?.first?.routeKey))
        XCTAssertNil(WidgetFeed.applyingUsage(usage, signedOut: false, board: work, to: snapshot, now: snapshot.expiresAt))
        let other = WidgetWorkspaceBoard(serverID: "another", name: "Work", color: nil)
        XCTAssertNil(WidgetFeed.applyingUsage(usage, signedOut: false, board: other, to: snapshot))
        let signedOut = try XCTUnwrap(WidgetFeed.applyingUsage(nil, signedOut: true, board: work, to: updated))
        XCTAssertEqual(signedOut.content.status, .signedOut)
        XCTAssertNil(signedOut.routeKey)
        XCTAssertNil(WidgetFeed.applyingUsage(usage, signedOut: false, board: work, to: signedOut))
    }

    @MainActor
    func testUsagePollsOnlyRequestedBoardsEveryFiveMinutes() {
        let work = WidgetWorkspaceBoard(serverID: "first", name: "Work", color: nil)
        let other = WidgetWorkspaceBoard(serverID: "second", name: "Work", color: nil)
        let now = Date()
        var reads = [String: WidgetFeed.UsageRead]()
        var demand = Set([work.usageRequestID])
        func poll(_ board: WidgetWorkspaceBoard, _ seconds: TimeInterval) -> Date? {
            WidgetFeed.UsageRead.begin(board, reads: &reads, now: now.addingTimeInterval(seconds), requested: demand.contains)
        }
        XCTAssertNotNil(poll(work, 0))
        XCTAssertNil(poll(other, 0))
        demand.insert(other.usageRequestID)
        XCTAssertNotNil(poll(other, 60))
        XCTAssertNil(poll(work, 299))
        XCTAssertNotNil(poll(work, 300))
        XCTAssertNil(poll(other, 300))
        demand.remove(work.usageRequestID)
        XCTAssertNil(poll(work, 600))
        XCTAssertNil(reads[work.id])
    }
}
