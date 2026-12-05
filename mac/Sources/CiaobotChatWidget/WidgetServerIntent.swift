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
        return identifiers.map { id in saved.first { $0.id == id } ?? SavedWidgetServer(id: id, label: "Forgotten server") }
    }
}
struct WidgetServerIntent: WidgetConfigurationIntent {
    static let title: LocalizedStringResource = "Widget server"
    static let description = IntentDescription("Choose a saved server, or leave it unset to follow the app.")
    @Parameter(title: "Server") var server: SavedWidgetServer?
}
