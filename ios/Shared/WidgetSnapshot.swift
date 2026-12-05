import Foundation

/// The last chat feed the app or a widget read for each server, kept in the
/// App Group so a widget still has something honest to show (with its age)
/// when the server cannot be reached. The app also records which chats it saw
/// working on the event stream, which the REST feed cannot tell.
struct WidgetSnapshot: Codable {
    var feed: ChatFeed
    var working: Set<String>
    var updatedAt: Date

    static let kind = "CiaobotChats"

    private static func url(_ serverID: UUID) -> URL? {
        AppGroup.containerURL?.appendingPathComponent("feed-\(serverID.uuidString).json")
    }

    static func load(serverID: UUID) -> WidgetSnapshot? {
        guard let url = url(serverID), let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(WidgetSnapshot.self, from: data)
    }

    static func store(_ snapshot: WidgetSnapshot, serverID: UUID) {
        guard let url = url(serverID), let data = try? JSONEncoder().encode(snapshot) else { return }
        try? data.write(to: url, options: .atomic)
    }

    static func updateWorking(_ working: Set<String>, serverID: UUID) {
        guard var snapshot = load(serverID: serverID) else { return }
        snapshot.working = working
        store(snapshot, serverID: serverID)
    }
}
