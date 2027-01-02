import Foundation

public struct WidgetChat: Codable, Equatable, Identifiable {
    /// Home's tiers, in its order: needs you, unread, working, earlier.
    public typealias Section = ChatGlanceStatus

    public let id: String
    public let title: String
    public let section: Section
    public let project: String?

    public init(id: String, title: String, section: Section, project: String? = nil) {
        self.id = id
        self.title = title
        self.section = section
        self.project = project
    }
}

public struct WidgetContent: Codable, Equatable {
    public enum Status: String, Codable {
        case ready, closed, connecting, signedOut, unavailable, stale
    }

    public let status: Status
    public let workspace: String?
    public let rows: [WidgetChat]
    public var serverLabel: String?
    /// Home's "need your attention" count: needs-you plus unread chats.
    public var attention: Int?
    public var tasks: TaskGlance?
    /// The configured workspaces on this server. Only boards requested by a
    /// widget (or the default board) carry task data and a routing key.
    public var workspaceBoards: [WidgetWorkspaceBoard]?
    public var defaultUsageBoardID: String?

    public func usageBoard(workspaceID: String?) -> WidgetWorkspaceBoard? {
        guard let id = workspaceID ?? defaultUsageBoardID else { return nil }
        return workspaceBoards?.first { $0.id == id }
    }
    public let workingKnown: Bool
    public let color: String?

    public init(status: Status, workspace: String? = nil, rows: [WidgetChat] = [], workingKnown: Bool = true,
                color: String? = nil) {
        self.status = status
        self.workspace = workspace
        self.rows = rows
        self.workingKnown = workingKnown
        self.color = color
    }
}

public struct WidgetWorkspaceBoard: Codable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let color: String?
    public var usage: UsageGlance?
    public var usageRequestID: String { WidgetServerChoice.identifier("usage:" + id) }
    public var tasks: TaskGlance?
    public var routeKey: UUID?

    public init(serverID: String, name: String, color: String?) {
        self.id = WidgetServerChoice.identifier(serverID + ":" + name)
        self.name = name
        self.color = color
    }
}

public struct WidgetSnapshot: Codable {
    public static let lifetime: TimeInterval = 10 * 60
    public static let kind = "local.ciaobot.mac.chats"

    public let content: WidgetContent
    public let routeKey: UUID?
    public let updatedAt: Date
    public var quickActionServer: WidgetServerChoice?

    public init(content: WidgetContent, routeKey: UUID?, updatedAt: Date) {
        self.content = content
        self.routeKey = routeKey
        self.updatedAt = updatedAt
    }

    public var expiresAt: Date { updatedAt.addingTimeInterval(Self.lifetime) }

    public func visibleContent(at date: Date) -> WidgetContent {
        if content.status == .closed { return content }
        guard date < expiresAt, date >= updatedAt else { return .init(status: .stale) }
        return content
    }

    /// Project just the requested board. An unknown, expired or not-yet-read
    /// selection has neither data nor a link into the default board.
    public func taskSnapshot(workspaceID: String, at date: Date) -> WidgetSnapshot? {
        let visible = visibleContent(at: date)
        guard let board = visible.workspaceBoards?.first(where: { $0.id == workspaceID }),
              let tasks = board.tasks, tasks.workspace == board.name, let key = board.routeKey else { return nil }
        var content = WidgetContent(status: .ready, workspace: board.name, color: board.color)
        content.tasks = tasks
        content.serverLabel = visible.serverLabel
        return WidgetSnapshot(content: content, routeKey: key, updatedAt: updatedAt)
    }

    /// Both bundles get the group from the signed package. Unsigned and
    /// ad-hoc builds have no group and never store or load chat content.
    public static func file(in bundle: Bundle = .main) -> URL? {
        guard let group = bundle.object(forInfoDictionaryKey: "CiaobotWidgetAppGroup") as? String,
              let directory = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else {
            return nil
        }
        return directory.appendingPathComponent("chat-widget.json", isDirectory: false)
    }
}

public enum WidgetLink: Equatable {
    case open
    case tasks(String?, UUID)
    case newChat(UUID)
    case chat(String, UUID)

    public static let scheme = "ciaobot-widget"

    public static func isValidChatID(_ id: String) -> Bool {
        !id.isEmpty && id.utf8.count <= 200 && id.utf8.allSatisfy {
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0)
                || $0 == 45 || $0 == 95
        }
    }

    public init?(url: URL) {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.scheme == Self.scheme, parts.user == nil, parts.password == nil,
              parts.port == nil, parts.query == nil, parts.fragment == nil else { return nil }
        let path = parts.percentEncodedPath.components(separatedBy: "/")
        switch (parts.host, path.count) {
        case ("open", 1) where parts.percentEncodedPath.isEmpty:
            self = .open
        case ("new", 2):
            guard let key = UUID(uuidString: path[1]) else { return nil }
            self = .newChat(key)
        case ("tasks", 2), ("tasks", 3):
            guard let key = UUID(uuidString: path[1]), path.count == 2 || TaskGlance.validDestination(path[2]) else { return nil }
            self = .tasks(path.count == 3 ? path[2] : nil, key)
        case ("chat", 3):
            guard let key = UUID(uuidString: path[1]), Self.isValidChatID(path[2]) else { return nil }
            self = .chat(path[2], key)
        default:
            return nil
        }
    }

    public var url: URL {
        switch self {
        case .open: return URL(string: "\(Self.scheme)://open")!
        case .tasks(let id, let key):
            guard id.map(TaskGlance.validDestination) ?? true else { return Self.open.url }
            return URL(string: "ciaobot-widget://tasks/\(key)" + (id.map { "/" + $0 } ?? ""))!
        case .newChat(let key): return URL(string: "\(Self.scheme)://new/\(key)")!
        case .chat(let id, let key):
            guard Self.isValidChatID(id) else { return Self.open.url }
            return URL(string: "\(Self.scheme)://chat/\(key)/\(id)")!
        }
    }
}
