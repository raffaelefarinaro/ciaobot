import AppIntents
import SwiftUI
import WidgetKit

struct UsageIntent: WidgetConfigurationIntent {
    static var title: LocalizedStringResource = "Ciaobot Usage"
    @Parameter(title: "Server") var server: ServerEntity?
    @Parameter(title: "Workspace", optionsProvider: UsageWorkspaceOptions()) var workspace: String?
}

private struct UsageWorkspaceOptions: DynamicOptionsProvider {
    @IntentParameterDependency<UsageIntent>(\.$server) var intent

    func results() async throws -> [String] {
        guard let server = ServerEntity.resolve(intent?.server) else { return [] }
        return try await CiaoClient(server: server).workspaces().map(\.name)
    }
}

private struct UsageEntry: TimelineEntry {
    var date = Date()
    let source: String
    var usage: UsageGlance?
    var color: String?
    var message = ""
    var expires: Date?
}

private struct UsageProvider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> UsageEntry {
        UsageEntry(source: "Mac mini", usage: .example, color: "blue")
    }

    func snapshot(for configuration: UsageIntent, in context: Context) async -> UsageEntry {
        context.isPreview ? placeholder(in: context) : await load(configuration)
    }

    func timeline(for configuration: UsageIntent, in context: Context) async -> Timeline<UsageEntry> {
        let entry = await load(configuration)
        var entries = [entry]
        var refresh = entry.date.addingTimeInterval(900)
        if let expires = entry.expires {
            entries.append(UsageEntry(date: expires, source: entry.source, message: tr("Usage unavailable")))
            refresh = min(refresh, expires)
        }
        return Timeline(entries: entries, policy: .after(refresh))
    }

    private func load(_ configuration: UsageIntent) async -> UsageEntry {
        guard let server = ServerEntity.resolve(configuration.server) else {
            return UsageEntry(source: "", message: tr("Add a server"))
        }
        do {
            let (usage, color) = try await CiaoClient(server: server).usageGlance(workspace: configuration.workspace)
            let now = Date()
            let expires = usage.expiration(now: now)
            guard expires > now else { throw CiaoClientError.invalidResponse }
            return UsageEntry(date: now, source: server.label, usage: usage.glance, color: color, expires: expires)
        } catch CiaoClientError.signedOut {
            return UsageEntry(source: server.label, message: tr("Sign in to see usage"))
        } catch {
            return UsageEntry(source: server.label, message: tr("Usage unavailable"))
        }
    }
}

struct UsageWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: UsageGlance.kind, intent: UsageIntent.self, provider: UsageProvider()) { entry in
            UsageGlanceView(entry.usage, source: entry.source, color: entry.color, message: entry.message)
        }
        .configurationDisplayName("Ciaobot Usage")
        .description("Today's activity in a workspace.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
        .disfavoredLocations([.iPhoneWidgetsOnMac], for: [.systemSmall, .systemMedium, .systemLarge])
    }
}
