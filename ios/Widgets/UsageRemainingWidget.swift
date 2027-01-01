import AppIntents
import SwiftUI
import WidgetKit

struct UsageRemainingIntent: WidgetConfigurationIntent {
    static var title: LocalizedStringResource = "Usage remaining"
    @Parameter(title: "Server") var server: ServerEntity?
    @Parameter(title: "Workspace", optionsProvider: UsageRemainingWorkspaceOptions()) var workspace: String?
}

private struct UsageRemainingWorkspaceOptions: DynamicOptionsProvider {
    @IntentParameterDependency<UsageRemainingIntent>(\.$server) var intent

    func results() async throws -> [String] {
        guard let server = ServerEntity.resolve(intent?.server) else { return [] }
        return try await CiaoClient(server: server).workspaces().map(\.name)
    }
}

private struct UsageRemainingProvider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> UsageRemainingEntry {
        let now = Date()
        return UsageRemainingEntry(date: now, server: Server(origin: ServerOrigin("https://mac-mini.example.ts.net")!, label: "Mac mini"),
                                   color: "blue", content: .limits(.example(now: now), loaded: now))
    }

    func snapshot(for configuration: UsageRemainingIntent, in context: Context) async -> UsageRemainingEntry {
        context.isPreview ? placeholder(in: context) : await load(configuration)[0]
    }

    func timeline(for configuration: UsageRemainingIntent, in context: Context) async -> Timeline<UsageRemainingEntry> {
        Timeline(entries: await load(configuration), policy: .after(.now.addingTimeInterval(900)))
    }

    /// Never empty. A failed refresh replaces the figures with its message.
    private func load(_ configuration: UsageRemainingIntent) async -> [UsageRemainingEntry] {
        guard let server = ServerEntity.resolve(configuration.server) else {
            return [UsageRemainingEntry(date: .now, content: .message(.noServer))]
        }
        let client = CiaoClient(server: server)
        var workspace = configuration.workspace
        var color: String?
        do {
            let choice = try await client.workspace(workspace)
            workspace = choice.name
            color = choice.color
            let limits = try await client.usageLimits(workspace: choice.name)
            return UsageRemainingEntry.timeline(limits, loaded: Date(), server: server, workspace: choice.name, color: color)
        } catch {
            return [UsageRemainingEntry(date: .now, server: server, workspace: workspace, color: color, content: .message(.init(error)))]
        }
    }
}

struct UsageRemainingWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: UsageLimits.kind, intent: UsageRemainingIntent.self, provider: UsageRemainingProvider()) { entry in
            UsageRemainingView(entry: entry)
                .containerBackground(for: .widget) { Color.primary.opacity(0.035) }
        }
        .configurationDisplayName("Usage remaining")
        .description("AI usage left in your OpenUsage accounts.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
        .disfavoredLocations([.iPhoneWidgetsOnMac], for: [.systemSmall, .systemMedium, .systemLarge])
    }
}
