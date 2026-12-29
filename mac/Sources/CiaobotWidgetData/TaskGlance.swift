import Foundation

/// A bounded, credential-free snapshot. Only the first few cards, in the board's
/// own order within each lane, are ever written into the widget app group.
public struct TaskGlance: Codable, Equatable {
    public static let kind = "CiaobotTasks"
    static let orderedLanes = ["in_review", "backlog", "in_progress"]
    /// Only the agent states a card's mark reads are kept in the snapshot.
    static let knownAttempts: Set<String> = ["running", "needs_you", "ready_for_review"]
    public struct Card: Codable, Equatable, Identifiable {
        public let id: String
        public let title: String
        public let status: String
        public let project: String?
        /// The card's agent band (`attempt_state`); nil on older snapshots.
        public var attempt: String?
        /// The task rail's mark (`taskRailMark` in web/src/lib/taskBoard.ts).
        public var mark: Mark? {
            switch attempt {
            case "running": return .working
            case "needs_you": return .needsYou
            case "ready_for_review": return .review
            default: return nil
            }
        }
        public enum Mark: Equatable {
            case needsYou, working, review
            /// `taskRailLabel`'s words.
            public var name: String {
                switch self {
                case .needsYou: return tr("needs you")
                case .working: return tr("working")
                case .review: return tr("ready to review")
                }
            }
        }
        public var label: String {
            switch status {
            case "in_review": return tr("In review")
            case "backlog": return tr("To do")
            default: return tr("In progress")
            }
        }
    }
    public var workspaceColor: String?
    public let workspace: String
    public let cards: [Card]
    public let working: Int
    public let hasUnreadableRows: Bool
    public static func validID(_ value: String) -> Bool {
        value.utf8.count == 32 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }
    public struct Board: Decodable {
        struct Row: Decodable { let id: String; let title: String?; let status: String?; let project_id: String?; var attempt_state: String? = nil; var attempt_unreported: Bool? = nil }
        struct Order: Decodable { let sequences: [String: [String]] }
        let tasks: [Row]
        let order: Order?
        public let workspace: String
    }
    public init(board: Board, projects: [String: String]) {
        workspace = board.workspace
        let valid = board.tasks.filter { Self.validID($0.id) && $0.title != nil && $0.status != nil }
        hasUnreadableRows = valid.count != board.tasks.count
        working = valid.filter { $0.status == "in_progress" }.count
        let byID = Dictionary(valid.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        var selected: [Card] = []
        var seen = Set<String>()
        for lane in Self.orderedLanes {
            let ids = (board.order?.sequences[lane] ?? []) + valid.filter { $0.status == lane }.map(\.id)
            for id in ids where selected.count < 4 {
                guard let row = byID[id], row.status == lane, seen.insert(id).inserted else { continue }
                selected.append(Card(id: id, title: NativeDisplayText.sanitize(row.title ?? "", limit: 160, fallback: tr("Untitled task")), status: lane,
                                     project: row.project_id.flatMap { projects[$0] }.map { NativeDisplayText.sanitize($0, limit: 64, fallback: "") },
                                     // A turn that ended without a report asked for nothing.
                                     attempt: Self.knownAttempts.contains(row.attempt_state ?? "") && row.attempt_unreported != true ? row.attempt_state : nil))
            }
        }
        cards = selected
    }
    /// A compose link opens a blank editor; only an explicit save creates a task.
    public static let compose = "new"
    public static func validDestination(_ value: String) -> Bool { value == compose || validID(value) }
    public func containsDestination(_ id: String?) -> Bool {
        guard let id else { return true }
        return id == Self.compose || cards.contains { $0.id == id }
    }
    public static func path(workspace: String, task: String?) -> String? {
        guard !workspace.isEmpty, task.map(validDestination) ?? true else { return nil }
        var parts = URLComponents()
        // A pre-widget PWA must not interpret this as an unscoped task route.
        parts.path = task.map { "/widget/tasks/\($0)" } ?? "/widget/tasks"
        parts.queryItems = [URLQueryItem(name: "workspace", value: workspace)]
        return parts.string
    }
    public static var example: TaskGlance {
        let board = Board(tasks: [.init(id: String(repeating: "a", count: 32), title: tr("Approve the launch checklist"), status: "in_review", project_id: "app", attempt_state: "ready_for_review"), .init(id: String(repeating: "b", count: 32), title: tr("Verify offline pairing"), status: "in_progress", project_id: "app", attempt_state: "running")], order: nil, workspace: "Studio")
        return TaskGlance(board: board, projects: ["app": tr("Mobile app")])
    }
}
