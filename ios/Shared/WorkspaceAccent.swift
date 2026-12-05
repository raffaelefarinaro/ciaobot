import SwiftUI

/// A workspace's colour name from Settings, as the dark/light `--accent`
/// pairs in web/src/styles/app.css (the Mac widget uses the same table).
enum WorkspaceAccent {
    private static let pairs: [String: (dark: String, light: String)] = [
        "amber": ("#FB923C", "#C2410C"), "pink": ("#FF4D6D", "#D81B60"),
        "cyan": ("#38BDF8", "#0369A1"), "emerald": ("#34D399", "#047857"),
        "violet": ("#A78BFA", "#7C3AED"), "blue": ("#60A5FA", "#1D4ED8"),
        "teal": ("#2DD4BF", "#0F766E"), "lime": ("#A3E635", "#4D7C0F"),
        "fuchsia": ("#E879F9", "#A21CAF"),
    ]

    static func color(_ name: String?, scheme: ColorScheme) -> Color {
        let pair = pairs[name ?? ""] ?? pairs["amber"]!
        return Color(hex: scheme == .dark ? pair.dark : pair.light)
    }
}
