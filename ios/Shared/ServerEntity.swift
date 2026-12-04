import AppIntents
import Foundation

struct ServerEntity: AppEntity, Identifiable {
    static var typeDisplayRepresentation: TypeDisplayRepresentation = "Ciaobot Server"
    static var defaultQuery = ServerQuery()

    let id: UUID
    let label: String

    init(_ server: Server) {
        id = server.id
        label = server.label
    }

    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(label)") }
}

struct ServerQuery: EntityQuery {
    func entities(for identifiers: [UUID]) async throws -> [ServerEntity] {
        ServerStore.shared.servers.filter { identifiers.contains($0.id) }.map(ServerEntity.init)
    }

    func suggestedEntities() async throws -> [ServerEntity] {
        ServerStore.shared.servers.map(ServerEntity.init)
    }

    func defaultResult() async -> ServerEntity? {
        ServerStore.shared.selected.map(ServerEntity.init)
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
        server.flatMap { ServerStore.shared.server(id: $0.id) } ?? ServerStore.shared.selected
    }
}
