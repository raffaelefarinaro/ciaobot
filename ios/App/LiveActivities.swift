import ActivityKit
import Foundation

enum LiveActivities {
    static func start(server: Server, chatID: String, title: String) {
        ciaoLog.notice("Live Activity requested for \(chatID, privacy: .public), enabled: \(ActivityAuthorizationInfo().areActivitiesEnabled)")
        guard ActivityAuthorizationInfo().areActivitiesEnabled,
              !Activity<ChatActivityAttributes>.activities.contains(where: { $0.attributes.chatID == chatID && $0.activityState == .active })
        else { return }
        let attributes = ChatActivityAttributes(serverID: server.id, serverLabel: server.label, chatID: chatID, title: title)
        let state = ChatActivityAttributes.ContentState(phase: .working, startedAt: Date(), detail: "")
        // Without push updates the app can only end it while it runs, so a
        // stale date makes the system grey out an activity it could not close.
        do {
            _ = try Activity.request(attributes: attributes,
                                     content: .init(state: state, staleDate: Date().addingTimeInterval(30 * 60)))
            ciaoLog.notice("Live Activity started for \(chatID, privacy: .public)")
        } catch {
            ciaoLog.error("Live Activity failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    static func finish(chatID: String, needsYou: Bool, detail: String) {
        for activity in Activity<ChatActivityAttributes>.activities where activity.attributes.chatID == chatID {
            let state = ChatActivityAttributes.ContentState(
                phase: needsYou ? .needsYou : .done,
                startedAt: activity.content.state.startedAt,
                detail: String(detail.prefix(160))
            )
            Task {
                await activity.end(.init(state: state, staleDate: nil),
                                   dismissalPolicy: .after(Date().addingTimeInterval(needsYou ? 60 * 60 : 15 * 60)))
            }
        }
    }
}
