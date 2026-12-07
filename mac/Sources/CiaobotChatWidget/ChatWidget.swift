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
        var content = WidgetContent(status: .ready, workspace: "Work", rows: [
            .init(id: "review", title: "Review release notes", section: .needsYou),
            .init(id: "index", title: "Index project files", section: .working),
            .init(id: "roadmap", title: "Roadmap notes", section: .recent),
        ])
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
            GlanceHeader("Chats", source: entry.source ?? "", accent: accent)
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
                            if let count = entry.content.attention { Text("\(count) need you").font(.caption2).foregroundStyle(.secondary) }
                            Spacer(minLength: 3)
                            if let key = entry.routeKey { Link("New chat", destination: WidgetLink.newChat(key).url).font(.caption.weight(.semibold)) }
                        }
                    }
                    .fixedSize(horizontal: false, vertical: true)
                    .layoutPriority(1)
                }
            } else {
                Spacer(minLength: 0)
                Text(statusText).font(.headline)
                Text("Open Ciaobot").font(.caption.weight(.semibold)).foregroundStyle(accent)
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
            heading(row.section)
            Text(row.title).font(.headline).lineLimit(2).privacySensitive()
            projectLabel(row)
            Spacer(minLength: 0)
        } else {
            Text("New chat").font(.headline)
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
                Text("No open chats").foregroundStyle(.secondary)
            }
            Color.clear.frame(height: 0)
        }
        .frame(maxHeight: .infinity, alignment: .topLeading)
    }

    private func mediumRow(_ row: WidgetChat) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: row.section == .needsYou ? "exclamationmark.circle" : row.section == .working ? "clock" : "bubble.left")
                .foregroundStyle(accent).frame(width: 16)
            chatLink(row)
        }
    }

    private var large: some View {
        let rows = entry.content.rows
        return ViewThatFits(in: .vertical) {
            sections(rows[...], showEmpty: true)
                .fixedSize(horizontal: false, vertical: true)
            ForEach(Array(stride(from: rows.count, through: 1, by: -1)), id: \.self) { count in
                sections(rows.prefix(count), showEmpty: false)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Color.clear.frame(height: 0)
        }
        .frame(maxHeight: .infinity, alignment: .topLeading)
    }

    private func sections(_ visibleRows: ArraySlice<WidgetChat>, showEmpty: Bool) -> some View {
        VStack(alignment: .leading, spacing: 9) {
            ForEach(WidgetChat.Section.allCases, id: \.self) { section in
                let rows = visibleRows.filter { $0.section == section }
                if showEmpty || !rows.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        Divider()
                        heading(section)
                        ForEach(rows) { row in
                            chatLink(row)
                        }
                        if rows.isEmpty {
                            Text(section == .working && !entry.content.workingKnown ? "Status unavailable" : "None")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
            }
        }
    }

    private func heading(_ section: WidgetChat.Section) -> some View {
        let label: (String, String)
        switch section {
        case .needsYou: label = ("Needs you", "exclamationmark.circle")
        case .working: label = ("In progress", "clock")
        case .recent: label = ("Recent", "bubble.left")
        }
        return Label(label.0, systemImage: label.1)
            .font(.caption.weight(.semibold))
            .foregroundStyle(section == .needsYou ? accent : Color.secondary)
            .lineLimit(1)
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

    @ViewBuilder private func projectLabel(_ row: WidgetChat) -> some View {
        if let project = row.project, !project.isEmpty {
            HStack(spacing: 4) {
                Circle().fill(accent).frame(width: 6, height: 6)
                Text(project).font(.caption).foregroundStyle(.secondary).lineLimit(1).privacySensitive()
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
        case .closed: return "Ciaobot is closed"
        case .connecting: return "Waiting for connection"
        case .signedOut: return "Sign in to see chats"
        case .unavailable, .stale, .ready: return "Chat status unavailable"
        }
    }
}

@main
struct CiaobotWidgets: WidgetBundle {
    var body: some Widget { CiaobotChatWidget(); CiaobotTaskWidget() }
}

private struct CiaobotTaskWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: TaskGlance.kind, intent: WidgetTaskIntent.self, provider: ChatTimeline<WidgetTaskIntent>(taskPreview: true)) { entry in
            let tasks = entry.content.tasks
            TaskGlanceView(tasks, source: entry.source ?? "", message: entry.content.status == .signedOut ? "Sign in to see tasks" : "Open Ciaobot to see tasks", workspaceColor: entry.content.color) { id in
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
        .description("See which chats need you, what’s in progress, and where you left off.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}
