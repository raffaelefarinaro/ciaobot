import AppKit
import CiaobotWidgetData
import SwiftUI
import WidgetKit

private struct ChatEntry: TimelineEntry {
    var date: Date
    var content: WidgetContent
    var routeKey: UUID? = nil
}

private struct ChatTimeline: TimelineProvider {
    func placeholder(in context: Context) -> ChatEntry {
        var entry = sample()
        entry.routeKey = nil
        return entry
    }

    func getSnapshot(in context: Context, completion: @escaping (ChatEntry) -> Void) {
        completion(context.isPreview ? sample() : current(at: .now).entry)
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<ChatEntry>) -> Void) {
        let now = Date.now
        let (entry, expiry) = current(at: now)
        let entries = [entry] + (expiry.map { [ChatEntry(date: $0, content: .init(status: .stale))] } ?? [])
        // Data changes use explicit reloads from the app. This is a fallback
        // for delayed/missed reloads and for expiration after an unclean exit.
        completion(Timeline(entries: entries, policy: .after(now.addingTimeInterval(5 * 60))))
    }

    private func current(at now: Date) -> (entry: ChatEntry, expiry: Date?) {
        guard let file = WidgetSnapshot.file(),
              let data = try? Data(contentsOf: file),
              let snapshot = try? JSONDecoder().decode(WidgetSnapshot.self, from: data) else {
            return (ChatEntry(date: now, content: .init(status: .stale)), nil)
        }
        let content = snapshot.visibleContent(at: .now)
        let current = ChatEntry(date: now, content: content, routeKey: snapshot.routeKey)
        guard content.status != .closed, content.status != .stale else { return (current, nil) }
        return (current, snapshot.expiresAt)
    }

    private func sample() -> ChatEntry {
        ChatEntry(date: .now, content: .init(status: .ready, workspace: "Work", rows: [
            .init(id: "review", title: "Review release notes", section: .needsYou),
            .init(id: "index", title: "Index project files", section: .working),
            .init(id: "roadmap", title: "Roadmap notes", section: .recent),
        ]), routeKey: UUID())
    }
}

private struct ChatWidgetView: View {
    @Environment(\.widgetFamily) private var family
    @Environment(\.widgetRenderingMode) private var rendering
    @Environment(\.colorScheme) private var colorScheme
    let entry: ChatEntry

    private static let brand: NSImage? = Bundle.main.url(forResource: "mark_template", withExtension: "png")
        .flatMap { NSImage(contentsOf: $0) }
    // The dark/light --accent pairs from web/src/styles/app.css.
    private static let workspaceAccents: [String: (dark: UInt32, light: UInt32)] = [
        "amber": (0xfb923c, 0xc2410c), "pink": (0xff4d6d, 0xd81b60),
        "cyan": (0x38bdf8, 0x0369a1), "emerald": (0x34d399, 0x047857),
        "violet": (0xa78bfa, 0x7c3aed), "blue": (0x60a5fa, 0x1d4ed8),
        "teal": (0x2dd4bf, 0x0f766e), "lime": (0xa3e635, 0x4d7c0f),
        "fuchsia": (0xe879f9, 0xa21caf),
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            header
            if entry.content.status == .ready {
                switch family {
                case .systemSmall: small
                case .systemMedium: medium
                default: large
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
            if colorScheme == .dark {
                Color(red: 0.126, green: 0.129, blue: 0.215)
            } else {
                Color(nsColor: .windowBackgroundColor)
            }
        }
    }

    private var accent: Color {
        guard rendering == .fullColor else { return .primary }
        let palette = Self.workspaceAccents[entry.content.color ?? ""] ?? (0xfb923c, 0xc2410c)
        let value = colorScheme == .dark ? palette.dark : palette.light
        return Color(red: Double((value >> 16) & 255) / 255,
                     green: Double((value >> 8) & 255) / 255,
                     blue: Double(value & 255) / 255)
    }

    private var header: some View {
        HStack(spacing: 6) {
            if let mark = Self.brand {
                Image(nsImage: mark)
                    .renderingMode(.template)
                    .resizable()
                    .scaledToFit()
                    .frame(width: 22, height: 22)
                    .foregroundStyle(accent)
                    .accessibilityLabel("Ciaobot")
            }
            if let workspace = entry.content.workspace {
                Text(workspace).font(.caption).foregroundStyle(.secondary).lineLimit(1).privacySensitive()
            }
            Spacer(minLength: 0)
            if family != .systemSmall, entry.content.status == .ready, let key = entry.routeKey {
                Link(destination: WidgetLink.newChat(key).url) {
                    Label("New chat", systemImage: "plus").font(.caption.weight(.semibold))
                }
                .foregroundStyle(accent)
            }
        }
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
        VStack(alignment: .leading, spacing: 7) {
            HStack(alignment: .top, spacing: 8) {
                mediumColumn(.needsYou, empty: "Nothing waiting")
                mediumColumn(.working, empty: entry.content.workingKnown ? "No chats running" : "Status unavailable")
            }
            Divider()
            HStack {
                heading(.recent)
                Spacer(minLength: 4)
                if let row = rows(.recent).first {
                    chatLink(row)
                } else {
                    Text("No recent chats").font(.caption).foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 0)
        }
    }

    private var large: some View {
        VStack(alignment: .leading, spacing: 9) {
            ForEach(WidgetChat.Section.allCases, id: \.self) { section in
                VStack(alignment: .leading, spacing: 6) {
                    Divider()
                    heading(section)
                    ForEach(rows(section)) { row in
                        chatLink(row)
                    }
                    if rows(section).isEmpty {
                        Text(section == .working && !entry.content.workingKnown ? "Status unavailable" : "None")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
            Spacer(minLength: 0)
        }
    }

    private func mediumColumn(_ section: WidgetChat.Section, empty: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            heading(section)
            if let row = rows(section).first {
                chatLink(row, fillsRow: false)
            } else {
                Text(empty).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func rows(_ section: WidgetChat.Section) -> [WidgetChat] {
        entry.content.rows.filter { $0.section == section }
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
            Text(project).font(.caption).foregroundStyle(.secondary).lineLimit(1).privacySensitive()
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
struct CiaobotChatWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: WidgetSnapshot.kind, provider: ChatTimeline()) { entry in
            ChatWidgetView(entry: entry)
        }
        .configurationDisplayName("Ciaobot Chats")
        .description("See which chats need you, what’s in progress, and where you left off.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}
