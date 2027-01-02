import Foundation

/// Only Home's Today figures cross the Mac App Group boundary. The server
/// owns the calendar day and the averages over the preceding 30 days.
public struct UsageGlance: Codable, Equatable {
    public static let kind = "CiaobotUsage"
    public let workspace: String
    let today: Today

    struct Today: Codable, Equatable {
        let messages_sent, chats_opened, chats_archived, projects_worked_on, tasks_completed: UInt
        let avg_messages_sent_30d, avg_chats_opened_30d, avg_chats_archived_30d: Double?
        let avg_projects_worked_on_30d, avg_tasks_completed_30d: Double?
    }

    public static func query(_ workspace: String) -> [URLQueryItem] {
        [.init(name: "workspace", value: workspace), .init(name: "range", value: "today")]
    }

    public static func decode(_ data: Data, workspace: String) -> Self? {
        guard let usage = try? JSONDecoder().decode(Self.self, from: data),
              usage.workspace == workspace else { return nil }
        return usage
    }

    public static var example: Self {
        Self(workspace: tr("Work"), today: Today(
            messages_sent: 42, chats_opened: 8, chats_archived: 3, projects_worked_on: 4, tasks_completed: 6,
            avg_messages_sent_30d: 35, avg_chats_opened_30d: 6.2, avg_chats_archived_30d: 2.5,
            avg_projects_worked_on_30d: 3, avg_tasks_completed_30d: 4.1))
    }
}
