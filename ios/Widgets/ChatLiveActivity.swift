import ActivityKit
import SwiftUI
import WidgetKit

struct ChatLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: ChatActivityAttributes.self) { context in
            LockScreenActivity(context: context)
                .activityBackgroundTint(Color("CanvasColor"))
                .activitySystemActionForegroundColor(Color("InkColor"))
                .widgetURL(link(context))
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    PhaseSymbol(phase: context.state.phase).font(.title3)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    PhaseTime(state: context.state).font(.callout.monospacedDigit())
                }
                DynamicIslandExpandedRegion(.center) {
                    Text(context.attributes.title).font(.headline).lineLimit(1)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    Text(detail(context.state, server: context.attributes.serverLabel))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            } compactLeading: {
                PhaseSymbol(phase: context.state.phase)
            } compactTrailing: {
                PhaseTime(state: context.state).font(.caption.monospacedDigit()).frame(maxWidth: 44)
            } minimal: {
                PhaseSymbol(phase: context.state.phase)
            }
            .widgetURL(link(context))
            .keylineTint(Color.accentColor)
        }
    }

    private func link(_ context: ActivityViewContext<ChatActivityAttributes>) -> URL {
        DeepLink.chat(server: context.attributes.serverID, chatID: context.attributes.chatID).url
    }
}

private func detail(_ state: ChatActivityAttributes.ContentState, server: String) -> String {
    switch state.phase {
    case .working: return "Working on \(server)"
    case .needsYou: return state.detail.isEmpty ? "Needs your answer" : state.detail
    case .done: return state.detail.isEmpty ? "Done" : state.detail
    case .failed: return "Stopped"
    }
}

private struct LockScreenActivity: View {
    let context: ActivityViewContext<ChatActivityAttributes>

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image("Mark")
                .resizable()
                .frame(width: 36, height: 36)
                .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline) {
                    Text(context.attributes.title)
                        .font(.headline)
                        .foregroundStyle(Color("InkColor"))
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    PhaseTime(state: context.state)
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(Color("MutedInkColor"))
                }
                HStack(spacing: 6) {
                    PhaseSymbol(phase: context.state.phase).font(.caption)
                    Text(detail(context.state, server: context.attributes.serverLabel))
                        .font(.subheadline)
                        .foregroundStyle(Color("MutedInkColor"))
                        .lineLimit(2)
                }
            }
        }
        .padding(16)
    }
}

private struct PhaseSymbol: View {
    let phase: ChatActivityAttributes.Phase

    var body: some View {
        switch phase {
        case .working:
            Image(systemName: "ellipsis").symbolEffect(.variableColor.iterative, options: .repeating)
                .foregroundStyle(Color.accentColor)
                .accessibilityLabel("Working")
        case .needsYou:
            Image(systemName: ChatTier.needsYou.symbol).foregroundStyle(Color.accentColor).accessibilityLabel("Needs you")
        case .done:
            Image(systemName: "checkmark.circle.fill").foregroundStyle(Color("LiveColor")).accessibilityLabel("Done")
        case .failed:
            Image(systemName: "stop.circle").foregroundStyle(.secondary).accessibilityLabel("Stopped")
        }
    }
}

private struct PhaseTime: View {
    let state: ChatActivityAttributes.ContentState

    var body: some View {
        if state.phase == .working {
            Text(timerInterval: state.startedAt...Date.distantFuture, countsDown: false)
                .multilineTextAlignment(.trailing)
        } else {
            Text(state.phase == .needsYou ? "Answer" : "Done")
        }
    }
}
