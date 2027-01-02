import Foundation

/// `ciaobot://` links used by widgets, notifications and Live Activities.
/// A link only ever names a saved server by its
/// local id and a chat by its validated id; it can never carry a URL.
enum DeepLink: Equatable {
    case open
    case chats(server: UUID)
    case newChat(server: UUID?)
    case chat(server: UUID, chatID: String)
    case task(server: UUID, workspace: String, id: String?)
    case usage(server: UUID, workspace: String?, settings: Bool)
    case advancedSettings(server: UUID)
    case addServer

    static let scheme = "ciaobot"
    static let advancedSettingsPath = "/settings/advanced"

    /// The `/widget` routes switch the page to the widget's workspace first.
    /// Without one (signed out before the first load) the page keeps its own.
    static func usagePath(workspace: String?, settings: Bool) -> String {
        guard let workspace else { return settings ? "/settings#home-usage" : "/stats?range=today" }
        var parts = URLComponents()
        parts.path = settings ? "/widget/usage/settings" : "/widget/usage"
        parts.queryItems = [URLQueryItem(name: "workspace", value: workspace)]
        return parts.string!
    }

    init?(url: URL) {
        guard url.scheme == Self.scheme else { return nil }
        let parts = url.pathComponents.filter { $0 != "/" }
        switch url.host {
        case "open": self = .open
        case "chats":
            guard parts.count == 1, let server = UUID(uuidString: parts[0]) else { return nil }
            self = .chats(server: server)
        case "add-server": self = .addServer
        case "new":
            if parts.isEmpty { self = .newChat(server: nil) }
            else if parts.count == 1, let id = UUID(uuidString: parts[0]) { self = .newChat(server: id) }
            else { return nil }
        case "tasks":
            guard (1...2).contains(parts.count), let server = UUID(uuidString: parts[0]),
                  let workspace = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "workspace" })?.value,
                  !workspace.isEmpty, parts.count == 1 || TaskGlance.validDestination(parts[1]) else { return nil }
            self = .task(server: server, workspace: workspace, id: parts.count == 2 ? parts[1] : nil)
        case "usage":
            guard (1...2).contains(parts.count), let server = UUID(uuidString: parts[0]),
                  parts.count == 1 || parts[1] == "settings" else { return nil }
            let workspace = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "workspace" })?.value
            guard workspace?.isEmpty != true else { return nil }
            self = .usage(server: server, workspace: workspace, settings: parts.count == 2)
        case "chat":
            guard parts.count == 2, let server = UUID(uuidString: parts[0]), ChatSummary.isValidID(parts[1]) else { return nil }
            self = .chat(server: server, chatID: parts[1])
        case "settings":
            guard parts.count == 2, parts[0] == "advanced", let server = UUID(uuidString: parts[1]) else { return nil }
            self = .advancedSettings(server: server)
        default: return nil
        }
    }

    var url: URL {
        switch self {
        case .open: return URL(string: "ciaobot://open")!
        case .chats(let server): return URL(string: "ciaobot://chats/\(server.uuidString)")!
        case .task(let server, let workspace, let id):
            var parts = URLComponents()
            parts.scheme = Self.scheme; parts.host = "tasks"; parts.path = "/" + server.uuidString + (id.map { "/" + $0 } ?? "")
            parts.queryItems = [.init(name: "workspace", value: workspace)]
            return parts.url!
        case .usage(let server, let workspace, let settings):
            var parts = URLComponents()
            parts.scheme = Self.scheme; parts.host = "usage"; parts.path = "/" + server.uuidString + (settings ? "/settings" : "")
            parts.queryItems = workspace.map { [.init(name: "workspace", value: $0)] }
            return parts.url!
        case .addServer: return URL(string: "ciaobot://add-server")!
        case .newChat(let server): return URL(string: "ciaobot://new" + (server.map { "/\($0.uuidString)" } ?? ""))!
        case .chat(let server, let chatID): return URL(string: "ciaobot://chat/\(server.uuidString)/\(chatID)")!
        case .advancedSettings(let server): return URL(string: "ciaobot://settings/advanced/\(server.uuidString)")!
        }
    }
}
