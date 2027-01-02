import CryptoKit
import Foundation

/// A button, a scheduled reload and a foreground event may all request the
/// same timeline. Share only an in-flight read for the same sign-in and scope.
actor MobileWidgetReads<Entry> {
    private struct Scope: Hashable {
        let server: UUID
        let workspace: String?
        let session: String
    }

    private var pending: [Scope: Task<Entry, Never>] = [:]

    func read(server: UUID, workspace: String? = nil, session: SessionVault.Session,
              fetch: @escaping () async -> Entry) async -> Entry {
        let scope = Scope(server: server, workspace: workspace, session: session.value)
        if let existing = pending[scope] { return await existing.value }
        let task = Task { await fetch() }
        pending[scope] = task
        defer { pending[scope] = nil }
        return await task.value
    }
}

enum MobileWidgetTiming {
    static let lifetime: TimeInterval = 15 * 60

    // WidgetKit decides when to honor this request. A separate dated entry
    // retires live indicators even if another network fetch isn't granted.
    static func nextCheck(after date: Date, active: Bool) -> Date {
        date.addingTimeInterval(active ? 5 * 60 : lifetime)
    }
}

/// The automatic workspace choice has its own slot. A failed request for a
/// named workspace must never show the board for another selection.
struct TaskWidgetSnapshot: Codable, Equatable {
    let glance: TaskGlance
    let updatedAt: Date

    private static func folder(_ server: UUID, _ directory: URL?) -> URL? {
        directory?.appendingPathComponent("tasks-\(server.uuidString)", isDirectory: true)
    }

    private static func file(_ server: UUID, _ workspace: String?, _ directory: URL?) -> URL? {
        let key = workspace.map { name in
            SHA256.hash(data: Data(name.utf8)).map { String(format: "%02x", $0) }.joined()
        } ?? "automatic"
        return folder(server, directory)?.appendingPathComponent("\(key).json")
    }

    func store(serverID: UUID, workspace: String?, directory: URL? = AppGroup.containerURL) {
        guard workspace == nil || workspace == glance.workspace,
              let url = Self.file(serverID, workspace, directory),
              let data = try? JSONEncoder().encode(self) else { return }
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: url, options: .atomic)
    }

    static func load(serverID: UUID, workspace: String?, directory: URL? = AppGroup.containerURL) -> Self? {
        guard let url = file(serverID, workspace, directory),
              let data = try? Data(contentsOf: url),
              let snapshot = try? JSONDecoder().decode(Self.self, from: data),
              workspace == nil || workspace == snapshot.glance.workspace else { return nil }
        return snapshot
    }

    static func remove(serverID: UUID, directory: URL? = AppGroup.containerURL) {
        if let url = folder(serverID, directory) { try? FileManager.default.removeItem(at: url) }
    }
}
