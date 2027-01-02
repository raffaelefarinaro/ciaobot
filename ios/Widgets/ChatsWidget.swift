import AppIntents
import SwiftUI
import WidgetKit

struct ChatsProvider: AppIntentTimelineProvider {
    private static let reads = MobileWidgetReads<ChatsEntry>()
    func placeholder(in context: Context) -> ChatsEntry {
        let server = Server(origin: ServerOrigin("https://studio.tailnet.ts.net")!, label: "Studio")
        return ChatsEntry.sample(server: server)
    }

    func snapshot(for configuration: ChatsWidgetIntent, in context: Context) async -> ChatsEntry {
        context.isPreview ? placeholder(in: context) : await entry(for: configuration)
    }

    func timeline(for configuration: ChatsWidgetIntent, in context: Context) async -> Timeline<ChatsEntry> {
        let current = await entry(for: configuration)
        var entries = [current]
        var active = false
        if case let .feed(_, rows, _, updatedAt, true) = current.state {
            active = rows.contains { $0.tier == .working }
            entries.append(ChatsEntry(date: updatedAt.addingTimeInterval(MobileWidgetTiming.lifetime),
                                       state: current.state, stale: true))
        }
        return Timeline(entries: entries, policy: .after(MobileWidgetTiming.nextCheck(after: current.date, active: active)))
    }

    private func entry(for configuration: ChatsWidgetIntent) async -> ChatsEntry {
        guard let server = configuration.resolvedServer else { return ChatsEntry(date: .now, state: .noServer) }
        guard let session = SessionVault.session(serverID: server.id) else {
            return ChatsEntry(date: .now, state: .signedOut(server))
        }
        return await Self.reads.read(server: server.id, session: session) {
            await fetch(server: server, session: session)
        }
    }

    private func fetch(server: Server, session: SessionVault.Session) async -> ChatsEntry {
        let directory = WidgetCache.directory(server.id, session: session)
        let cached = WidgetSnapshot.load(serverID: server.id, directory: directory)
        let client = CiaoClient(server: server)
        let signedOut = ChatsEntry(date: .now, state: .signedOut(server))
        do {
            let feed = try await client.chatFeed()
            guard SessionVault.session(serverID: server.id) == session else { return signedOut }
            let snapshot = WidgetSnapshot.applyFeedRefresh(
                feed,
                serverID: server.id,
                expectedWorkingRevision: cached?.workingRevision,
                now: Date(), directory: directory
            )
            return ChatsEntry(date: .now, state: .feed(server, ChatTiers.tiered(feed.chats, working: snapshot.working),
                                                       attention: feed.attentionCount, updatedAt: snapshot.updatedAt, live: true))
        } catch CiaoClientError.signedOut {
            return ChatsEntry(date: .now, state: .signedOut(server))
        } catch {
            guard SessionVault.session(serverID: server.id) == session else { return signedOut }
            guard WidgetCache.canReuse(after: error) else {
                WidgetSnapshot.remove(serverID: server.id, directory: directory)
                return ChatsEntry(date: .now, state: .unavailable(server))
            }
            guard let cached = WidgetSnapshot.load(serverID: server.id, directory: directory) else { return ChatsEntry(date: .now, state: .unavailable(server)) }
            // A cached row cannot establish live activity, especially on Lock
            // Screen widgets that have no room to show the age of the data.
            return ChatsEntry(date: .now, state: .feed(server, ChatTiers.tiered(cached.feed.chats, working: []),
                                                       attention: cached.feed.attentionCount, updatedAt: cached.updatedAt, live: false))
        }
    }
}

struct ChatsWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: WidgetSnapshot.kind, intent: ChatsWidgetIntent.self, provider: ChatsProvider()) { entry in
            ChatsWidgetView(entry: entry)
        }
        .contentMarginsDisabled()
        .configurationDisplayName("Ciaobot Chats")
        .description("What needs you, what's in progress, and where you left off, with each chat's project.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryRectangular, .accessoryCircular, .accessoryInline])
        .disfavoredLocations([.iPhoneWidgetsOnMac], for: [.systemSmall, .systemMedium, .systemLarge])
    }
}

