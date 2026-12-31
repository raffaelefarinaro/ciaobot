import SwiftUI
import WidgetKit

public struct UsageGlanceView: View {
    @Environment(\.widgetFamily) private var widgetFamily
    private let familyOverride: WidgetFamily?
    private var family: WidgetFamily { familyOverride ?? widgetFamily }
    @Environment(\.colorScheme) private var scheme
    private let usage: UsageGlance?
    private let source: String
    private let color: String?
    private let message: String

    public init(_ usage: UsageGlance?, source: String, color: String?, message: String, familyOverride: WidgetFamily? = nil) {
        self.familyOverride = familyOverride
        self.usage = usage
        self.source = source
        self.color = color
        self.message = message
    }

    public var body: some View {
        let accent = GlancePalette.color(color, scheme: scheme)
        VStack(alignment: .leading, spacing: 4) {
            GlanceHeader(tr("Usage"), source: source, accent: accent)
            if let usage {
                let today = usage.today
                Grid(alignment: .leading, horizontalSpacing: 6, verticalSpacing: family == .systemLarge ? 12 : 4) {
                    GridRow {
                        Text(usage.workspace).frame(maxWidth: .infinity, alignment: .leading)
                        Text(tr("Today")).gridColumnAlignment(.trailing)
                        if family != .systemSmall {
                            Text(tr("30-day avg.")).gridColumnAlignment(.trailing)
                        }
                    }
                    .font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                    row(tr("Messages sent"), today.messages_sent, today.avg_messages_sent_30d)
                    row(tr("Chats opened"), today.chats_opened, today.avg_chats_opened_30d)
                    if family != .systemSmall {
                        row(tr("Tasks completed"), today.tasks_completed, today.avg_tasks_completed_30d)
                    }
                    if family == .systemLarge {
                        row(tr("Chats archived"), today.chats_archived, today.avg_chats_archived_30d)
                        row(tr("Projects worked on"), today.projects_worked_on, today.avg_projects_worked_on_30d)
                    }
                }
                .lineLimit(1).minimumScaleFactor(0.7).privacySensitive()
                .frame(maxHeight: .infinity, alignment: .center)
            } else {
                Text(message).font(.headline).frame(maxHeight: .infinity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .containerBackground(for: .widget) { Color.primary.opacity(0.035) }
    }

    private func row(_ label: String, _ count: UInt, _ average: Double?) -> some View {
        GridRow {
            Text(label).font(family == .systemLarge ? .body : .caption)
            Text(count.formatted(.number.locale(NativeLanguage.locale))).font(.headline.monospacedDigit())
            if family != .systemSmall {
                Text(average.map { $0.formatted(.number.precision(.fractionLength(0...1)).locale(NativeLanguage.locale)) } ?? "—")
                    .font(.subheadline.monospacedDigit()).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }
}
