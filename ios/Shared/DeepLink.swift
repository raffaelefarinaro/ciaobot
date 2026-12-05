import Foundation

/// `ciaobot://` links used by widgets, notifications, Live Activities and
/// the Control Center button. A link only ever names a saved server by its
/// local id and a chat by its validated id; it can never carry a URL.
enum DeepLink: Equatable {
    case open
    case newChat(server: UUID?)
    case chat(server: UUID, chatID: String)
    case addServer

    static let scheme = "ciaobot"

    init?(url: URL) {
        guard url.scheme == Self.scheme else { return nil }
        let parts = url.pathComponents.filter { $0 != "/" }
        switch url.host {
        case "open": self = .open
        case "add-server": self = .addServer
        case "new": self = .newChat(server: parts.first.flatMap(UUID.init(uuidString:)))
        case "chat":
            guard parts.count == 2, let server = UUID(uuidString: parts[0]), ChatSummary.isValidID(parts[1]) else { return nil }
            self = .chat(server: server, chatID: parts[1])
        default: return nil
        }
    }

    var url: URL {
        switch self {
        case .open: return URL(string: "ciaobot://open")!
        case .addServer: return URL(string: "ciaobot://add-server")!
        case .newChat(let server): return URL(string: "ciaobot://new" + (server.map { "/\($0.uuidString)" } ?? ""))!
        case .chat(let server, let chatID): return URL(string: "ciaobot://chat/\(server.uuidString)/\(chatID)")!
        }
    }
}
