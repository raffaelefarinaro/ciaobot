import AppIntents
import Foundation

struct ServerEntity: AppEntity, Identifiable {
    static var typeDisplayRepresentation: TypeDisplayRepresentation = "Ciaobot Server"
    static var defaultQuery = ServerQuery()

    let id: UUID
    let label: String

    init(id: UUID, label: String) { self.id = id; self.label = label }

    init(_ server: Server) {
        id = server.id
        label = server.label
    }

    static func resolve(_ choice: ServerEntity?) -> Server? {
        if let choice { return ServerStore.shared.server(id: choice.id) }
        return ServerStore.shared.selected
    }

    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(label)") }
}

struct ServerQuery: EntityQuery {
    func entities(for identifiers: [UUID]) async throws -> [ServerEntity] {
        identifiers.map { id in
            ServerStore.shared.server(id: id).map(ServerEntity.init) ?? ServerEntity(id: id, label: "Forgotten server")
        }
    }

    func suggestedEntities() async throws -> [ServerEntity] {
        ServerStore.shared.servers.map(ServerEntity.init)
    }


}

/// The widget's one setting: which server it shows. Empty means the server
/// the app has open.
struct ChatsWidgetIntent: WidgetConfigurationIntent {
    static var title: LocalizedStringResource = "Ciaobot Chats"
    static var description = IntentDescription("Chats that need you, are working, or have new results.")

    @Parameter(title: "Server")
    var server: ServerEntity?

    var resolvedServer: Server? {
        ServerEntity.resolve(server)
    }
}
