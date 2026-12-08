#if DEBUG
import SwiftUI
import WidgetKit

/// Debug only (`-CiaobotDebugWidgets YES`): every widget family at its
/// iPhone size on one screen, from sample data, for design checks.
struct WidgetPreviewView: View {
    private let entry = ChatsEntry.sample(server: Server(origin: ServerOrigin("https://mac-mini.example.ts.net")!, label: "Mac mini"))

    private var recentEntry: ChatsEntry {
        guard case .feed(let server, let rows, _, let updatedAt, _) = entry.state else { return entry }
        return ChatsEntry(date: entry.date, state: .feed(
            server, rows.map { TieredChat(chat: $0.chat, tier: .earlier) }, attention: 0, updatedAt: updatedAt, live: true
        ))
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 18) {
                HStack(spacing: 18) {
                    tile(.systemSmall, width: 170, height: 170)
                    tile(.accessoryRectangular, width: 172, height: 76, accessory: true)
                }
                tile(.systemMedium, width: 364, height: 170)
                // Compact large family with a full Recent section, including the tinted mark.
                tile(.systemLarge, width: 292, height: 311, entry: recentEntry)
                    .environment(\.widgetRenderingMode, .accented)
                tile(.systemLarge, width: 364, height: 382)
            }
            .padding(.vertical, 24)
            .frame(maxWidth: .infinity)
        }
        .background(LinearGradient(colors: [Color(hex: "#3B3524"), Color(hex: "#1D2433")], startPoint: .top, endPoint: .bottom).ignoresSafeArea())
    }

    private func tile(_ family: WidgetFamily, width: CGFloat, height: CGFloat, accessory: Bool = false, entry: ChatsEntry? = nil) -> some View {
        ChatsWidgetView(entry: entry ?? self.entry, familyOverride: family)
            .padding(accessory ? 6 : 16)
            .frame(width: width, height: height, alignment: .topLeading)
            .background(accessory ? AnyShapeStyle(.ultraThinMaterial) : AnyShapeStyle(Color("CanvasColor")),
                        in: RoundedRectangle(cornerRadius: accessory ? 14 : 22, style: .continuous))
            .environment(\.colorScheme, accessory ? .dark : .dark)
    }
}
#endif
