import AppIntents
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
}

struct ChatsProvider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> ChatsEntry {
        let server = Server(origin: ServerOrigin("https://studio.tailnet.ts.net")!, label: "Studio")
        let chats = [
            ChatSummary(chatID: "a", title: "Draft the Q1 planning note", workspace: "Work", lastActivityAt: "", unread: false, needsInput: true),
            ChatSummary(chatID: "b", title: "Refactor the sync worker", workspace: "Work", lastActivityAt: "", unread: false, needsInput: false),
            ChatSummary(chatID: "c", title: "Summarise this week's inbox", workspace: "Personal", lastActivityAt: "", unread: true, needsInput: false),
        ]
        return ChatsEntry(date: .now, state: .feed(server, ChatTiers.tiered(chats, working: ["b"]), attention: 2, updatedAt: .now, live: true))
    }

    func snapshot(for configuration: ChatsWidgetIntent, in context: Context) async -> ChatsEntry {
        context.isPreview ? placeholder(in: context) : await entry(for: configuration)
    }

    func timeline(for configuration: ChatsWidgetIntent, in context: Context) async -> Timeline<ChatsEntry> {
        Timeline(entries: [await entry(for: configuration)], policy: .after(.now.addingTimeInterval(15 * 60)))
    }

    private func entry(for configuration: ChatsWidgetIntent) async -> ChatsEntry {
        guard let server = configuration.resolvedServer else { return ChatsEntry(date: .now, state: .noServer) }
        let cached = WidgetSnapshot.load(serverID: server.id)
        // Working state comes from the app's live socket; trust it only while fresh.
        let working = cached.flatMap { Date().timeIntervalSince($0.updatedAt) < 10 * 60 ? $0.working : nil } ?? []
        let client = CiaoClient(server: server)
        guard client.isSignedIn else { return ChatsEntry(date: .now, state: .signedOut(server)) }
        do {
            let feed = try await client.chatFeed()
            WidgetSnapshot.store(.init(feed: feed, working: cached?.working ?? [], updatedAt: Date()), serverID: server.id)
            return ChatsEntry(date: .now, state: .feed(server, ChatTiers.tiered(feed.chats, working: working),
                                                       attention: feed.attentionCount, updatedAt: .now, live: true))
        } catch CiaoClientError.signedOut {
            return ChatsEntry(date: .now, state: .signedOut(server))
        } catch {
            guard let cached else { return ChatsEntry(date: .now, state: .unavailable(server)) }
            return ChatsEntry(date: .now, state: .feed(server, ChatTiers.tiered(cached.feed.chats, working: []),
                                                       attention: cached.feed.attentionCount, updatedAt: cached.updatedAt, live: false))
        }
    }
}

struct ChatsWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: WidgetSnapshot.kind, intent: ChatsWidgetIntent.self, provider: ChatsProvider()) { entry in
            ChatsWidgetView(entry: entry)
                .containerBackground(Color("CanvasColor"), for: .widget)
        }
        .configurationDisplayName("Ciaobot Chats")
        .description("What needs you, what's working, and new results.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryRectangular, .accessoryCircular, .accessoryInline])
    }
}

struct ChatsWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: ChatsEntry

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
        case .feed(let server, let rows, _, let updatedAt, let live):
            VStack(alignment: .leading, spacing: family == .systemSmall ? 6 : 8) {
                Header(server: server, updatedAt: updatedAt, live: live, compact: family == .systemSmall)
                if rows.isEmpty {
                    Spacer(minLength: 0)
                    Text("No open chats")
                        .font(.subheadline)
                        .foregroundStyle(Color("MutedInkColor"))
                    Spacer(minLength: 0)
                } else if family == .systemSmall {
                    SmallFocus(server: server, rows: rows)
                } else {
                    let limit = family == .systemLarge ? 7 : 3
                    VStack(alignment: .leading, spacing: family == .systemLarge ? 10 : 7) {
                        ForEach(rows.prefix(limit)) { row in
                            Link(destination: DeepLink.chat(server: server.id, chatID: row.chat.chatID).url) {
                                ChatLine(row: row)
                            }
                        }
                    }
                    Spacer(minLength: 0)
                }
            }
            .widgetURL(rows.first.map { DeepLink.chat(server: server.id, chatID: $0.chat.chatID).url } ?? DeepLink.open.url)
        }
    }

    // MARK: Lock Screen

    private var counts: (needsYou: Int, working: Int, unread: Int) {
        guard case .feed(_, let rows, _, _, _) = entry.state else { return (0, 0, 0) }
        return (rows.filter { $0.tier == .needsYou }.count, rows.filter { $0.tier == .working }.count, rows.filter { $0.tier == .unread }.count)
    }

    @ViewBuilder private var inline: some View {
        switch entry.state {
        case .feed:
            let c = counts
            if c.needsYou > 0 {
                Label("\(c.needsYou) need\(c.needsYou == 1 ? "s" : "") you", systemImage: ChatTier.needsYou.symbol)
            } else if c.working > 0 {
                Label("\(c.working) working", systemImage: ChatTier.working.symbol)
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
        .accessibilityLabel(c.needsYou > 0 ? "\(c.needsYou) chats need you" : c.working > 0 ? "\(c.working) chats working" : "Nothing needs you")
        .widgetURL(DeepLink.open.url)
    }

    @ViewBuilder private var rectangular: some View {
        switch entry.state {
        case .feed(let server, let rows, _, _, _):
            let c = counts
            VStack(alignment: .leading, spacing: 1) {
                Text(c.needsYou > 0 ? "\(c.needsYou) need\(c.needsYou == 1 ? "s" : "") you" : c.working > 0 ? "\(c.working) working" : "All clear")
                    .font(.headline)
                    .widgetAccentable()
                if let top = rows.first(where: { $0.tier != .recent }) {
                    Text(top.chat.title).font(.caption).lineLimit(2)
                } else {
                    Text(server.label).font(.caption).foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .widgetURL(rows.first.map { DeepLink.chat(server: server.id, chatID: $0.chat.chatID).url } ?? DeepLink.open.url)
        case .signedOut:
            Text("Ciaobot signed out").font(.headline)
        default:
            Text("Ciaobot").font(.headline)
        }
    }
}

private struct Header: View {
    let server: Server
    let updatedAt: Date
    let live: Bool
    let compact: Bool

    var body: some View {
        HStack(spacing: 6) {
            Image("Mark")
                .resizable()
                .frame(width: 16, height: 16)
                .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
                .accessibilityHidden(true)
            Text(server.label)
                .font(.caption.weight(.semibold))
                .foregroundStyle(Color("InkColor"))
                .lineLimit(1)
            Spacer(minLength: 4)
            if !live {
                Text(updatedAt, style: .relative)
                    .font(.caption2)
                    .foregroundStyle(Color("WarnColor"))
                    .lineLimit(1)
                    .accessibilityLabel("Last updated")
            } else if !compact {
                Link(destination: DeepLink.newChat(server: server.id).url) {
                    Image(systemName: "square.and.pencil")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Color.accentColor)
                }
                .accessibilityLabel("New chat")
            }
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
            TierLabel(tier: top.tier)
            Text(top.chat.title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Color("InkColor"))
                .lineLimit(3)
            if more > 0 {
                Text("+\(more) more")
                    .font(.caption)
                    .foregroundStyle(Color("MutedInkColor"))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct ChatLine: View {
    let row: TieredChat

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: row.tier.symbol)
                .font(.caption.weight(.semibold))
                .foregroundStyle(color)
                .frame(width: 16)
                .accessibilityHidden(true)
            Text(row.chat.title)
                .font(.subheadline)
                .foregroundStyle(Color("InkColor"))
                .lineLimit(1)
            Spacer(minLength: 4)
            if row.tier != .recent {
                Text(row.tier.label)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(color)
                    .lineLimit(1)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var color: Color {
        switch row.tier {
        case .needsYou: return .accentColor
        case .working: return Color("IndigoColor")
        case .unread: return Color("InkColor")
        case .recent: return Color("MutedInkColor")
        }
    }
}

private struct TierLabel: View {
    let tier: ChatTier

    var body: some View {
        Label(tier.label, systemImage: tier.symbol)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(tier == .needsYou ? Color.accentColor : Color("MutedInkColor"))
            .labelStyle(.titleAndIcon)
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
                    .foregroundStyle(Color.accentColor)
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
