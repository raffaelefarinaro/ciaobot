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
            ChatSummary(chatID: "a", title: tr("Approve the Q1 planning note"), workspace: tr("Work"), lastActivityAt: ago(4), unread: false, needsInput: true, project: tr("Planning"), workspaceColor: "amber"),
            ChatSummary(chatID: "b", title: tr("Weekly sales report"), workspace: tr("Work"), lastActivityAt: ago(1), unread: false, needsInput: false, project: tr("Reports"), workspaceColor: "amber"),
            ChatSummary(chatID: "c", title: tr("Summarise this week's inbox"), workspace: tr("Personal"), lastActivityAt: ago(52), unread: true, needsInput: false, project: tr("Inbox"), workspaceColor: "cyan"),
            ChatSummary(chatID: "d", title: tr("Daily Turkish practice") + " - 13", workspace: tr("Personal"), lastActivityAt: ago(60 * 9), unread: false, needsInput: false, project: tr("Turkish"), workspaceColor: "cyan"),
            ChatSummary(chatID: "e", title: tr("Daily Turkish practice") + " - 12", workspace: tr("Personal"), lastActivityAt: ago(60 * 33), unread: false, needsInput: false, project: tr("Turkish"), workspaceColor: "cyan"),
            ChatSummary(chatID: "f", title: tr("Draft the launch email"), workspace: tr("Work"), lastActivityAt: ago(60 * 50), unread: false, needsInput: false, project: tr("Launch"), workspaceColor: "amber"),
            ChatSummary(chatID: "g", title: tr("Daily Turkish practice") + " - 11", workspace: tr("Personal"), lastActivityAt: ago(60 * 57), unread: false, needsInput: false, project: tr("Turkish"), workspaceColor: "cyan"),
            ChatSummary(chatID: "h", title: tr("Book the Lisbon flights"), workspace: tr("Personal"), lastActivityAt: ago(60 * 80), unread: false, needsInput: false, project: tr("Travel"), workspaceColor: "cyan"),
        ]
        return ChatsEntry(date: now, state: .feed(server, ChatTiers.tiered(chats, working: ["b"]), attention: 2, updatedAt: now, live: true))
    }
}

/// Home Screen and Lock Screen chats, in the app's own tiers, words and
/// glyphs: needs you, unread, working, earlier, each with the mark the sidebar
/// and Home draw (a still frame of the working grid, since a widget can't
/// animate).
struct ChatsWidgetView: View {
    @Environment(\.widgetFamily) private var environmentFamily
    @Environment(\.widgetRenderingMode) private var rendering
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
            Message(symbol: "qrcode.viewfinder", title: tr("Add a server"), detail: tr("Open Ciaobot to connect."), url: DeepLink.addServer.url)
        case .signedOut(let server):
            Message(symbol: "person.crop.circle.badge.exclamationmark", title: tr("Signed out"), detail: tr("Sign in to {server} in Ciaobot.", ["server": server.label]), url: DeepLink.open.url)
        case .unavailable(let server):
            Message(symbol: "wifi.exclamationmark", title: tr("Can't reach {server}", ["server": server.label]), detail: tr("Chats show here when it's back."), url: DeepLink.open.url)
        case .feed(let server, let rows, let attention, let updatedAt, let live):
            VStack(alignment: .leading, spacing: 0) {
                GlanceHeader(tr("Chats"), source: server.label, accent: WorkspaceAccent.color(rows.first?.chat.workspaceColor, scheme: scheme))
                    .padding(.bottom, family == .systemLarge ? 12 : 8)
                if rows.isEmpty {
                    Spacer(minLength: 0)
                    Text(tr("No open chats"))
                        .font(.subheadline)
                        .foregroundStyle(Color("MutedInkColor"))
                    Spacer(minLength: 0)
                } else {
                    switch family {
                    case .systemSmall: SmallFocus(server: server, rows: rows, live: live, updatedAt: updatedAt)
                    case .systemLarge: Sections(server: server, rows: rows)
                    default:
                        Rows(server: server, rows: Array(rows.prefix(2)), labelsTier: true)
                    }
                    Spacer(minLength: 0)
                }
                if family != .systemSmall {
                    Divider().padding(.vertical, 3)
                    HStack {
                        if !live { Text(updatedAt, style: .relative).environment(\.locale, NativeLanguage.locale).accessibilityLabel(tr("Last updated")) }
                        else { Text(ChatGlanceWords.attention(attention)).lineLimit(1).minimumScaleFactor(0.8) }
                        Spacer(minLength: 3)
                        Link(tr("New chat"), destination: DeepLink.newChat(server: server.id).url)
                            .font(.caption.weight(.semibold)).foregroundStyle(.primary)
                    }.font(.caption2).foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .widgetURL(rows.first.map { DeepLink.chat(server: server.id, chatID: $0.chat.chatID).url } ?? DeepLink.open.url)
        }
    }

    // MARK: Lock Screen

    /// Accessory families draw SF Symbols: Home Screen glyphs are shapes, and
    /// the Lock Screen's inline line can only carry a symbol.
    private var counts: (needsYou: Int, unread: Int, working: Int) {
        guard case .feed(_, let rows, _, _, _) = entry.state else { return (0, 0, 0) }
        return (rows.filter { $0.tier == .needsYou }.count, rows.filter { $0.tier == .unread }.count,
                rows.filter { $0.tier == .working }.count)
    }

    /// A Lock Screen line cannot hold Home's full sentence, so the count keeps
    /// its words and drops the rest: "2 need you", "1 working".
    private var accessoryWords: String {
        let c = counts
        if c.needsYou + c.unread > 0 { return tr("{n} need you", ["n": c.needsYou + c.unread]) }
        if c.working > 0 { return tr("{n} working", ["n": c.working]) }
        return tr("All clear")
    }

    /// The full sentence, for assistive technology.
    private var accessorySentence: String {
        let c = counts
        if c.needsYou + c.unread > 0 { return ChatGlanceWords.attention(c.needsYou + c.unread) }
        if c.working > 0 { return ChatGlanceWords.working(c.working) }
        return tr("Nothing needs you")
    }

    @ViewBuilder private var inline: some View {
        switch entry.state {
        case .feed:
            let c = counts
            if c.needsYou + c.unread > 0 {
                Label(accessoryWords, systemImage: c.needsYou > 0 ? ChatGlanceStatus.needsYou.systemImage : ChatGlanceStatus.unread.systemImage)
            } else if c.working > 0 {
                Label(accessoryWords, systemImage: ChatGlanceStatus.working.systemImage)
            } else {
                Label(tr("Ciaobot: all clear"), systemImage: "checkmark.circle")
            }
        case .signedOut: Label(tr("Ciaobot: signed out"), systemImage: "person.crop.circle.badge.exclamationmark")
        default: Label("Ciaobot", systemImage: "bubble.left")
        }
    }

    @ViewBuilder private var circular: some View {
        let c = counts
        let status: ChatGlanceStatus? = c.needsYou > 0 ? .needsYou : c.unread > 0 ? .unread : c.working > 0 ? .working : nil
        ZStack {
            AccessoryWidgetBackground()
            VStack(spacing: 1) {
                Image(systemName: status?.systemImage ?? "checkmark")
                    .font(.system(size: 14, weight: .semibold))
                if let status {
                    Text("\(status == .needsYou ? c.needsYou : status == .unread ? c.unread : c.working)")
                        .font(.system(.title3, design: .rounded).weight(.bold))
                        .widgetAccentable()
                }
            }
        }
        .accessibilityLabel(accessorySentence)
        .widgetURL(DeepLink.open.url)
    }

    @ViewBuilder private var rectangular: some View {
        switch entry.state {
        case .feed(let server, let rows, _, _, _):
            let top = rows.first(where: { $0.tier != .earlier }) ?? rows.first
            VStack(alignment: .leading, spacing: 0) {
                Text(accessoryWords)
                    .font(.headline)
                    .widgetAccentable()
                    .accessibilityLabel(accessorySentence)
                if let top {
                    Text(top.chat.title).font(.caption).lineLimit(1)
                    Text(top.chat.project ?? server.label)
                        .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                } else {
                    Text(server.label).font(.caption).foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .widgetURL(top.map { DeepLink.chat(server: server.id, chatID: $0.chat.chatID).url } ?? DeepLink.open.url)
        case .signedOut:
            Text(tr("Ciaobot signed out")).font(.headline)
        default:
            Text("Ciaobot").font(.headline)
        }
    }
}

// MARK: - Pieces

/// Large: Home's tiers - needs you, unread, working, earlier - each label with
/// its hairline and its glyph, only where there is something. Like the Mac
/// widget, it keeps as many whole rows as fit and drops the rest from the end,
/// so the footer is never covered.
private struct Sections: View {
    let server: Server
    let rows: [TieredChat]

    var body: some View {
        ViewThatFits(in: .vertical) {
            ForEach(Array(stride(from: rows.count, through: 1, by: -1)), id: \.self) { count in
                layout(Array(rows.prefix(count)))
                    .fixedSize(horizontal: false, vertical: true)
            }
            Color.clear.frame(height: 0)
        }
        .frame(maxHeight: .infinity, alignment: .topLeading)
    }

    private func layout(_ visibleRows: [TieredChat]) -> some View {
        let groups = ChatGlanceStatus.allCases.map { status in
            (status: status, rows: visibleRows.filter { $0.tier == status })
        }.filter { !$0.rows.isEmpty }
        return VStack(alignment: .leading, spacing: 12) {
            ForEach(Array(groups.enumerated()), id: \.offset) { _, group in
                VStack(alignment: .leading, spacing: 6) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(group.status.heading)
                            .font(.caption.monospaced())
                            .foregroundStyle(Color("MutedInkColor"))
                            .lineLimit(1)
                            .accessibilityAddTraits(.isHeader)
                        Divider()
                    }
                    Rows(server: server, rows: group.rows, labelsTier: false)
                }
            }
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
    @Environment(\.widgetRenderingMode) private var rendering
    @Environment(\.colorScheme) private var scheme
    let row: TieredChat
    let labelsTier: Bool

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 9) {
            ChatStatusGlyph(row.tier)
                .foregroundStyle(rendering == .fullColor ? WorkspaceAccent.color(row.chat.workspaceColor, scheme: scheme) : Color.primary)
                .frame(width: 16)
                .accessibilityLabel(row.tier.glyphName ?? "")
            VStack(alignment: .leading, spacing: 1) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(row.chat.title)
                        .font(.subheadline.weight(row.tier == .earlier ? .regular : .semibold))
                        .foregroundStyle(Color("InkColor"))
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    trailing
                }
                ProjectLine(chat: row.chat, phrase: labelsTier && row.tier != .earlier ? row.tier.phrase : nil)
            }
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var trailing: some View {
        if let date = row.chat.lastActivity {
            Text(RelativeTime.short(date))
                .font(.caption2.monospacedDigit())
                .foregroundStyle(Color("MutedInkColor"))
                .lineLimit(1)
        }
    }
}

/// The chat's project, after a dot in its workspace's colour, then, where no
/// tier label sits above the row, Home's status phrase. Falls back to the
/// workspace name on engines that don't send projects yet.
private struct ProjectLine: View {
    @Environment(\.colorScheme) private var scheme
    let chat: ChatSummary
    let phrase: String?

    var body: some View {
        let name = chat.project ?? (chat.workspace.isEmpty ? nil : chat.workspace)
        if name != nil || phrase != nil {
            HStack(spacing: 5) {
                if let name {
                    Circle()
                        .fill(WorkspaceAccent.color(chat.workspaceColor, scheme: scheme))
                        .frame(width: 6, height: 6)
                        .accessibilityHidden(true)
                    Text(name)
                        .font(.caption)
                        .foregroundStyle(Color("MutedInkColor"))
                        .lineLimit(1)
                }
                if let phrase {
                    Text(name == nil ? phrase : "· \(phrase)")
                        .font(.caption)
                        .foregroundStyle(Color("MutedInkColor"))
                        .lineLimit(1)
                }
            }
            .accessibilityLabel([name.map { tr("Project {name}", ["name": $0]) }, phrase].compactMap { $0 }.joined(separator: ", "))
        }
    }
}

/// Small: the first chat under its tier, Home's way - the tier's glyph and
/// word, the title, then the project and the status phrase.
private struct SmallFocus: View {
    @Environment(\.widgetRenderingMode) private var rendering
    @Environment(\.colorScheme) private var scheme
    let server: Server
    let rows: [TieredChat]
    let live: Bool
    let updatedAt: Date

    var body: some View {
        let top = rows[0]
        let more = rows.dropFirst().filter { $0.tier == .needsYou || $0.tier == .unread || $0.tier == .working }.count
        VStack(alignment: .leading, spacing: 4) {
            Spacer(minLength: 0)
            if let name = top.tier.glyphName {
                HStack(spacing: 6) {
                    ChatStatusGlyph(top.tier)
                        .foregroundStyle(rendering == .fullColor ? WorkspaceAccent.color(top.chat.workspaceColor, scheme: scheme) : Color.primary)
                        .accessibilityLabel(name)
                    Text(top.tier.heading)
                        .font(.caption.monospaced())
                        .foregroundStyle(top.tier == .needsYou ? Color("AccentColor") : Color("MutedInkColor"))
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                }
            }
            Text(top.chat.title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Color("InkColor"))
                .lineLimit(3)
            ProjectLine(chat: top.chat, phrase: nil)
            if more > 0 {
                Text(tr("+{n} more", ["n": more]))
                    .font(.caption2)
                    .foregroundStyle(Color("MutedInkColor"))
                    .padding(.top, 1)
            } else if !live {
                Text(updatedAt, style: .relative).environment(\.locale, NativeLanguage.locale)
                    .font(.caption2)
                    .foregroundStyle(Color("MutedInkColor"))
                    .accessibilityLabel(tr("Last updated"))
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

/// "now", "5m", "3h", "2d", then a short date: compact enough for a trailing
/// column, refreshed with every timeline.
enum RelativeTime {
    static func short(_ date: Date, now: Date = .now) -> String {
        let seconds = max(0, now.timeIntervalSince(date))
        switch seconds {
        case ..<60: return tr("now")
        case ..<3600: return tr("{n}m", ["n": Int(seconds / 60)])
        case ..<86_400: return tr("{n}h", ["n": Int(seconds / 3600)])
        case ..<(7 * 86_400): return tr("{n}d", ["n": Int(seconds / 86_400)])
        default: return date.formatted(.dateTime.month(.abbreviated).day().locale(NativeLanguage.locale))
        }
    }
}
