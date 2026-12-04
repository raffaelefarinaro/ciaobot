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

    var id: String { chatID }

    enum CodingKeys: String, CodingKey {
        case chatID = "chat_id", title, workspace
        case lastActivityAt = "last_activity_at"
        case unread
        case needsInput = "needs_input"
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
        case .working: return "Working"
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
