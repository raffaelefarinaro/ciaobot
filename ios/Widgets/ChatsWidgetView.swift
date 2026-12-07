import SwiftUI
import WidgetKit

struct ChatsEntry: TimelineEntry {
    enum State {
        case noServer
        case signedOut(Server)
        case feed(Server, [TieredChat], attention: Int, updatedAt: Date, live: Bool)
        case unavailable(Server)
    }

    let date: Date
    let state: State

    /// The gallery placeholder, and the app's Debug widget preview.
    static func sample(server: Server, now: Date = .now) -> ChatsEntry {
        func ago(_ minutes: Double) -> String { ISO8601DateFormatter().string(from: now.addingTimeInterval(-minutes * 60)) }
        let chats = [
            ChatSummary(chatID: "a", title: "Approve the Q1 planning note", workspace: "Work", lastActivityAt: ago(4), unread: false, needsInput: true, project: "Planning", workspaceColor: "amber"),
            ChatSummary(chatID: "b", title: "Weekly sales report", workspace: "Work", lastActivityAt: ago(1), unread: false, needsInput: false, project: "Reports", workspaceColor: "amber"),
            ChatSummary(chatID: "c", title: "Summarise this week's inbox", workspace: "Personal", lastActivityAt: ago(52), unread: true, needsInput: false, project: "Inbox", workspaceColor: "cyan"),
            ChatSummary(chatID: "d", title: "Daily Turkish practice - Nov 13", workspace: "Personal", lastActivityAt: ago(60 * 9), unread: false, needsInput: false, project: "Turkish", workspaceColor: "cyan"),
            ChatSummary(chatID: "e", title: "Daily Turkish practice - Nov 12", workspace: "Personal", lastActivityAt: ago(60 * 33), unread: false, needsInput: false, project: "Turkish", workspaceColor: "cyan"),
            ChatSummary(chatID: "f", title: "Draft the launch email", workspace: "Work", lastActivityAt: ago(60 * 50), unread: false, needsInput: false, project: "Launch", workspaceColor: "amber"),
            ChatSummary(chatID: "g", title: "Daily Turkish practice - Nov 11", workspace: "Personal", lastActivityAt: ago(60 * 57), unread: false, needsInput: false, project: "Turkish", workspaceColor: "cyan"),
            ChatSummary(chatID: "h", title: "Book the Lisbon flights", workspace: "Personal", lastActivityAt: ago(60 * 80), unread: false, needsInput: false, project: "Travel", workspaceColor: "cyan"),
        ]
        return ChatsEntry(date: now, state: .feed(server, ChatTiers.tiered(chats, working: ["b"]), attention: 2, updatedAt: now, live: true))
    }
}

/// Home Screen and Lock Screen chats. Every row names its chat, its project
/// (with the workspace's colour as a dot) and how long ago it moved, so a
/// run of same-titled chats - a daily practice, a weekly report - still
/// reads as distinct lines.
struct ChatsWidgetView: View {
    @Environment(\.widgetFamily) private var environmentFamily
    @Environment(\.colorScheme) private var scheme
    let entry: ChatsEntry
    /// The app's Debug preview draws every family on one screen.
    var familyOverride: WidgetFamily?

    private var family: WidgetFamily { familyOverride ?? environmentFamily }

    var body: some View {
        switch family {
        case .accessoryInline: inline
        case .accessoryCircular: circular
        case .accessoryRectangular: rectangular
        default: home
        }
    }

    // MARK: Home Screen

    @ViewBuilder private var home: some View {
        switch entry.state {
        case .noServer:
            Message(symbol: "qrcode.viewfinder", title: "Add a server", detail: "Open Ciaobot to connect.", url: DeepLink.addServer.url)
        case .signedOut(let server):
            Message(symbol: "person.crop.circle.badge.exclamationmark", title: "Signed out", detail: "Sign in to \(server.label) in Ciaobot.", url: DeepLink.open.url)
        case .unavailable(let server):
            Message(symbol: "wifi.exclamationmark", title: "Can't reach \(server.label)", detail: "Chats show here when it's back.", url: DeepLink.open.url)
        case .feed(let server, let rows, let attention, let updatedAt, let live):
            VStack(alignment: .leading, spacing: 0) {
                GlanceHeader("Chats", source: server.label, accent: WorkspaceAccent.color(rows.first?.chat.workspaceColor, scheme: scheme))
                    .padding(.bottom, family == .systemLarge ? 12 : 8)
                    .layoutPriority(1)
                if rows.isEmpty {
                    Spacer(minLength: 0)
                    Text("No open chats")
                        .font(.subheadline)
                        .foregroundStyle(Color("MutedInkColor"))
                    Spacer(minLength: 0)
                } else {
                    switch family {
                    case .systemSmall:
                        SmallFocus(server: server, rows: rows)
                        Spacer(minLength: 0)
                    case .systemLarge:
                        Sections(server: server, rows: rows)
                            .frame(maxHeight: .infinity, alignment: .topLeading)
                    default:
                        ViewThatFits(in: .vertical) {
                            Rows(server: server, rows: Array(rows.prefix(2)), labelsTier: true)
                                .fixedSize(horizontal: false, vertical: true)
                            Rows(server: server, rows: Array(rows.prefix(1)), labelsTier: true)
                                .fixedSize(horizontal: false, vertical: true)
                            Color.clear.frame(height: 0)
                        }
                        .frame(maxHeight: .infinity, alignment: .topLeading)
                    }
                }
                if family != .systemSmall {
                    VStack(spacing: 0) {
                        Divider().padding(.vertical, 3)
                        HStack {
                            if !live { Text(updatedAt, style: .relative).accessibilityLabel("Last updated") }
                            else { Text("\(attention) need you") }
                            Spacer(minLength: 3)
                            Link("New chat", destination: DeepLink.newChat(server: server.id).url)
                                .font(.caption.weight(.semibold)).foregroundStyle(.primary)
                        }.font(.caption2).foregroundStyle(.secondary)
                    }
                    .fixedSize(horizontal: false, vertical: true)
                    .layoutPriority(1)
                } else if !live { Text(updatedAt, style: .relative).font(.caption2).foregroundStyle(.secondary) }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .widgetURL(rows.first.map { DeepLink.chat(server: server.id, chatID: $0.chat.chatID).url } ?? DeepLink.open.url)
        }
    }

    // MARK: Lock Screen

    private var counts: (needsYou: Int, working: Int) {
        guard case .feed(_, let rows, _, _, _) = entry.state else { return (0, 0) }
        return (rows.filter { $0.tier == .needsYou }.count, rows.filter { $0.tier == .working }.count)
    }

    @ViewBuilder private var inline: some View {
        switch entry.state {
        case .feed:
            let c = counts
            if c.needsYou > 0 {
                Label("\(c.needsYou) need\(c.needsYou == 1 ? "s" : "") you", systemImage: ChatTier.needsYou.symbol)
            } else if c.working > 0 {
                Label("\(c.working) in progress", systemImage: ChatTier.working.symbol)
            } else {
                Label("Ciaobot: all clear", systemImage: "checkmark.circle")
            }
        case .signedOut: Label("Ciaobot: signed out", systemImage: "person.crop.circle.badge.exclamationmark")
        default: Label("Ciaobot", systemImage: "bubble.left")
        }
    }

    @ViewBuilder private var circular: some View {
        let c = counts
        ZStack {
            AccessoryWidgetBackground()
            VStack(spacing: 1) {
                Image(systemName: c.needsYou > 0 ? ChatTier.needsYou.symbol : c.working > 0 ? ChatTier.working.symbol : "checkmark")
                    .font(.system(size: 14, weight: .semibold))
                if c.needsYou + c.working > 0 {
                    Text("\(c.needsYou > 0 ? c.needsYou : c.working)")
                        .font(.system(.title3, design: .rounded).weight(.bold))
                        .widgetAccentable()
                }
            }
        }
        .accessibilityLabel(c.needsYou > 0 ? "\(c.needsYou) chats need you" : c.working > 0 ? "\(c.working) chats in progress" : "Nothing needs you")
        .widgetURL(DeepLink.open.url)
    }

    @ViewBuilder private var rectangular: some View {
        switch entry.state {
        case .feed(let server, let rows, _, _, _):
            let c = counts
            let top = rows.first(where: { $0.tier != .recent }) ?? rows.first
            VStack(alignment: .leading, spacing: 0) {
                Text(c.needsYou > 0 ? "\(c.needsYou) need\(c.needsYou == 1 ? "s" : "") you" : c.working > 0 ? "\(c.working) in progress" : "All clear")
                    .font(.headline)
                    .widgetAccentable()
                if let top {
                    Text(top.chat.title).font(.caption).lineLimit(1)
                    Text(top.chat.project ?? server.label).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                } else {
                    Text(server.label).font(.caption).foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .widgetURL(top.map { DeepLink.chat(server: server.id, chatID: $0.chat.chatID).url } ?? DeepLink.open.url)
        case .signedOut:
            Text("Ciaobot signed out").font(.headline)
        default:
            Text("Ciaobot").font(.headline)
        }
    }
}

// MARK: - Pieces

/// Large: the Mac widget's sections - Needs you, In progress, Recent - each
/// only when it has something, sharing a budget of rows.
private struct Sections: View {
    let server: Server
    let rows: [TieredChat]

    var body: some View {
        let groups: [(title: String, tier: ChatTier, rows: [TieredChat])] = [
            ("Needs you", .needsYou, rows.filter { $0.tier == .needsYou }),
            ("In progress", .working, rows.filter { $0.tier == .working }),
            ("Recent", .recent, rows.filter { $0.tier == .unread || $0.tier == .recent }),
        ].filter { !$0.rows.isEmpty }
        let maxRows = min(rows.count, 8 - groups.count)
        ViewThatFits(in: .vertical) {
            ForEach(Array(stride(from: maxRows, through: 1, by: -1)), id: \.self) { budget in
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(allotted(groups, budget: budget), id: \.tier) { group in
                        VStack(alignment: .leading, spacing: 8) {
                            Text(group.title)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(group.tier == .needsYou ? Color("AccentColor") : Color("MutedInkColor"))
                                .accessibilityAddTraits(.isHeader)
                            Rows(server: server, rows: group.rows, labelsTier: false)
                        }
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
            }
            Color.clear.frame(height: 0)
        }
    }

    /// Every section keeps at least one row; the rest go in order.
    private func allotted(_ groups: [(title: String, tier: ChatTier, rows: [TieredChat])], budget: Int) -> [(title: String, tier: ChatTier, rows: [TieredChat])] {
        let visible = groups.prefix(budget)
        var left = budget - visible.count
        return visible.map { group in
            let extra = min(group.rows.count - 1, left)
            left -= extra
            return (group.title, group.tier, Array(group.rows.prefix(1 + extra)))
        }
    }
}

private struct Rows: View {
    let server: Server
    let rows: [TieredChat]
    /// Medium has no section headings, so a row says its tier itself.
    let labelsTier: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: labelsTier ? 7 : 9) {
            ForEach(rows) { row in
                Link(destination: DeepLink.chat(server: server.id, chatID: row.chat.chatID).url) {
                    ChatRow(row: row, labelsTier: labelsTier)
                }
            }
        }
    }
}

private struct ChatRow: View {
    @Environment(\.colorScheme) private var scheme
    let row: TieredChat
    let labelsTier: Bool

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 9) {
            Image(systemName: row.tier.symbol)
                .font(.system(size: row.tier == .unread ? 7 : 13, weight: .semibold))
                .foregroundStyle(row.tier.color)
                .frame(width: 16)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(row.chat.title)
                        .font(.subheadline.weight(row.tier == .recent ? .regular : .semibold))
                        .foregroundStyle(Color("InkColor"))
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    trailing
                }
                ProjectLine(chat: row.chat)
            }
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var trailing: some View {
        if labelsTier, row.tier == .needsYou || row.tier == .working {
            Text(row.tier.label)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(row.tier.color)
                .lineLimit(1)
        } else if let date = row.chat.lastActivity {
            Text(RelativeTime.short(date))
                .font(.caption2.monospacedDigit())
                .foregroundStyle(Color("MutedInkColor"))
                .lineLimit(1)
        }
    }
}

/// The chat's project, after a dot in its workspace's colour. Falls back to
/// the workspace name on engines that don't send projects yet.
private struct ProjectLine: View {
    @Environment(\.colorScheme) private var scheme
    let chat: ChatSummary

    var body: some View {
        let name = chat.project ?? (chat.workspace.isEmpty ? nil : chat.workspace)
        if let name {
            HStack(spacing: 5) {
                Circle()
                    .fill(WorkspaceAccent.color(chat.workspaceColor, scheme: scheme))
                    .frame(width: 6, height: 6)
                    .accessibilityHidden(true)
                Text(name)
                    .font(.caption)
                    .foregroundStyle(Color("MutedInkColor"))
                    .lineLimit(1)
            }
            .accessibilityLabel("Project \(name)")
        }
    }
}

private struct SmallFocus: View {
    let server: Server
    let rows: [TieredChat]

    var body: some View {
        let top = rows[0]
        let more = rows.dropFirst().filter { $0.tier == .needsYou || $0.tier == .working }.count
        VStack(alignment: .leading, spacing: 4) {
            Spacer(minLength: 0)
            Label(top.tier.label, systemImage: top.tier.symbol)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(top.tier.color)
            Text(top.chat.title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Color("InkColor"))
                .lineLimit(3)
            ProjectLine(chat: top.chat)
            if more > 0 {
                Text("+\(more) more")
                    .font(.caption2)
                    .foregroundStyle(Color("MutedInkColor"))
                    .padding(.top, 1)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct Message: View {
    let symbol: String
    let title: String
    let detail: String
    let url: URL

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Image("Mark")
                    .resizable()
                    .frame(width: 20, height: 20)
                    .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                    .accessibilityHidden(true)
                Spacer(minLength: 0)
                Image(systemName: symbol)
                    .font(.subheadline)
                    .foregroundStyle(Color("AccentColor"))
                    .accessibilityHidden(true)
            }
            Spacer(minLength: 0)
            Text(title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Color("InkColor"))
            Text(detail)
                .font(.caption)
                .foregroundStyle(Color("MutedInkColor"))
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .widgetURL(url)
    }
}

extension ChatTier {
    var color: Color {
        switch self {
        case .needsYou: return Color("AccentColor")
        case .working: return Color("IndigoInkColor")
        case .unread: return Color("AccentColor")
        case .recent: return Color("MutedInkColor")
        }
    }
}

/// "now", "5m", "3h", "2d", then a short date: compact enough for a trailing
/// column, refreshed with every timeline.
enum RelativeTime {
    static func short(_ date: Date, now: Date = .now) -> String {
        let seconds = max(0, now.timeIntervalSince(date))
        switch seconds {
        case ..<60: return "now"
        case ..<3600: return "\(Int(seconds / 60))m"
        case ..<86_400: return "\(Int(seconds / 3600))h"
        case ..<(7 * 86_400): return "\(Int(seconds / 86_400))d"
        default: return date.formatted(.dateTime.month(.abbreviated).day())
        }
    }
}
