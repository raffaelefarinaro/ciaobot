import AppIntents
import CiaobotWidgetData

struct SavedWidgetServer: AppEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Server"
    static let defaultQuery = SavedWidgetServerQuery()
    let id: String
    let label: String
    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(label)") }
}
struct SavedWidgetServerQuery: EntityQuery {
    func suggestedEntities() async throws -> [SavedWidgetServer] {
        WidgetServerShelf.read().choices.map { .init(id: $0.id, label: $0.label) }
    }
    func entities(for identifiers: [String]) async throws -> [SavedWidgetServer] {
        let saved = try await suggestedEntities()
        return identifiers.map { id in saved.first { $0.id == id } ?? SavedWidgetServer(id: id, label: tr("Forgotten server")) }
    }
}
protocol WidgetTargetIntent: WidgetConfigurationIntent {
    var server: SavedWidgetServer? { get }
    var workspaceID: String? { get }
}

struct WidgetServerIntent: WidgetTargetIntent {
    static let title: LocalizedStringResource = "Widget server"
    static let description = IntentDescription("Choose a saved server, or leave it unset to follow the app.")
    @Parameter(title: "Server") var server: SavedWidgetServer?
    var workspaceID: String? { nil }
}

struct WidgetTaskIntent: WidgetTargetIntent {
    static let title: LocalizedStringResource = "Widget task board"
    @Parameter(title: "Server") var server: SavedWidgetServer?
    @Parameter(title: "Workspace") var workspace: SavedWidgetWorkspace?
    var workspaceID: String? { workspace?.id }
}

struct SavedWidgetWorkspace: AppEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Workspace"
    static let defaultQuery = WorkspaceQuery()
    let id: String
    let name: String
    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)") }
}

struct WorkspaceQuery: EntityQuery {
    @IntentParameterDependency<WidgetTaskIntent>(\.$server) var intent

    func entities(for identifiers: [String]) async throws -> [SavedWidgetWorkspace] {
        let shelf = WidgetServerShelf.read()
        let snapshots = Array(shelf.snapshots.values) + [WidgetServerShelf.snapshot(serverID: nil)].compactMap { $0 }
        let boards = snapshots.flatMap { $0.visibleContent(at: .now).workspaceBoards ?? [] }
        return identifiers.map { id in
            SavedWidgetWorkspace(id: id, name: boards.first { $0.id == id }?.name ?? tr("Unavailable workspace"))
        }
    }
    func suggestedEntities() async throws -> [SavedWidgetWorkspace] {
        let snapshot = WidgetServerShelf.snapshot(serverID: intent?.server.id)
        return (snapshot?.visibleContent(at: .now).workspaceBoards ?? []).map {
            SavedWidgetWorkspace(id: $0.id, name: $0.name)
        }
    }
}
