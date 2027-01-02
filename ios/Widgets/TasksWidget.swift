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
    var date = Date()
    let server: Server?
    let glance: TaskGlance?
    let message: String
    var updatedAt: Date?
    var live = false
    var stale = false
    var configuredWorkspace: String?
}
private struct TaskProvider: AppIntentTimelineProvider {
    private static let reads = MobileWidgetReads<TaskEntry>()
    func placeholder(in context: Context) -> TaskEntry { TaskEntry(server: nil, glance: .example, message: "") }
    func snapshot(for configuration: TasksIntent, in context: Context) async -> TaskEntry {
        context.isPreview ? placeholder(in: context) : await load(configuration)
    }
    func timeline(for configuration: TasksIntent, in context: Context) async -> Timeline<TaskEntry> {
        let entry = await load(configuration)
        var entries = [entry]
        if entry.live {
            var expired = entry
            expired.date = entry.date.addingTimeInterval(MobileWidgetTiming.lifetime)
            expired.live = false
            expired.stale = true
            entries.append(expired)
        }
        let active = entry.live && entry.glance?.cards.contains { $0.mark == .working } == true
        return Timeline(entries: entries, policy: .after(MobileWidgetTiming.nextCheck(after: entry.date, active: active)))
    }
    private func load(_ configuration: TasksIntent) async -> TaskEntry {
        let server = ServerEntity.resolve(configuration.server)
        guard let server else { return TaskEntry(server: nil, glance: nil, message: tr("Add a server")) }
        guard let session = SessionVault.session(serverID: server.id) else {
            return TaskEntry(server: server, glance: nil, message: tr("Sign in to see tasks"))
        }
        return await Self.reads.read(server: server.id, workspace: configuration.workspace, session: session) {
            await fetch(configuration, server: server, session: session)
        }
    }
    private func fetch(_ configuration: TasksIntent, server: Server, session: SessionVault.Session) async -> TaskEntry {
        let signedOut = TaskEntry(server: server, glance: nil, message: tr("Sign in to see tasks"))
        let directory = WidgetCache.directory(server.id, session: session)
        do {
            let glance = try await CiaoClient(server: server).taskGlance(workspace: configuration.workspace)
            guard SessionVault.session(serverID: server.id) == session else { return signedOut }
            let now = Date()
            TaskWidgetSnapshot(glance: glance, updatedAt: now).store(serverID: server.id, workspace: configuration.workspace, directory: directory)
            return TaskEntry(date: now, server: server, glance: glance, message: "", updatedAt: now, live: true)
        } catch CiaoClientError.signedOut { return signedOut }
        catch {
            guard SessionVault.session(serverID: server.id) == session else { return signedOut }
            if !WidgetCache.canReuse(after: error) {
                // The automatic slot may also point to the denied workspace.
                TaskWidgetSnapshot.remove(serverID: server.id, directory: directory)
                return TaskEntry(server: server, glance: nil, message: tr("Task board unavailable"),
                                 configuredWorkspace: configuration.workspace)
            }
            let cached = TaskWidgetSnapshot.load(serverID: server.id, workspace: configuration.workspace, directory: directory)
            return TaskEntry(server: server, glance: cached?.glance, message: cached == nil ? tr("Task board unavailable") : "",
                             updatedAt: cached?.updatedAt, configuredWorkspace: configuration.workspace)
        }
    }
}
struct TasksWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: TaskGlance.kind, intent: TasksIntent.self, provider: TaskProvider()) { entry in
            MobileTasksView(glance: entry.glance, source: entry.server?.label ?? entry.glance?.workspace ?? "",
                            message: entry.message, updatedAt: entry.updatedAt, live: entry.live, stale: entry.stale,
                            configuredWorkspace: entry.configuredWorkspace) { id in
                guard let server = entry.server, let workspace = entry.glance?.workspace ?? entry.configuredWorkspace else { return DeepLink.open.url }
                return DeepLink.task(server: server.id, workspace: workspace, id: id).url
            }
        }.contentMarginsDisabled()
        .configurationDisplayName("Ciaobot Tasks").description("Review first, then the next task on your board.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
        .disfavoredLocations([.iPhoneWidgetsOnMac], for: [.systemSmall, .systemMedium, .systemLarge])
    }
}
