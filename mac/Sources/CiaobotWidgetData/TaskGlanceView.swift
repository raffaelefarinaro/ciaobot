import SwiftUI
import WidgetKit

public struct TaskGlanceView: View {
    @Environment(\.widgetFamily) private var family
    @Environment(\.colorScheme) private var scheme
    let glance: TaskGlance?
    let source: String
    let workspaceColor: String?
    let message: String
    let destination: (String?) -> URL?
    public init(_ glance: TaskGlance?, source: String, message: String, workspaceColor: String? = nil, destination: @escaping (String?) -> URL?) {
        self.workspaceColor = workspaceColor; self.glance = glance; self.source = source; self.message = message; self.destination = destination
    }
    public var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            GlanceHeader("Tasks", source: source, accent: GlancePalette.color(workspaceColor ?? glance?.workspaceColor, scheme: scheme))
            if let glance, let first = glance.cards.first {
                let visible = family == .systemLarge ? glance.cards : [first]
                ForEach(["in_review", "backlog", "in_progress"], id: \.self) { status in
                    let group = visible.filter { $0.status == status }
                    if let head = group.first {
                        Text(head.label).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                            .accessibilityAddTraits(.isHeader)
                        ForEach(group) { task in card(task) }
                    }
                }
            } else {
                Spacer(minLength: 0)
                Text(glance == nil ? message : glance?.hasUnreadableRows == true ? "Check task board" : "No open tasks").font(.headline)
            }
            Spacer(minLength: 0)
            if let glance {
                if family != .systemSmall { Divider() }
                HStack {
                    let count = Text("\(glance.working) in progress").font(.caption2).foregroundStyle(.secondary)
                    if family != .systemSmall, let board = destination(nil) {
                        Link(destination: board) { count }
                            .accessibilityLabel("Task board, \(glance.working) in progress")
                    } else { count }
                    Spacer(minLength: 0)
                    if family != .systemSmall, let url = destination(TaskGlance.compose) {
                        Link("New task", destination: url).font(.caption.weight(.semibold))
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .widgetURL(destination(glance?.cards.first?.id ?? (glance == nil ? nil : TaskGlance.compose)))
        .containerBackground(for: .widget) { Color.primary.opacity(0.035) }
    }
    @ViewBuilder private func card(_ card: TaskGlance.Card) -> some View {
        let body = VStack(alignment: .leading, spacing: 3) {
            Text(card.title).font(.subheadline.weight(.semibold)).lineLimit(family == .systemLarge ? 1 : 2).privacySensitive()
            if let workspace = glance?.workspace {
                HStack(spacing: 4) {
                    Circle().fill(GlancePalette.color(workspaceColor ?? glance?.workspaceColor, scheme: scheme)).frame(width: 6, height: 6)
                    Text(card.project ?? workspace).font(.caption2).foregroundStyle(.secondary).lineLimit(1).privacySensitive()
                }
            }
        }
        if family != .systemSmall, let url = destination(card.id) { Link(destination: url) { body.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle()) } } else { body }
    }
}
