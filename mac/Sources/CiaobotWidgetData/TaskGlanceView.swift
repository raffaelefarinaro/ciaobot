import SwiftUI
import WidgetKit

public struct TaskGlanceView: View {
    @Environment(\.widgetFamily) private var family
    @Environment(\.colorScheme) private var scheme
    let glance: TaskGlance?
    let source: String
    let message: String
    let destination: (String?) -> URL?
    public init(_ glance: TaskGlance?, source: String, message: String, destination: @escaping (String?) -> URL?) {
        self.glance = glance; self.source = source; self.message = message; self.destination = destination
    }
    public var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack {
                Label("Tasks", systemImage: "checklist").font(.caption.weight(.semibold))
                Spacer(minLength: 3)
                Text(source).font(.caption2).foregroundStyle(.secondary).lineLimit(1).privacySensitive()
            }
            if let glance, let first = glance.cards.first {
                Spacer(minLength: 0)
                card(first, lead: true)
                if family == .systemLarge {
                    ForEach(glance.cards.dropFirst()) { other in Divider(); card(other, lead: false) }
                }
                Spacer(minLength: 0)
                if family != .systemSmall { Divider() }
                HStack {
                    Text("\(glance.working) in progress").font(.caption2).foregroundStyle(.secondary)
                    Spacer(minLength: 0)
                    if family != .systemSmall, let url = destination(nil) { Link("Task board", destination: url).font(.caption.weight(.semibold)) }
                }
            } else {
                Spacer(minLength: 0)
                Text(glance == nil ? message : glance?.hasUnreadableRows == true ? "Check task board" : "No open tasks").font(.headline)
                Spacer(minLength: 0)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .widgetURL(destination(glance?.cards.first?.id))
        .containerBackground(for: .widget) { Color.primary.opacity(0.035) }
    }
    @ViewBuilder private func card(_ card: TaskGlance.Card, lead: Bool) -> some View {
        let body = VStack(alignment: .leading, spacing: 3) {
            Text(card.label).font(.caption.weight(.semibold))
                .foregroundStyle(card.status == "in_review" ? (scheme == .dark ? Color.orange : Color(red: 0.72, green: 0.24, blue: 0.04)) : Color.secondary)
            Text(card.title).font(lead ? .headline : .subheadline).lineLimit(lead ? 2 : 1).privacySensitive()
            if let project = card.project { Text(project).font(.caption2).foregroundStyle(.secondary).lineLimit(1).privacySensitive() }
        }
        if family != .systemSmall, let url = destination(card.id) { Link(destination: url) { body } } else { body }
    }
}
