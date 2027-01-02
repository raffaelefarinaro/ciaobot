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
                MobileTasksView(glance: .example, source: "Studio", message: "", updatedAt: .now, live: true,
                                familyOverride: .systemMedium) { _ in DeepLink.open.url }
                    .frame(width: 364, height: 170)
                    .background(Color("CanvasColor"), in: RoundedRectangle(cornerRadius: 22))
                    .environment(\.colorScheme, .dark)
                tile(.systemMedium, width: 364, height: 170)
                if UserDefaults.standard.bool(forKey: "CiaobotDebugUsage") {
                    HStack(spacing: 18) {
                        usage(.systemSmall, scheme: .light)
                        usage(.systemSmall, scheme: .dark)
                    }
                    usage(.systemMedium, scheme: .dark)
                    usage(.systemLarge, scheme: .light)
                }
                if let scene = UserDefaults.standard.string(forKey: "CiaobotDebugUsageRemaining") {
                    remaining(scene, .systemSmall)
                    remaining(scene, .systemMedium)
                    remaining(scene, .systemLarge)
                }
                HStack(spacing: 18) {
                    quickActions(.light)
                    quickActions(.dark)
                }
                HStack(spacing: 18) {
                    tile(.systemSmall, width: 170, height: 170)
                    tile(.accessoryRectangular, width: 172, height: 76, accessory: true)
                }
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

    /// In the Simulator's own appearance: `example`, `many`, `low`, `stale` or a message's name.
    private func remaining(_ scene: String, _ family: WidgetFamily) -> some View {
        UsageRemainingView(entry: .preview(scene), familyOverride: family)
            .padding(16)
            .frame(width: family == .systemSmall ? 158 : 338, height: family == .systemLarge ? 354 : 158)
            .background(Color("CanvasColor"), in: RoundedRectangle(cornerRadius: 22))
    }

    private func quickActions(_ scheme: ColorScheme) -> some View {
        QuickActionsView(server: Server(origin: ServerOrigin("https://studio.local")!, label: "Studio"))
            .frame(width: 170, height: 170)
            .background(Color("CanvasColor"), in: RoundedRectangle(cornerRadius: 25, style: .continuous))
            .environment(\.colorScheme, scheme)
    }

    private func tile(_ family: WidgetFamily, width: CGFloat, height: CGFloat, accessory: Bool = false, entry: ChatsEntry? = nil) -> some View {
        ChatsWidgetView(entry: entry ?? self.entry, familyOverride: family)
            .padding(family == .systemMedium ? 0 : accessory ? 6 : 16)
            .frame(width: width, height: height, alignment: .topLeading)
            .background(accessory ? AnyShapeStyle(.ultraThinMaterial) : AnyShapeStyle(Color("CanvasColor")),
                        in: RoundedRectangle(cornerRadius: accessory ? 14 : 22, style: .continuous))
            .environment(\.colorScheme, accessory ? .dark : .dark)
    }
}

extension UsageRemainingEntry {
    static func preview(_ scene: String, now: Date = Date()) -> UsageRemainingEntry {
        typealias Window = UsageLimits.Window
        func window(_ remaining: Double, _ hours: Double) -> Window {
            Window(remaining: remaining, resetsAt: now.addingTimeInterval(hours * 3600))
        }
        func account(_ label: String, _ session: Window?, _ weekly: Window?, age: Double = 0, stale: Bool = false) -> UsageLimits.Account {
            UsageLimits.Account(key: label, label: label, session: session, weekly: weekly,
                                fetchedAt: now.addingTimeInterval(-age * 3600), stale: stale)
        }
        func content(_ accounts: [UsageLimits.Account]) -> Content {
            .limits(UsageLimits(accounts: accounts, selected: accounts.map(\.key)), loaded: now)
        }
        let messages: [String: UsageLimitsMessage] = [
            "noServer": .noServer, "signedOut": .signedOut, "notConnected": .notConnected,
            "unavailable": .unavailable, "noneSelected": .noneSelected, "noReadings": .noReadings,
        ]
        let value: Content
        switch scene {
        case "low":
            value = content([account("Claude", window(8, 2), window(34, 70)), account("Codex", window(0, 1), window(10, 30)), account("Ollama", window(61, 3), nil)])
        case "stale":
            value = content([account("Claude", window(54, 2), window(34, 70), age: 3, stale: true), account("Codex", window(70, -1), window(48, 30), age: 2), account("Ollama", window(61, 3), nil)])
        case "many":
            value = content([account("Claude", window(72, 3), window(41, 80)), account("Claude 2", window(100, 5), window(9, 20)),
                             account("Codex", window(88, 4), window(63, 120)), account("Codex 2", window(27, 1), window(55, 90)),
                             account("Ollama", window(95, 2), nil), account("Ollama 2", nil, window(80, 100))])
        default:
            value = messages[scene].map(Content.message) ?? .limits(.example(now: now), loaded: now)
        }
        return UsageRemainingEntry(date: now, server: Server(origin: ServerOrigin("https://mac-mini.example.ts.net")!, label: "Mac mini"),
                                   workspace: "Work", color: "blue", content: value)
    }
}
#endif
