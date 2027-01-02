import Foundation

/// The last chat feed the app or a widget read for each server, kept in the
/// App Group so a widget still has something honest to show (with its age)
/// when the server cannot be reached. The app also records which chats it saw
/// working on the event stream, and a successful REST refresh replaces that set
/// with the server's authoritative working chat ids.
struct WidgetSnapshot: Codable, Equatable {
    var feed: ChatFeed
    var working: Set<String>
    var updatedAt: Date
    /// Changes whenever the working set is replaced, so a refresh that started
    /// before a newer stream or REST update does not overwrite it.
    var workingRevision: Int

    static let kind = "CiaobotChats"

    init(feed: ChatFeed, working: Set<String>, updatedAt: Date, workingRevision: Int = 0) {
        self.feed = feed
        self.working = working
        self.updatedAt = updatedAt
        self.workingRevision = workingRevision
    }

    private enum CodingKeys: String, CodingKey {
        case feed, working, updatedAt, workingRevision
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        feed = try c.decode(ChatFeed.self, forKey: .feed)
        working = try c.decode(Set<String>.self, forKey: .working)
        updatedAt = try c.decode(Date.self, forKey: .updatedAt)
        workingRevision = try c.decodeIfPresent(Int.self, forKey: .workingRevision) ?? 0
    }

    private static func url(_ serverID: UUID, in directory: URL?) -> URL? {
        directory?.appendingPathComponent("feed-\(serverID.uuidString).json")
    }

    static func load(serverID: UUID, directory: URL? = AppGroup.containerURL) -> WidgetSnapshot? {
        guard let url = url(serverID, in: directory), let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(WidgetSnapshot.self, from: data)
    }

    static func remove(serverID: UUID, directory: URL? = AppGroup.containerURL) {
        if let url = url(serverID, in: directory) { try? FileManager.default.removeItem(at: url) }
    }

    static func store(_ snapshot: WidgetSnapshot, serverID: UUID, directory: URL? = AppGroup.containerURL) {
        guard let url = url(serverID, in: directory), let data = try? JSONEncoder().encode(snapshot) else { return }
        try? data.write(to: url, options: .atomic)
    }

    /// Apply a stream observation. Returns the written snapshot, or the
    /// unchanged snapshot when the set is identical; nil when no feed has
    /// been cached yet (there is nothing to attach the set to).
    @discardableResult
    static func updateWorking(_ working: Set<String>, serverID: UUID, directory: URL? = AppGroup.containerURL) -> WidgetSnapshot? {
        guard var snapshot = load(serverID: serverID, directory: directory) else { return nil }
        guard snapshot.working != working else { return snapshot }
        snapshot.working = working
        snapshot.workingRevision += 1
        store(snapshot, serverID: serverID, directory: directory)
        return snapshot
    }

    /// Pure feed-refresh rule shared by the widget, background refresh and app:
    /// a successful REST response is authoritative for the working set unless
    /// a newer stream update landed while the request was in flight.
    static func applyingFeedRefresh(
        to current: WidgetSnapshot?,
        feed: ChatFeed,
        expectedWorkingRevision: Int?,
        preservingWorking: Set<String>? = nil,
        now: Date = Date()
    ) -> WidgetSnapshot {
        let working: Set<String>
        let revision: Int
        if let preservingWorking {
            working = preservingWorking
            revision = max(current?.workingRevision ?? 0, (expectedWorkingRevision ?? 0) + 1)
        } else if let current {
            if current.workingRevision == expectedWorkingRevision {
                working = feed.workingChatIDs
                revision = current.workingRevision + 1
            } else {
                working = current.working
                revision = current.workingRevision
            }
        } else {
            working = feed.workingChatIDs
            revision = (expectedWorkingRevision ?? 0) + 1
        }
        return WidgetSnapshot(feed: feed, working: working, updatedAt: now, workingRevision: revision)
    }

    /// Load the cached snapshot, reconcile a successful feed refresh and write
    /// the result atomically. A mismatch with `expectedWorkingRevision` means a
    /// stream update landed after the request started, so its working set wins
    /// while the newer feed and timestamp are still stored.
    @discardableResult
    static func applyFeedRefresh(
        _ feed: ChatFeed,
        serverID: UUID,
        expectedWorkingRevision: Int?,
        preservingWorking: Set<String>? = nil,
        now: Date = Date(),
        directory: URL? = AppGroup.containerURL
    ) -> WidgetSnapshot {
        let current = load(serverID: serverID, directory: directory)
        let next = applyingFeedRefresh(
            to: current,
            feed: feed,
            expectedWorkingRevision: expectedWorkingRevision,
            preservingWorking: preservingWorking,
            now: now
        )
        store(next, serverID: serverID, directory: directory)
        return next
    }
}
