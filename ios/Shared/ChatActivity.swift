import ActivityKit
import Foundation

/// A Live Activity for one running turn, started from the chat you just sent
/// from. The timer is drawn by the system, so it keeps counting while the app
/// is suspended.
struct ChatActivityAttributes: ActivityAttributes {
    enum Phase: String, Codable, Hashable { case working, needsYou, done, failed }

    struct ContentState: Codable, Hashable {
        var phase: Phase
        var startedAt: Date
        var detail: String
    }

    let serverID: UUID
    let serverLabel: String
    let chatID: String
    let title: String
}
