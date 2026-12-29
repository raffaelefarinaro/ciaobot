import Combine
import Foundation
import XCTest
@testable import CiaobotMac
import CiaobotWidgetData

final class ChatWidgetTests: XCTestCase {
    func testUnchangedPollsRenewTheTimelineBeforeItsExpiry() {
        var renewal = WidgetTimelineRenewal()
        let start = Date()
        let half = WidgetSnapshot.lifetime / 2
        XCTAssertTrue(renewal.shouldReload(changed: true, at: start))
        XCTAssertFalse(renewal.shouldReload(changed: false, at: start.addingTimeInterval(half - 1)))
        XCTAssertTrue(renewal.shouldReload(changed: false, at: start.addingTimeInterval(half)))
        XCTAssertFalse(renewal.shouldReload(changed: false, at: start.addingTimeInterval(half + 1)))
        XCTAssertTrue(renewal.shouldReload(changed: true, at: start.addingTimeInterval(half + 2)))
        XCTAssertFalse(renewal.shouldReload(changed: false, at: start.addingTimeInterval(half * 2)))
        XCTAssertTrue(renewal.shouldReload(changed: false, at: start.addingTimeInterval(half * 2 + 2)))
    }

    @MainActor
    func testMissingPinnedWorkspaceCannotReadAnotherBoard() async throws {
        let origin = try XCTUnwrap(Origin("https://second.test"))
        let feed = ChatListPayload(chats: [], attentionCount: 0, widgetWorkspaces: [
            .init(name: "Other", color: "amber", chats: [])
        ])
        let content = try await PinnedWidgetReader.content(origin: origin, feed: feed, preference: "Deleted") { _ in
            XCTFail("An explicit workspace must never request a replacement board")
            return Data()
        }
        XCTAssertEqual(content.status, .unavailable)
        XCTAssertTrue(content.rows.isEmpty)
        XCTAssertNil(content.tasks)
    }

    @MainActor
    func testPinnedWorkspaceAndSignOutBetweenReads() async throws {
        let origin = try XCTUnwrap(Origin("https://second.test"))
        let feed = ChatListPayload(chats: [], attentionCount: 0, widgetWorkspaces: [
            .init(name: "A", color: "amber", chats: []), .init(name: "B", color: "blue", chats: [])
        ])
        do {
            _ = try await PinnedWidgetReader.content(origin: origin, feed: feed, preference: "B") { workspace in
                XCTAssertEqual(workspace, "B")
                throw PinnedWidgetReader.Failure.signedOut
            }
            XCTFail("Sign-out must invalidate the entire snapshot")
        } catch PinnedWidgetReader.Failure.signedOut { }
        let json = Data(#"{"workspace":"B","tasks":[]}"#.utf8)
        let result = try await PinnedWidgetReader.content(origin: origin, feed: feed, preference: "B") { _ in json }
        XCTAssertEqual(result.workspace, "B")
        XCTAssertEqual(result.tasks?.workspace, "B")
        let key = UUID()
        let snapshot = WidgetSnapshot(content: result, routeKey: key, updatedAt: .now)
        let pinned = WidgetFeed.pinnedSnapshot(result, previous: nil)
        XCTAssertNotEqual(snapshot.routeKey, pinned.routeKey)
        XCTAssertNil(PinnedWidgetDestination(origin: origin, link: .tasks(nil, key), snapshot: pinned))
        XCTAssertNotNil(PinnedWidgetDestination(origin: origin, link: .tasks(nil, try XCTUnwrap(pinned.routeKey)), snapshot: pinned))
        let target = try XCTUnwrap(PinnedWidgetDestination(origin: origin, link: .tasks(nil, key), snapshot: snapshot))
        XCTAssertEqual(target.origin, origin)
        XCTAssertEqual(target.action, .task("B", nil))
        XCTAssertNil(PinnedWidgetDestination(origin: origin, link: .chat("missing", key), snapshot: snapshot))
        XCTAssertNil(PinnedWidgetDestination(origin: origin, link: .tasks(nil, UUID()), snapshot: snapshot))
        XCTAssertNil(PinnedWidgetDestination(origin: origin, link: .tasks(nil, key), snapshot: snapshot, now: snapshot.expiresAt))
    }

    func testTaskWidgetFollowsReviewThenTodoInBoardOrder() throws {
        let a = String(repeating: "a", count: 32)
        let b = String(repeating: "b", count: 32)
        let r = String(repeating: "c", count: 32)
        for review in [false, true] {
            let rows = [(a, "backlog"), (b, "backlog"), (r, review ? "in_review" : "done")].map {
                ["id": $0.0, "title": $0.0, "status": $0.1]
            }
            let raw: [String: Any] = ["tasks": rows, "workspace": "Work", "order": ["sequences": ["backlog": [b, a]]]]
            let board = try JSONDecoder().decode(TaskGlance.Board.self, from: JSONSerialization.data(withJSONObject: raw))
            XCTAssertEqual(TaskGlance(board: board, projects: [:]).cards.map(\.id), review ? [r, b, a] : [b, a])
        }
    }

    @MainActor
    func testTwoTaskWidgetsOnOneServerKeepSeparateBoardsAndRoutes() async throws {
        let origin = try XCTUnwrap(Origin("https://first.test"))
        let other = try XCTUnwrap(Origin("https://second.test"))
        let feed = ChatListPayload(chats: [], attentionCount: 0, widgetWorkspaces: [
            .init(name: "Work", color: "blue", chats: []), .init(name: "Home", color: "pink", chats: [])
        ])
        let taskID = String(repeating: "a", count: 32) // Same ID on both boards.
        let content = try await PinnedWidgetReader.content(origin: origin, feed: feed, preference: "Work", requested: { _ in true }) { name in
            try JSONSerialization.data(withJSONObject: [
                "workspace": name, "tasks": [["id": taskID, "title": name, "status": "in_review"]]
            ])
        }
        let snapshot = WidgetFeed.pinnedSnapshot(content, previous: nil)
        let choices = try XCTUnwrap(snapshot.content.workspaceBoards)
        XCTAssertEqual(choices.map(\.name), ["Work", "Home"])
        let refreshed = WidgetFeed.pinnedSnapshot(content, previous: snapshot)
        XCTAssertNotEqual(choices[0].routeKey, choices[1].routeKey)
        for choice in choices {
            let board = try XCTUnwrap(refreshed.taskSnapshot(workspaceID: choice.id, at: .now))
            XCTAssertEqual(board.content.tasks?.cards.first?.title, choice.name)
            XCTAssertEqual(board.content.color, choice.color)
            let key = try XCTUnwrap(choice.routeKey)
            XCTAssertEqual(board.routeKey, key, "unchanged boards keep working after a refresh")
            for id in [nil, taskID, TaskGlance.compose] {
                let link = WidgetLink.tasks(id, key)
                XCTAssertEqual(PinnedWidgetDestination(origin: origin, link: link, snapshot: refreshed)?.action, .task(choice.name, id))
                XCTAssertNil(PinnedWidgetDestination(origin: origin, link: link, snapshot: refreshed, now: refreshed.expiresAt))
            }
            let wrongServer = WidgetWorkspaceBoard(serverID: WidgetServerChoice(origin: other.canonicalKey, label: "").id,
                                                   name: choice.name, color: nil)
            XCTAssertNil(snapshot.taskSnapshot(workspaceID: wrongServer.id, at: .now))
            XCTAssertNil(snapshot.taskSnapshot(workspaceID: choice.id, at: snapshot.expiresAt))
        }
        let workOnly = ChatListPayload(chats: [], attentionCount: 0, widgetWorkspaces: [feed.widgetWorkspaces[0]])
        let deleted = try await PinnedWidgetReader.content(origin: origin, feed: workOnly, preference: "Work") { _ in
            Data(#"{"workspace":"Work","tasks":[]}"#.utf8)
        }
        let afterDeletion = WidgetFeed.pinnedSnapshot(deleted, previous: refreshed)
        let home = choices[1]
        XCTAssertNil(afterDeletion.taskSnapshot(workspaceID: home.id, at: .now))
        XCTAssertNil(PinnedWidgetDestination(origin: origin, link: .tasks(TaskGlance.compose, try XCTUnwrap(home.routeKey)), snapshot: afterDeletion))
    }

    func testWidgetUsesHomeTiersAndOnlyListsRemainingChatsAsEarlier() {
        let origin = "https://example.test"
        let now = Date(timeIntervalSince1970: 2_000)
        let list = ChatListSnapshot(origin: origin, chats: [
            MenubarChat(chatID: "quiet", title: "Recent chat", workspace: "Work",
                        lastActivityAt: "2026-01-04", unread: false, needsInput: false),
            MenubarChat(chatID: "reply", title: "Finished chat", workspace: "Work",
                        lastActivityAt: "2026-01-03", unread: true, needsInput: false),
            MenubarChat(chatID: "running", title: "Running chat", workspace: "Work",
                        lastActivityAt: "2026-01-02", unread: false, needsInput: false),
            MenubarChat(chatID: "blocked", title: "Blocked chat", workspace: "Work",
                        lastActivityAt: "2026-01-01", unread: true, needsInput: true),
        ], attentionCount: 2, fetchedAt: now)

        let content = WidgetFeed.content(list, activity: .live(origin: origin, activeChatIDs: ["running", "blocked"]))
        XCTAssertEqual(content.rows.map(\.id), ["blocked", "reply", "running", "quiet"])
        XCTAssertEqual(content.rows.map(\.section), [.needsYou, .unread, .working, .earlier])
        XCTAssertEqual(content.attention, 2, "Home's attention sentence counts needs-you and unread chats")
    }

    func testWorkspaceWidgetKeepsSubagentWorkingAndCountsOnlyNeedsYou() throws {
        let json = """
        {"chats":[],"widget_workspaces":[{"name":"Work","color":"blue","chats":[
          {"chat_id":"parent","title":"Parent","workspace":"Work","last_activity_at":"",
           "unread":false,"needs_input":false,"working":true},
          {"chat_id":"question","title":"Question","workspace":"Work","last_activity_at":"",
           "unread":false,"needs_input":true,"working":true}
        ]}]}
        """
        let payload = try ChatListPayload.decode(Data(json.utf8)).get()
        let list = ChatListSnapshot(origin: "https://example.test", chats: [], attentionCount: nil, fetchedAt: .now)
        let content = WidgetFeed.content(list, activity: .live(origin: list.origin, activeChatIDs: []),
                                         workspace: try XCTUnwrap(payload.widgetWorkspaces.first))
        XCTAssertEqual(content.rows.map(\.id), ["question", "parent"])
        XCTAssertEqual(content.rows.map(\.section), [.needsYou, .working])
        XCTAssertEqual(content.attention, 1)
    }

    func testATurnThatEndedWithoutAReportHasNoTaskMark() throws {
        for (unreported, mark) in [(true, nil), (false, TaskGlance.Card.Mark.needsYou), (nil, .needsYou)] as [(Bool?, TaskGlance.Card.Mark?)] {
            var row: [String: Any] = ["id": String(repeating: "a", count: 32), "title": "Delegated", "status": "in_progress", "attempt_state": "needs_you"]
            row["attempt_unreported"] = unreported
            let raw: [String: Any] = ["workspace": "personal", "tasks": [row]]
            let board = try JSONDecoder().decode(TaskGlance.Board.self, from: JSONSerialization.data(withJSONObject: raw))
            XCTAssertEqual(TaskGlance(board: board, projects: [:]).cards.first?.mark, mark)
        }
    }

    func testWidgetWordsAreHomeWords() {
        XCTAssertEqual(ChatGlanceStatus.allCases.map(\.heading), ["needs you", "unread", "working", "earlier"])
        XCTAssertEqual(ChatGlanceStatus.allCases.map(\.phrase), ["waiting for you", "new reply", "agent is working", "no new activity"])
        XCTAssertEqual(ChatGlanceStatus.allCases.compactMap(\.glyphName), ["Needs your answer", "Unread chat", "Working"])
        XCTAssertEqual(ChatGlanceWords.attention(0), "nothing needs your attention")
        XCTAssertEqual(ChatGlanceWords.attention(1), "1 chat needs your attention")
        XCTAssertEqual(ChatGlanceWords.attention(3), "3 chats need your attention")
        XCTAssertEqual(ChatGlanceWords.working(2), "2 agents still working")
    }

    func testWidgetGlyphsAreFilledShapesFromTheAppGeometry() {
        let box = CGRect(x: 0, y: 0, width: 32, height: 32)
        let alert = AlertGlyph().path(in: box)
        // The "!" is knocked out, not painted over: its stem is a hole.
        XCTAssertFalse(alert.contains(CGPoint(x: 16, y: 16)))
        XCTAssertTrue(alert.contains(CGPoint(x: 11, y: 22)))
        let eye = EyeGlyph().path(in: box)
        XCTAssertTrue(eye.contains(CGPoint(x: 16, y: 16)), "pupil")
        XCTAssertFalse(eye.contains(CGPoint(x: 16 + 3.4 * 2, y: 16)), "white of the eye")
        let mark = CiaoMark().path(in: box)
        XCTAssertFalse(mark.isEmpty)
        // The C opens to the right: its centre and the gap between its ends are empty.
        let centre = CGPoint(x: (CiaoRing.centre.x - CiaoRing.markViewBox.minX) / CiaoRing.markViewBox.width * 32,
                             y: (CiaoRing.centre.y - CiaoRing.markViewBox.minY) / CiaoRing.markViewBox.height * 32)
        XCTAssertFalse(mark.contains(centre))
        XCTAssertTrue(mark.contains(CGPoint(x: centre.x - CiaoRing.radius / CiaoRing.markViewBox.width * 32, y: centre.y)))
        XCTAssertEqual(WorkingGlyphFrame.reducedMotionCells(), [0, 2, 4, 6, 8])
    }

    @MainActor func testReloadsCoalesceIntoOneRequestPerWindow() {
        var scheduled: [@MainActor () -> Void] = []
        var reloads: [Set<String>] = []
        let coalescer = WidgetReloadCoalescer(schedule: { _, work in scheduled.append(work) }) { reloads.append($0) }
        coalescer.request("chats")
        coalescer.request("chats", "tasks")
        coalescer.request("tasks")
        XCTAssertEqual(scheduled.count, 1)
        XCTAssertTrue(reloads.isEmpty)
        scheduled.removeFirst()()
        XCTAssertEqual(reloads, [["chats", "tasks"]])
        coalescer.request("chats")
        coalescer.flush()
        XCTAssertEqual(reloads.last, ["chats"])
        scheduled.removeFirst()()
        XCTAssertEqual(reloads.count, 2, "a flushed window does not reload twice")
    }

    func testExpiredSnapshotCannotDisplayOldChatTitles() {
        let now = Date(timeIntervalSince1970: 2_000)
        let content = WidgetContent(status: .ready, rows: [
            WidgetChat(id: "chat", title: "Previous chat", section: .working),
        ])
        let snapshot = WidgetSnapshot(content: content, routeKey: UUID(), updatedAt: now)
        XCTAssertEqual(snapshot.visibleContent(at: now).rows.count, 1)
        XCTAssertEqual(snapshot.visibleContent(at: snapshot.expiresAt), .init(status: .stale))
    }

    func testSelectedWorkspaceSuppliesItsOwnChatsProjectNamesAndAccent() {
        let workChat = MenubarChat(chatID: "work-1", title: "Review", workspace: "work",
                                   lastActivityAt: "2026-12-01", unread: false, needsInput: true,
                                   projectName: "Release\u{202e}")
        let personalChat = MenubarChat(chatID: "personal-1", title: "Recipe", workspace: "personal",
                                       lastActivityAt: "2026-12-02", unread: false, needsInput: false)
        let list = ChatListSnapshot(origin: "https://example.test", chats: [personalChat],
                                    attentionCount: nil, fetchedAt: .now)
        let work = WidgetWorkspaceFeed(name: "work", color: "emerald", chats: [workChat])
        let content = WidgetFeed.content(list, activity: nil, workspace: work)
        XCTAssertEqual(content.workspace, "work")
        XCTAssertEqual(content.color, "emerald")
        XCTAssertEqual(content.rows, [.init(id: "work-1", title: "Review", section: .needsYou, project: "Release")])

        let empty = WidgetWorkspaceFeed(name: "empty", color: "cyan", chats: [])
        XCTAssertTrue(WidgetFeed.content(list, activity: nil, workspace: empty).rows.isEmpty)
    }

    func testWidgetLinkRequiresExactSchemeAndSafeChatIdentifier() throws {
        let key = UUID()
        let link = WidgetLink.chat("chat-1", key)
        XCTAssertEqual(WidgetLink(url: link.url), link)
        for invalid in ["ciaobot-widget://chat/\(key)/a%2Fb",
                        "ciaobot-widget://chat/\(key)/chat-1?other=1",
                        "https://chat/\(key)/chat-1",
                        "ciaobot-widget://evil@chat/\(key)/chat-1"] {
            XCTAssertNil(WidgetLink(url: try XCTUnwrap(URL(string: invalid))))
        }
    }

    @MainActor
    func testWidgetRequestsReloadOnChangeAndClearsTheSignedInHostOnSwitchAndQuit() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("widget.json")
        let preferencesDomain = "ChatWidgetTests.\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: preferencesDomain))
        defer { defaults.removePersistentDomain(forName: preferencesDomain) }
        var reloads = 0
        let widget = try XCTUnwrap(WidgetFeed(file: file, defaults: defaults, reload: { reloads += 1 }))
        let list = WidgetTestChatList()
        let activity = WidgetTestActivity()
        let session = AppSessionStatus()
        let origin = try XCTUnwrap(Origin("https://example.test"))
        let other = try XCTUnwrap(Origin("https://other.test"))
        let chats = [
            MenubarChat(chatID: "chat", title: "Review\u{202e}\n notes", workspace: "Work",
                        lastActivityAt: "2026-01-03", unread: false, needsInput: true),
        ]
        func publish(at date: Date) {
            list.state = .loaded(.init(
                    origin: origin.canonicalKey, chats: chats, attentionCount: 1, fetchedAt: date,
                    widgetWorkspaces: [
                        .init(name: "Work", color: "amber", chats: chats),
                        .init(name: "Personal", color: "cyan", chats: []),
                    ]
            ))
        }
        func stored() throws -> WidgetSnapshot {
            try JSONDecoder().decode(WidgetSnapshot.self, from: Data(contentsOf: file))
        }

        session.reportConnected(origin)
        widget.start(list: list, activity: activity, session: session)
        publish(at: .now)
        let active = try stored()
        XCTAssertEqual(active.quickActionServer?.id, WidgetServerChoice(origin: origin.canonicalKey, label: "").id)
        let key = try XCTUnwrap(active.routeKey)
        XCTAssertTrue(widget.accepts(key, origin: origin, chatID: "chat"))
        XCTAssertFalse(widget.accepts(key, origin: origin, chatID: "unknown"))
        XCTAssertEqual(active.content.rows.map(\.title), ["Review notes"])

        let previousReloads = reloads
        publish(at: Date.now.addingTimeInterval(1))
        XCTAssertEqual(reloads, previousReloads, "unchanged polls should renew the cache without reloading WidgetKit")

        let settings = AppSettingsBridge()
        settings.bindWidgetFeed(widget)
        let prefs = try XCTUnwrap(settings.snapshot(for: origin)["widgetWorkspace"] as? [String: Any])
        XCTAssertEqual(prefs["choices"] as? [String], ["Work", "Personal"])
        XCTAssertTrue(settings.snapshot(for: other)["widgetWorkspace"] is NSNull)
        XCTAssertFalse(settings.setWidgetWorkspace("Personal", for: other))
        XCTAssertFalse(settings.setWidgetWorkspace("Unknown", for: origin))
        XCTAssertTrue(settings.setWidgetWorkspace("Personal", for: origin))
        XCTAssertEqual(try stored().content.workspace, "Personal")
        XCTAssertTrue(try stored().content.rows.isEmpty)
        XCTAssertFalse(widget.accepts(key, origin: origin))
        list.state = .loaded(.init(origin: origin.canonicalKey, chats: chats, attentionCount: 1, fetchedAt: .now,
                                   widgetWorkspaces: [.init(name: "Work", color: "amber", chats: chats)]))
        XCTAssertEqual(try stored().content.status, .unavailable)
        XCTAssertTrue(try stored().content.rows.isEmpty)
        XCTAssertNil(try stored().routeKey)
        XCTAssertTrue(settings.setWidgetWorkspace(nil, for: origin))
        XCTAssertEqual(try stored().content.workspace, "Work")

        session.reportConnected(other)
        XCTAssertTrue(settings.snapshot(for: origin)["widgetWorkspace"] is NSNull)
        XCTAssertFalse(settings.setWidgetWorkspace("Work", for: origin))
        let switched = try XCTUnwrap(stored().quickActionServer)
        XCTAssertNotEqual(switched.id, active.quickActionServer?.id)
        XCTAssertFalse(widget.accepts(key, origin: other, chatID: "chat"))
        XCTAssertTrue(try stored().content.rows.isEmpty)
        widget.stop()
        XCTAssertEqual(try stored().quickActionServer, switched)
        XCTAssertEqual(try stored().content, .init(status: .closed))
    }
}

@MainActor
private final class WidgetTestChatList: ChatListProviding {
    @Published var state: ChatListState = .disconnected
    var statePublisher: AnyPublisher<ChatListState, Never> { $state.eraseToAnyPublisher() }
    func start() {}
    func stop() {}
    func refreshIfNeeded() {}
}

@MainActor
private final class WidgetTestActivity: ChatActivityProviding {
    @Published var state: ChatActivityState = .inactive
    var statePublisher: AnyPublisher<ChatActivityState, Never> { $state.eraseToAnyPublisher() }
    func start() {}
    func stop() {}
    func refreshIfNeeded() {}
}
