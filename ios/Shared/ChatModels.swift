import Foundation

/// One row from `GET /api/menubar-chats`, the compact chat feed the Mac tray
/// also reads. Over the network it needs the session cookie.
struct ChatSummary: Codable, Identifiable, Hashable {
    let chatID: String
    let title: String
    let workspace: String
    let lastActivityAt: String
    let unread: Bool
    let needsInput: Bool
    /// From the `widget=1` page of the same feed; nil on engines without it.
    var project: String?
    /// The workspace's colour name ("amber", "pink", …) from the same page.
    var workspaceColor: String?

    var id: String { chatID }

    enum CodingKeys: String, CodingKey {
        case chatID = "chat_id", title, workspace
        case lastActivityAt = "last_activity_at"
        case unread
        case needsInput = "needs_input"
        case project = "project_name"
        case workspaceColor = "workspace_color"
    }

    init(chatID: String, title: String, workspace: String, lastActivityAt: String, unread: Bool, needsInput: Bool,
         project: String? = nil, workspaceColor: String? = nil) {
        self.chatID = chatID
        self.title = title
        self.workspace = workspace
        self.lastActivityAt = lastActivityAt
        self.unread = unread
        self.needsInput = needsInput
        self.project = project
        self.workspaceColor = workspaceColor
    }

    /// The engine writes Python ISO timestamps (microseconds, an offset or
    /// none); Foundation's parser takes at most milliseconds.
    var lastActivity: Date? { Self.parseTimestamp(lastActivityAt) }

    static func parseTimestamp(_ raw: String) -> Date? {
        var text = raw.trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { return nil }
        if let dot = text.firstIndex(of: ".") {
            let afterDot = text.index(after: dot)
            let end = text[afterDot...].firstIndex { !$0.isNumber } ?? text.endIndex
            let digits = text[afterDot..<end]
            text = String(text[..<dot]) + (digits.isEmpty ? "" : "." + digits.prefix(3)) + String(text[end...])
        }
        if text.count == 10 { text += "T00:00:00Z" }
        if !(text.hasSuffix("Z") || text.range(of: #"[+-]\d{2}:?\d{2}$"#, options: .regularExpression) != nil) { text += "Z" }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = formatter.date(from: text) { return date }
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: text)
    }

    static func isValidID(_ id: String) -> Bool {
        !id.isEmpty && id.utf8.count <= 200 && id.utf8.allSatisfy {
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95
        }
    }
}

struct ChatFeed: Codable, Equatable {
    let chats: [ChatSummary]
    let attentionCount: Int

    enum CodingKeys: String, CodingKey {
        case chats
        case attentionCount = "attention_count"
        case widgetWorkspaces = "widget_workspaces"
    }

    /// `GET /api/menubar-chats?widget=1` adds, per workspace, its colour and a
    /// page of its chats with their project names. They are folded into the
    /// rows here, so everything downstream reads one list.
    private struct WidgetWorkspace: Decodable {
        struct Row: Decodable {
            let chatID: String
            let projectName: String?
            enum CodingKeys: String, CodingKey { case chatID = "chat_id", projectName = "project_name" }
        }
        let name: String
        let color: String?
        let chats: [Row]
    }

    init(chats: [ChatSummary], attentionCount: Int) {
        self.chats = chats
        self.attentionCount = attentionCount
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        var rows = try c.decode([ChatSummary].self, forKey: .chats)
        attentionCount = try c.decode(Int.self, forKey: .attentionCount)
        if let workspaces = try? c.decodeIfPresent([WidgetWorkspace].self, forKey: .widgetWorkspaces) {
            let colors = Dictionary(workspaces.map { ($0.name, $0.color) }, uniquingKeysWith: { a, _ in a })
            let projects = Dictionary(workspaces.flatMap { ws in ws.chats.map { ($0.chatID, $0.projectName) } }, uniquingKeysWith: { a, _ in a })
            rows = rows.map { row in
                var row = row
                if row.project == nil, let name = projects[row.chatID] ?? nil, !name.isEmpty { row.project = name }
                if row.workspaceColor == nil { row.workspaceColor = colors[row.workspace] ?? nil }
                return row
            }
        }
        chats = rows
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(chats, forKey: .chats)
        try c.encode(attentionCount, forKey: .attentionCount)
    }
}

struct ProjectSummary: Codable, Identifiable, Hashable {
    let projectID: String
    let name: String
    let workspace: String
    let isAuto: Bool
    let isSystem: Bool

    var id: String { projectID }

    enum CodingKeys: String, CodingKey {
        case projectID = "project_id", name, workspace
        case isAuto = "is_auto"
        case isSystem = "is_system"
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        projectID = try c.decode(String.self, forKey: .projectID)
        name = try c.decode(String.self, forKey: .name)
        workspace = try c.decodeIfPresent(String.self, forKey: .workspace) ?? ""
        isAuto = try c.decodeIfPresent(Bool.self, forKey: .isAuto) ?? false
        isSystem = try c.decodeIfPresent(Bool.self, forKey: .isSystem) ?? false
    }
}

/// The three tiers every glanceable surface uses, in the Home precedence:
/// a chat waiting for an answer outranks a working one, which outranks one
/// with unread results.
enum ChatTier: String, Codable, CaseIterable {
    case needsYou, working, unread, recent

    var label: String {
        switch self {
        case .needsYou: return "Needs you"
        case .working: return "In progress"
        case .unread: return "New result"
        case .recent: return "Recent"
        }
    }

    var symbol: String {
        switch self {
        case .needsYou: return "exclamationmark.bubble.fill"
        case .working: return "ellipsis.circle"
        case .unread: return "circle.fill"
        case .recent: return "bubble.left"
        }
    }
}

struct TieredChat: Codable, Hashable, Identifiable {
    let chat: ChatSummary
    let tier: ChatTier
    var id: String { chat.id }
}

enum ChatTiers {
    static func tiered(_ chats: [ChatSummary], working: Set<String>) -> [TieredChat] {
        let rows = chats.filter { ChatSummary.isValidID($0.chatID) }.map { chat -> TieredChat in
            let tier: ChatTier = chat.needsInput ? .needsYou
                : working.contains(chat.chatID) ? .working
                : chat.unread ? .unread : .recent
            return TieredChat(chat: chat, tier: tier)
        }
        let order = Dictionary(uniqueKeysWithValues: ChatTier.allCases.enumerated().map { ($1, $0) })
        // Stable: the server already sorts by recency within each tier.
        return rows.enumerated().sorted { a, b in
            let lhs = order[a.element.tier]!, rhs = order[b.element.tier]!
            return lhs == rhs ? a.offset < b.offset : lhs < rhs
        }.map(\.element)
    }
}
