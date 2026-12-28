import AppIntents
import SwiftUI
import WidgetKit

struct TasksIntent: WidgetConfigurationIntent {
    static var title: LocalizedStringResource = "Ciaobot Tasks"
    @Parameter(title: "Server") var server: ServerEntity?
    @Parameter(title: "Workspace", optionsProvider: TaskWorkspaceOptions()) var workspace: String?
}

private struct TaskWorkspaceOptions: DynamicOptionsProvider {
    @IntentParameterDependency<TasksIntent>(\.$server) var intent

    func results() async throws -> [String] {
        guard let server = ServerEntity.resolve(intent?.server) else { return [] }
        return try await CiaoClient(server: server).workspaces().map(\.name)
    }
}

private struct TaskEntry: TimelineEntry {
    let date = Date()
    let server: Server?
    let glance: TaskGlance?
    let message: String
}
private struct TaskProvider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> TaskEntry { TaskEntry(server: nil, glance: .example, message: "") }
    func snapshot(for configuration: TasksIntent, in context: Context) async -> TaskEntry {
        context.isPreview ? placeholder(in: context) : await load(configuration)
    }
    func timeline(for configuration: TasksIntent, in context: Context) async -> Timeline<TaskEntry> {
        Timeline(entries: [await load(configuration)], policy: .after(.now.addingTimeInterval(900)))
    }
    private func load(_ configuration: TasksIntent) async -> TaskEntry {
        let server = ServerEntity.resolve(configuration.server)
        guard let server else { return TaskEntry(server: nil, glance: nil, message: tr("Add a server")) }
        do {
            let glance = try await CiaoClient(server: server).taskGlance(workspace: configuration.workspace)
            return TaskEntry(server: server, glance: glance, message: "")
        } catch CiaoClientError.signedOut { return TaskEntry(server: server, glance: nil, message: tr("Sign in to see tasks")) }
        catch { return TaskEntry(server: server, glance: nil, message: tr("Task board unavailable")) }
    }
}
struct TasksWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: TaskGlance.kind, intent: TasksIntent.self, provider: TaskProvider()) { entry in
            TaskGlanceView(entry.glance, source: entry.server?.label ?? entry.glance?.workspace ?? "", message: entry.message) { id in
                guard let server = entry.server, let workspace = entry.glance?.workspace else { return DeepLink.open.url }
                return DeepLink.task(server: server.id, workspace: workspace, id: id).url
            }
        }.configurationDisplayName("Ciaobot Tasks").description("Review first, then the next task on your board.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
        .disfavoredLocations([.iPhoneWidgetsOnMac], for: [.systemSmall, .systemMedium, .systemLarge])
    }
}
