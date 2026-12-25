import SwiftUI
import WidgetKit

public struct QuickActionsBackground: View {
    @Environment(\.colorScheme) private var scheme
    public init() {}
    public var body: some View {
        (scheme == .dark ? Color(red: 0.102, green: 0.102, blue: 0.180)
                         : Color(red: 0.980, green: 0.976, blue: 0.969)).opacity(0.9)
    }
}

public struct QuickActionsView: View {
    public static let kind = "local.ciaobot.mac.quick-actions"
    @Environment(\.widgetRenderingMode) private var rendering
    @Environment(\.colorScheme) private var scheme
    private let server: WidgetServerChoice?

    public init(server: WidgetServerChoice?) { self.server = server }

    public var body: some View {
        let accent = rendering == .fullColor ? GlancePalette.color("amber", scheme: scheme) : Color.primary
        VStack(spacing: 0) {
            GlanceHeader("", source: server?.label ?? tr("Open app"), accent: accent)
                .padding(.horizontal, 4).frame(height: 22)
            ForEach(QuickAction.allCases, id: \.self) { action in
                if action != .chat { Divider().padding(.leading, 40) }
                Button(intent: QuickActionIntent(action, server: server?.id ?? "")) {
                    HStack(spacing: 12) {
                        Image(systemName: action.symbol).font(.system(size: 18, weight: .medium))
                            .foregroundStyle(accent).frame(width: 22).accessibilityHidden(true)
                        Text(action.label).font(.system(size: 15, weight: .medium)).lineLimit(1)
                    }
                    .padding(.horizontal, 6)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }.buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 13).padding(.top, 10).padding(.bottom, 6)
    }
}
