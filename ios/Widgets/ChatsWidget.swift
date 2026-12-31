import AppIntents
import SwiftUI
import WidgetKit

struct ChatsProvider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> ChatsEntry {
        let server = Server(origin: ServerOrigin("https://studio.tailnet.ts.net")!, label: "Studio")
        return ChatsEntry.sample(server: server)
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
        let client = CiaoClient(server: server)
        guard client.isSignedIn else { return ChatsEntry(date: .now, state: .signedOut(server)) }
        do {
            let feed = try await client.chatFeed()
            let snapshot = WidgetSnapshot.applyFeedRefresh(
                feed,
                serverID: server.id,
                expectedWorkingRevision: cached?.workingRevision,
                now: Date()
            )
            return ChatsEntry(date: .now, state: .feed(server, ChatTiers.tiered(feed.chats, working: snapshot.working),
                                                       attention: feed.attentionCount, updatedAt: snapshot.updatedAt, live: true))
        } catch CiaoClientError.signedOut {
            return ChatsEntry(date: .now, state: .signedOut(server))
        } catch {
            guard let cached else { return ChatsEntry(date: .now, state: .unavailable(server)) }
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
                .containerBackground(for: .widget) { Color.primary.opacity(0.035) }
        }
        .configurationDisplayName("Ciaobot Chats")
        .description("What needs you, what's in progress, and where you left off, with each chat's project.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryRectangular, .accessoryCircular, .accessoryInline])
        .disfavoredLocations([.iPhoneWidgetsOnMac], for: [.systemSmall, .systemMedium, .systemLarge])
    }
}

