import SwiftUI
import WidgetKit

struct QuickActionsView: View {
    let server: Server
    @Environment(\.colorScheme) private var scheme
    @Environment(\.widgetRenderingMode) private var rendering

    var body: some View {
        let accent = rendering == .fullColor ? GlancePalette.color("amber", scheme: scheme) : Color.primary
        VStack(spacing: 0) {
            GlanceHeader("", source: server.label, accent: accent)
                .padding(.horizontal, 4)
                .frame(height: 22)
            ForEach(QuickAction.allCases, id: \.self) { action in
                Button(intent: QuickActionIntent(action, server: server)) {
                    HStack(spacing: 12) {
                        Image(systemName: action.symbol)
                            .font(.system(size: 20, weight: .medium))
                            .frame(width: 22)
                            .foregroundStyle(accent)
                        Text(action.label)
                            .font(.system(size: 16, weight: .medium))
                            .lineLimit(2)
                            .minimumScaleFactor(0.8)
                            .foregroundStyle(.primary)
                    }
                    .padding(.horizontal, 6)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .overlay(alignment: .top) {
                    if action != .chat { Divider().padding(.leading, 40).padding(.trailing, 4) }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 10)
        .padding(.bottom, 6)
    }
}
