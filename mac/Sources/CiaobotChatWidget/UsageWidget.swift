import AppIntents
import CiaobotWidgetData
import SwiftUI
import WidgetKit

private struct UsageEntry: TimelineEntry {
    let date: Date
    let source: String
    var usage: UsageGlance?
    var color: String?
    var signedOut = false
}

private struct UsageTimeline: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> UsageEntry {
        UsageEntry(date: .now, source: tr("This Mac"), usage: .example, color: "blue")
    }

    func snapshot(for configuration: WidgetTaskIntent, in context: Context) async -> UsageEntry {
        context.isPreview ? placeholder(in: context) : entries(configuration, now: .now)[0]
    }

    func timeline(for configuration: WidgetTaskIntent, in context: Context) async -> Timeline<UsageEntry> {
        let now = Date()
        return Timeline(entries: entries(configuration, now: now), policy: .after(now.addingTimeInterval(300)))
    }

    private func entries(_ configuration: WidgetTaskIntent, now: Date) -> [UsageEntry] {
        let snapshot = WidgetServerShelf.snapshot(serverID: configuration.server?.id)
        let content = snapshot?.visibleContent(at: now)
        let source = configuration.server?.label ?? content?.serverLabel ?? ""
        var entry = UsageEntry(date: now, source: source, signedOut: content?.status == .signedOut)
        guard let snapshot, let board = content?.usageBoard(workspaceID: configuration.workspaceID) else { return [entry] }
        WidgetServerShelf.request(board.usageRequestID)
        guard let usage = board.usage, usage.workspace == board.name else { return [entry] }
        entry.usage = usage
        entry.color = board.color
        return [entry, UsageEntry(date: snapshot.expiresAt, source: source)]
    }
}

struct CiaobotUsageWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: UsageGlance.kind, intent: WidgetTaskIntent.self, provider: UsageTimeline()) { entry in
            UsageGlanceView(entry.usage, source: entry.source, color: entry.color,
                            message: entry.signedOut ? tr("Sign in to see usage") : tr("Usage unavailable"))
                .widgetURL(WidgetLink.open.url)
        }
        .configurationDisplayName("Ciaobot Usage")
        .description("Today's activity in a workspace.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}
