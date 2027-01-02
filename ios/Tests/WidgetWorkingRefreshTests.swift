import XCTest
@testable import Ciaobot

final class WidgetWorkingRefreshTests: XCTestCase {
    private func feed(_ rows: [(String, Bool?)]) -> ChatFeed {
        ChatFeed(
            chats: rows.map { id, working in
                ChatSummary(chatID: id, title: id, workspace: "Work", lastActivityAt: "", unread: false,
                            needsInput: false, working: working)
            },
            attentionCount: 0
        )
    }

    private func temporaryDirectory() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    func testFeedDecodesAuthoritativeWorkingIdsAndDefaultsMissingToNotWorking() throws {
        let json = """
        {"chats":[
          {"chat_id":"working","title":"W","workspace":"Work","last_activity_at":"","unread":false,"needs_input":false,"working":true},
          {"chat_id":"idle","title":"I","workspace":"Work","last_activity_at":"","unread":false,"needs_input":false}
        ],"attention_count":0}
        """
        let feed = try JSONDecoder().decode(ChatFeed.self, from: Data(json.utf8))
        XCTAssertEqual(feed.chats[0].working, true)
        XCTAssertNil(feed.chats[1].working)
        XCTAssertEqual(feed.workingChatIDs, ["working"])
    }

    func testSnapshotDecodesLegacyCacheWithoutRevisionAndRoundTripsRevision() throws {
        let snapshot = WidgetSnapshot(
            feed: feed([("a", true)]),
            working: ["a"],
            updatedAt: Date(timeIntervalSince1970: 1234),
            workingRevision: 7
        )
        let data = try JSONEncoder().encode(snapshot)
        let roundTrip = try JSONDecoder().decode(WidgetSnapshot.self, from: data)
        XCTAssertEqual(roundTrip, snapshot)

        var object = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        object.removeValue(forKey: "workingRevision")
        let legacyData = try JSONSerialization.data(withJSONObject: object)
        let legacy = try JSONDecoder().decode(WidgetSnapshot.self, from: legacyData)
        XCTAssertEqual(legacy.workingRevision, 0)
        XCTAssertEqual(legacy.working, ["a"])
        XCTAssertEqual(legacy.feed, snapshot.feed)
    }

    func testSuccessfulRefreshReplacesCachedWorkingWithAuthoritativeIds() throws {
        let now = Date(timeIntervalSince1970: 500)
        let cached = WidgetSnapshot(
            feed: feed([("stale", nil)]),
            working: ["stale"],
            updatedAt: Date(timeIntervalSince1970: 100),
            workingRevision: 3
        )
        let fresh = feed([("live", true), ("stale", nil)])
        let next = WidgetSnapshot.applyingFeedRefresh(
            to: cached,
            feed: fresh,
            expectedWorkingRevision: 3,
            now: now
        )
        XCTAssertEqual(next.working, ["live"])
        XCTAssertEqual(next.workingRevision, 4)
        XCTAssertEqual(next.feed, fresh)
        XCTAssertEqual(next.updatedAt, now)
    }

    func testRefreshPreservesNewerStreamUpdateInsteadOfOverwritingIt() {
        let cached = WidgetSnapshot(
            feed: feed([("old", nil)]),
            working: ["started"],
            updatedAt: Date(timeIntervalSince1970: 100),
            workingRevision: 4
        )
        let server = feed([("other", true)])
        let next = WidgetSnapshot.applyingFeedRefresh(
            to: cached,
            feed: server,
            expectedWorkingRevision: 3,
            now: Date(timeIntervalSince1970: 500)
        )
        XCTAssertEqual(next.working, ["started"])
        XCTAssertEqual(next.workingRevision, 4)
        XCTAssertEqual(next.feed, server)
    }

    func testRefreshKeepsLiveStreamWorkingObservedDuringRequest() {
        let cached = WidgetSnapshot(
            feed: feed([("old", nil)]),
            working: ["socket"],
            updatedAt: Date(timeIntervalSince1970: 100),
            workingRevision: 2
        )
        let server = feed([("other", true)])
        let next = WidgetSnapshot.applyingFeedRefresh(
            to: cached,
            feed: server,
            expectedWorkingRevision: 2,
            preservingWorking: ["socket", "new"],
            now: Date(timeIntervalSince1970: 500)
        )
        XCTAssertEqual(next.working, ["socket", "new"])
        XCTAssertEqual(next.workingRevision, 3)
        XCTAssertEqual(next.feed, server)
    }

    func testUpdateWorkingAdvancesRevisionAndBlocksAnOlderRefreshOnDisk() throws {
        let directory = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let serverID = UUID()
        let old = Date(timeIntervalSince1970: 100)
        let now = Date(timeIntervalSince1970: 500)
        WidgetSnapshot.store(
            WidgetSnapshot(feed: feed([("old", nil)]), working: ["old"], updatedAt: old, workingRevision: 0),
            serverID: serverID,
            directory: directory
        )

        let stream = try XCTUnwrap(WidgetSnapshot.updateWorking(["new"], serverID: serverID, directory: directory))
        XCTAssertEqual(stream.workingRevision, 1)
        XCTAssertEqual(stream.working, ["new"])

        // An older refresh (started at revision 0) must not replace the stream update.
        let stale = WidgetSnapshot.applyFeedRefresh(
            feed([("server", true)]),
            serverID: serverID,
            expectedWorkingRevision: 0,
            now: now,
            directory: directory
        )
        XCTAssertEqual(stale.working, ["new"])
        XCTAssertEqual(stale.workingRevision, 1)
        XCTAssertEqual(stale.feed, feed([("server", true)]))

        // A refresh that began after the stream update is authoritative.
        let fresh = WidgetSnapshot.applyFeedRefresh(
            feed([("server", true)]),
            serverID: serverID,
            expectedWorkingRevision: 1,
            now: now.addingTimeInterval(1),
            directory: directory
        )
        XCTAssertEqual(fresh.working, ["server"])
        XCTAssertEqual(fresh.workingRevision, 2)
        let persisted = try XCTUnwrap(WidgetSnapshot.load(serverID: serverID, directory: directory))
        XCTAssertEqual(persisted, fresh)
    }
}
