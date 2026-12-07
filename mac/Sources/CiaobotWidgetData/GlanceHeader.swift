import SwiftUI
import WidgetKit

/// Shared by the Chats and Tasks widgets on both platforms. The mark has no tile.
public struct GlanceHeader: View {
    @Environment(\.widgetRenderingMode) private var renderingMode
    let title: String
    let source: String
    let accent: Color
    public init(_ title: String, source: String, accent: Color) {
        self.title = title
        self.source = source
        self.accent = accent
    }
    public var body: some View {
        HStack(spacing: 6) {
            if let mark = Self.mark {
                // Use the PNG's alpha, so the black source pixels don't disappear in tinted widgets.
                Rectangle()
                    .fill(renderingMode == .fullColor ? accent : Color.primary)
                    .mask(mark.resizable().scaledToFit())
                    .frame(width: 17, height: 17)
                    .accessibilityHidden(true)
            }
            Text(title).font(.caption.weight(.semibold)).lineLimit(1)
            Spacer(minLength: 4)
            Text(source).font(.caption2).foregroundStyle(.secondary).lineLimit(1).privacySensitive()
        }
    }

    // The app and widget extension ship this PNG as a loose bundle resource.
    private static let mark: Image? = {
        guard let url = Bundle.main.url(forResource: "mark_template", withExtension: "png") else { return nil }
        #if os(macOS)
        return NSImage(contentsOf: url).map { Image(nsImage: $0) }
        #else
        return UIImage(contentsOfFile: url.path).map { Image(uiImage: $0) }
        #endif
    }()
}

public enum GlancePalette {
    // The dark/light --accent pairs from web/src/styles/app.css.
    private static let workspaceAccents: [String: (dark: UInt32, light: UInt32)] = [
        "amber": (0xfb923c, 0xc2410c), "pink": (0xff4d6d, 0xd81b60),
        "cyan": (0x38bdf8, 0x0369a1), "emerald": (0x34d399, 0x047857),
        "violet": (0xa78bfa, 0x7c3aed), "blue": (0x60a5fa, 0x1d4ed8),
        "teal": (0x2dd4bf, 0x0f766e), "lime": (0xa3e635, 0x4d7c0f),
        "fuchsia": (0xe879f9, 0xa21caf),
    ]

    public static func color(_ name: String?, scheme: ColorScheme) -> Color {
        let palette = Self.workspaceAccents[name ?? ""] ?? (0xb4b4c4, 0x5f607d)
        let value = scheme == .dark ? palette.dark : palette.light
        return Color(red: Double((value >> 16) & 255) / 255,
                     green: Double((value >> 8) & 255) / 255,
                     blue: Double(value & 255) / 255)
    }
}
