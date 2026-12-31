import AppKit
import AppIntents
import CiaobotWidgetData
import SwiftUI
import WidgetKit

private struct ChatEntry: TimelineEntry {
    var date: Date
    var content: WidgetContent
    var routeKey: UUID? = nil
    var source: String? = nil
}

private struct ChatTimeline<Intent: WidgetTargetIntent>: AppIntentTimelineProvider {
    var taskPreview = false
    func placeholder(in context: Context) -> ChatEntry {
        var entry = sample()
        entry.routeKey = nil
        return entry
    }

    func snapshot(for configuration: Intent, in context: Context) async -> ChatEntry {
        context.isPreview ? sample() : current(configuration, at: .now).entry
    }

    func timeline(for configuration: Intent, in context: Context) async -> Timeline<ChatEntry> {
        let now = Date.now
        let (entry, expiry) = current(configuration, at: now)
        let entries = [entry] + (expiry.map { [ChatEntry(date: $0, content: .init(status: .stale), source: entry.source)] } ?? [])
        return Timeline(entries: entries, policy: .after(now.addingTimeInterval(5 * 60)))
    }

    private func current(_ configuration: Intent, at now: Date) -> (entry: ChatEntry, expiry: Date?) {
        var snapshot = WidgetServerShelf.snapshot(serverID: configuration.server?.id)
        let serverLabel = configuration.server?.label ?? snapshot?.content.serverLabel
        if let id = configuration.workspaceID {
            if snapshot?.visibleContent(at: now).workspaceBoards?.contains(where: { $0.id == id }) == true {
                WidgetServerShelf.request(id)
            }
            snapshot = snapshot?.taskSnapshot(workspaceID: id, at: now)
        }
        let content = snapshot?.visibleContent(at: now) ?? .init(status: .stale)
        let entry = ChatEntry(date: now, content: content, routeKey: snapshot?.routeKey, source: serverLabel)
        return (entry, content.status == .stale || content.status == .closed ? nil : snapshot?.expiresAt)
    }

    private func sample() -> ChatEntry {
        var content = WidgetContent(status: .ready, workspace: tr("Work"), rows: [
            .init(id: "review", title: tr("Review release notes"), section: .needsYou, project: tr("Release")),
            .init(id: "summary", title: tr("Summarise this week's inbox"), section: .unread, project: tr("Inbox")),
            .init(id: "index", title: tr("Index project files"), section: .working, project: tr("Docs")),
            .init(id: "roadmap", title: tr("Roadmap notes"), section: .earlier, project: tr("Planning")),
        ])
        content.attention = 2
        if taskPreview { content.tasks = .example }
        return ChatEntry(date: .now, content: content, routeKey: UUID())
    }
}

private struct ChatWidgetView: View {
    @Environment(\.widgetFamily) private var family
    @Environment(\.widgetRenderingMode) private var rendering
    @Environment(\.colorScheme) private var colorScheme
    let entry: ChatEntry

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            GlanceHeader(tr("Chats"), source: entry.source ?? "", accent: accent)
                .layoutPriority(1)
            if entry.content.status == .ready {
                switch family {
                case .systemSmall: small
                case .systemMedium: medium
                default: large
                }
                if family != .systemSmall {
                    VStack(spacing: 8) {
                        Divider()
                        HStack {
                            if let count = entry.content.attention { Text(ChatGlanceWords.attention(count)).font(.caption2).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.8) }
                            Spacer(minLength: 3)
                            if let key = entry.routeKey { Link(tr("New chat"), destination: WidgetLink.newChat(key).url).font(.caption.weight(.semibold)).foregroundStyle(.primary) }
                        }
                    }
                    .fixedSize(horizontal: false, vertical: true)
                    .layoutPriority(1)
                }
            } else {
                Spacer(minLength: 0)
                Text(statusText).font(.headline)
                Text(tr("Open Ciaobot")).font(.caption.weight(.semibold)).foregroundStyle(accent)
                Spacer(minLength: 0)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .widgetURL(primaryLink.url)
        .containerBackground(for: .widget) {
            Color.primary.opacity(0.035)
        }
    }

    private var accent: Color {
        guard rendering == .fullColor else { return .primary }
        return GlancePalette.color(entry.content.color, scheme: colorScheme)
    }

    @ViewBuilder private var small: some View {
        if let row = entry.content.rows.first {
            if row.section != .earlier {
                HStack(spacing: 6) {
                    glyph(row.section)
                    Text(row.section.heading).font(.caption.monospaced()).lineLimit(1).minimumScaleFactor(0.8).foregroundStyle(row.section == .needsYou ? accent : Color.secondary)
                }
            }
            Text(row.title).font(.headline).lineLimit(2).privacySensitive()
            projectLabel(row)
            Spacer(minLength: 0)
        } else {
            Text(tr("New chat")).font(.headline)
            Spacer(minLength: 0)
        }
    }

    private var medium: some View {
        ViewThatFits(in: .vertical) {
            if let first = entry.content.rows.first, let next = entry.content.rows.dropFirst().first {
                VStack(alignment: .leading, spacing: 7) {
                    mediumRow(first)
                    Divider()
                    mediumRow(next)
                }
                .fixedSize(horizontal: false, vertical: true)
            }
            if let first = entry.content.rows.first {
                mediumRow(first).fixedSize(horizontal: false, vertical: true)
            } else {
                Text(tr("No open chats")).foregroundStyle(.secondary)
            }
            Color.clear.frame(height: 0)
        }
        .frame(maxHeight: .infinity, alignment: .topLeading)
    }

    private func mediumRow(_ row: WidgetChat) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            glyph(row.section).frame(width: 16)
            chatLink(row)
        }
    }

    private var large: some View {
        let rows = entry.content.rows
        return ViewThatFits(in: .vertical) {
            if rows.isEmpty {
                Text(tr("No open chats")).foregroundStyle(.secondary)
            }
            ForEach(Array(stride(from: rows.count, through: 1, by: -1)), id: \.self) { count in
                sections(rows.prefix(count))
                    .fixedSize(horizontal: false, vertical: true)
            }
            Color.clear.frame(height: 0)
        }
        .frame(maxHeight: .infinity, alignment: .topLeading)
    }

    /// Home's tier labels over their rows; an empty tier takes no space, as on Home.
    private func sections(_ visibleRows: ArraySlice<WidgetChat>) -> some View {
        VStack(alignment: .leading, spacing: 9) {
            ForEach(WidgetChat.Section.allCases, id: \.self) { section in
                let rows = visibleRows.filter { $0.section == section }
                if !rows.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        heading(section)
                        ForEach(rows) { row in
                            HStack(alignment: .firstTextBaseline, spacing: 8) {
                                glyph(row.section).frame(width: 16)
                                chatLink(row)
                            }
                        }
                    }
                }
            }
            if !entry.content.workingKnown {
                Text(tr("working status unavailable")).font(.caption2.monospaced()).foregroundStyle(.secondary)
            }
        }
    }

    /// Home's lowercase tier label with its hairline below.
    private func heading(_ section: WidgetChat.Section) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(section.heading)
                .font(.caption.monospaced())
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .accessibilityAddTraits(.isHeader)
            Divider()
        }
    }

    /// The app's glyph for the tier, in the workspace accent; earlier has none.
    @ViewBuilder private func glyph(_ section: WidgetChat.Section) -> some View {
        if let name = section.glyphName {
            ChatStatusGlyph(section)
                .foregroundStyle(accent)
                .accessibilityLabel(name)
        } else {
            Color.clear.frame(width: 1, height: 1).accessibilityHidden(true)
        }
    }

    private func chatLink(_ row: WidgetChat, fillsRow: Bool = true) -> some View {
        Link(destination: destination(row).url) {
            if family == .systemLarge {
                HStack {
                    Text(row.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                    Spacer(minLength: 4)
                    projectLabel(row)
                }
            } else {
                VStack(alignment: fillsRow ? .leading : .trailing, spacing: 2) {
                    Text(row.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                    projectLabel(row)
                }
                .frame(maxWidth: fillsRow ? .infinity : nil, alignment: .leading)
            }
        }
        .foregroundStyle(.primary)
        .privacySensitive()
    }

    /// The project after a dot in the workspace accent, then, where no tier
    /// label sits above the row (Medium), Home's status phrase. A widget's
    /// Small tile shows the tier label itself, and Large's rows are one line.
    @ViewBuilder private func projectLabel(_ row: WidgetChat) -> some View {
        let project = row.project.flatMap { $0.isEmpty ? nil : $0 }
        let phrase = family == .systemMedium && row.section != .earlier ? row.section.phrase : nil
        if project != nil || phrase != nil {
            HStack(spacing: 4) {
                if let project {
                    Circle().fill(accent).frame(width: 6, height: 6)
                    Text(project).font(.caption).foregroundStyle(.secondary).lineLimit(1).privacySensitive()
                }
                if let phrase {
                    Text(project == nil ? phrase : "· \(phrase)").font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
            }
        }
    }

    private var primaryLink: WidgetLink {
        guard family == .systemSmall, entry.content.status == .ready else { return .open }
        if let row = entry.content.rows.first { return destination(row) }
        return entry.routeKey.map(WidgetLink.newChat) ?? .open
    }

    private func destination(_ row: WidgetChat) -> WidgetLink {
        entry.routeKey.map { .chat(row.id, $0) } ?? .open
    }

    private var statusText: String {
        switch entry.content.status {
        case .closed: return tr("Ciaobot is closed")
        case .connecting: return tr("Waiting for connection")
        case .signedOut: return tr("Sign in to see chats")
        case .unavailable, .stale, .ready: return tr("Chat status unavailable")
        }
    }
}

@main
struct CiaobotWidgets: WidgetBundle {
    var body: some Widget { CiaobotChatWidget(); CiaobotTaskWidget(); CiaobotUsageWidget(); QuickActionsWidget() }
}

private struct ActionEntry: TimelineEntry {
    let date = Date()
    let server: WidgetServerChoice?
}

private struct ActionsTimeline: TimelineProvider {
    func placeholder(in context: Context) -> ActionEntry { ActionEntry(server: .thisMac) }
    func getSnapshot(in context: Context, completion: @escaping (ActionEntry) -> Void) {
        completion(context.isPreview ? placeholder(in: context) : ActionEntry(server: WidgetServerShelf.snapshot(serverID: nil)?.quickActionServer))
    }
    func getTimeline(in context: Context, completion: @escaping (Timeline<ActionEntry>) -> Void) {
        getSnapshot(in: context) { entry in
            completion(Timeline(entries: [entry], policy: .after(entry.date.addingTimeInterval(300))))
        }
    }
}

private struct QuickActionsWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: QuickActionsView.kind, provider: ActionsTimeline()) { entry in
            QuickActionsView(server: entry.server)
                .containerBackground(for: .widget) { QuickActionsBackground() }
        }
        .configurationDisplayName("Quick Actions")
        .description("Open a blank chat, start a voice conversation or dictate a draft.")
        .supportedFamilies([.systemSmall])
        .contentMarginsDisabled()
    }
}

private struct CiaobotTaskWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: TaskGlance.kind, intent: WidgetTaskIntent.self, provider: ChatTimeline<WidgetTaskIntent>(taskPreview: true)) { entry in
            let tasks = entry.content.tasks
            TaskGlanceView(tasks, source: entry.source ?? "", message: entry.content.status == .signedOut ? tr("Sign in to see tasks") : tr("Open Ciaobot to see tasks"), workspaceColor: entry.content.color) { id in
                guard tasks != nil, let key = entry.routeKey else { return nil }
                return WidgetLink.tasks(id, key).url
            }
        }.configurationDisplayName("Ciaobot Tasks").description("Review first, then the next task on your board.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}

struct CiaobotChatWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: WidgetSnapshot.kind, intent: WidgetServerIntent.self, provider: ChatTimeline()) { entry in
            ChatWidgetView(entry: entry)
        }
        .configurationDisplayName("Ciaobot Chats")
        .description("What needs you, unread replies, working agents and where you left off.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}
