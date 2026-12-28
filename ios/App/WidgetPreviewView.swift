#if DEBUG
import SwiftUI
import WidgetKit

/// Debug only (`-CiaobotDebugWidgets YES`): every widget family at its
/// iPhone size on one screen, from sample data, for design checks.
struct WidgetPreviewView: View {
    private let entry = ChatsEntry.sample(server: Server(origin: ServerOrigin("https://mac-mini.example.ts.net")!, label: "Mac mini"))

    var body: some View {
        ScrollView {
            VStack(spacing: 18) {
                if UserDefaults.standard.bool(forKey: "CiaobotDebugUsage") {
                    HStack(spacing: 18) {
                        usage(.systemSmall, scheme: .light)
                        usage(.systemSmall, scheme: .dark)
                    }
                    usage(.systemMedium, scheme: .dark)
                    usage(.systemLarge, scheme: .light)
                }
                HStack(spacing: 18) {
                    quickActions(.light)
                    quickActions(.dark)
                }
                HStack(spacing: 18) {
                    tile(.systemSmall, width: 170, height: 170)
                    tile(.accessoryRectangular, width: 172, height: 76, accessory: true)
                }
                tile(.systemMedium, width: 364, height: 170)
                // A compact large family in the system's accented rendering:
                // the same glyphs, in the tinted mode that hid the old PNG mark.
                tile(.systemLarge, width: 292, height: 311)
                    .environment(\.widgetRenderingMode, .accented)
                tile(.systemLarge, width: 364, height: 382)
            }
            .padding(.vertical, 24)
            .frame(maxWidth: .infinity)
        }
        .background(LinearGradient(colors: [Color(hex: "#3B3524"), Color(hex: "#1D2433")], startPoint: .top, endPoint: .bottom).ignoresSafeArea())
    }

    private func usage(_ family: WidgetFamily, scheme: ColorScheme) -> some View {
        UsageGlanceView(.example, source: "Mac mini", color: "blue", message: "", familyOverride: family)
            .padding(16)
            .frame(width: family == .systemSmall ? 170 : 364, height: family == .systemLarge ? 382 : 170)
            .background(Color("CanvasColor"), in: RoundedRectangle(cornerRadius: 22))
            .environment(\.colorScheme, scheme)
    }

    private func quickActions(_ scheme: ColorScheme) -> some View {
        QuickActionsView(server: Server(origin: ServerOrigin("https://studio.local")!, label: "Studio"))
            .frame(width: 170, height: 170)
            .background(Color("CanvasColor"), in: RoundedRectangle(cornerRadius: 25, style: .continuous))
            .environment(\.colorScheme, scheme)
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
