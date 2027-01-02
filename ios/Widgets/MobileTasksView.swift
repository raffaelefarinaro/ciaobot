import SwiftUI
import WidgetKit

struct MobileTasksView: View {
    @Environment(\.widgetFamily) private var environmentFamily
    private var family: WidgetFamily { familyOverride ?? environmentFamily }
    @Environment(\.widgetContentMargins) private var margins
    @Environment(\.colorScheme) private var scheme
    let glance: TaskGlance?
    let source: String
    let message: String
    let updatedAt: Date?
    let live: Bool
    var stale = false
    var configuredWorkspace: String?
    var familyOverride: WidgetFamily?
    let destination: (String?) -> URL

    var body: some View {
        if family == .systemMedium, glance != nil || message == tr("Task board unavailable") {
            MobileGlanceView(
                title: tr("Tasks"), symbol: "checkmark.square", list: destination(nil),
                createTitle: tr("New task"), create: glance == nil && configuredWorkspace == nil ? nil : destination(TaskGlance.compose),
                summary: summary, rows: (glance?.cards ?? []).prefix(2).map(row),
                empty: glance == nil ? tr("Can't connect") : glance?.hasUnreadableRows == true ? tr("Check task board") : tr("No open tasks"),
                updatedAt: updatedAt, failed: !live && !stale && (glance == nil || updatedAt != nil), stale: stale
            )
        } else {
            board
                .padding(margins)
                .containerBackground(for: .widget) { Color.primary.opacity(0.035) }
                .widgetURL(destination(glance?.cards.first?.id ?? (glance == nil ? nil : TaskGlance.compose)))
        }
    }

    private var summary: String {
        let count = glance?.cards.filter { status($0) == .review }.count ?? 0
        // TaskGlance stops at four; a full snapshot cannot prove the total.
        return count == 0 || glance?.cards.count == 4 ? tr("View all") : tr("{n} for review", ["n": count])
    }

    private func status(_ card: TaskGlance.Card) -> MobileGlanceView.Status {
        switch card.mark {
        case .needsYou: return .needsYou
        case .working where live && !stale: return .working
        case .review: return .review
        default:
            switch card.status {
            case "in_review": return .review
            case "backlog": return .todo
            default: return .inProgress
            }
        }
    }

    private func row(_ card: TaskGlance.Card) -> MobileGlanceView.Row {
        .init(id: card.id, title: card.title, project: card.project ?? glance?.workspace ?? "",
              status: status(card), destination: destination(card.id))
    }

    // Compact and large keep the board's lane headings and workspace identity.
    private var board: some View {
        let accent = GlancePalette.color(glance?.workspaceColor, scheme: scheme)
        return VStack(alignment: .leading, spacing: 5) {
            GlanceHeader(tr("Tasks"), source: source, accent: accent)
            if let glance, !glance.cards.isEmpty {
                ForEach(Array(glance.cards.prefix(family == .systemSmall ? 1 : 4).enumerated()), id: \.element.id) { index, card in
                    if index == 0 || glance.cards[index - 1].status != card.status {
                        Text(card.label).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                            .accessibilityAddTraits(.isHeader)
                    }
                    let content = VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text(card.title).font(.subheadline.weight(.semibold)).lineLimit(family == .systemSmall ? 2 : 1)
                            if let mark = card.mark, mark != .working || (live && !stale) {
                                Spacer(minLength: 0)
                                Group {
                                    switch mark {
                                    case .needsYou: ChatStatusGlyph(.needsYou)
                                    case .working: WorkingGlyph()
                                    case .review: ReviewDot()
                                    }
                                }
                                .foregroundStyle(accent)
                                .accessibilityLabel(mark.name)
                            }
                        }
                        HStack(spacing: 4) {
                            Circle().fill(accent).frame(width: 6, height: 6)
                            Text(card.project ?? glance.workspace).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .privacySensitive()
                    if family == .systemLarge {
                        Link(destination: destination(card.id)) { content }
                    } else { content }
                }
            } else {
                Spacer(minLength: 0)
                Text(glance == nil ? message : glance?.hasUnreadableRows == true ? tr("Check task board") : tr("No open tasks"))
                    .font(.headline)
            }
            Spacer(minLength: 0)
            if let glance {
                let count = Text(tr("{n} in progress", ["n": glance.working])).font(.caption2).foregroundStyle(.secondary)
                if family == .systemLarge {
                    Divider()
                    HStack {
                        Link(destination: destination(nil)) { count }
                            .accessibilityLabel(tr("Task board, {n} in progress", ["n": glance.working]))
                        Spacer(minLength: 0)
                        Link(tr("New task"), destination: destination(TaskGlance.compose)).font(.caption.weight(.semibold))
                    }
                } else { count }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

/// Medium Home Screen widgets share the same tap targets and status vocabulary.
struct MobileGlanceView: View {
    enum Status {
        case needsYou, unread, working, earlier, review, todo, inProgress

        var label: String {
            switch self {
            case .needsYou: return ChatGlanceStatus.needsYou.heading
            case .unread: return ChatGlanceStatus.unread.heading
            case .working: return tr("Working")
            case .earlier: return ChatGlanceStatus.earlier.heading
            case .review: return tr("Review")
            case .todo: return tr("To do")
            case .inProgress: return tr("In progress")
            }
        }
    }

    struct Row: Identifiable {
        let id: String
        let title: String
        let project: String
        let status: Status
        let destination: URL
    }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.widgetRenderingMode) private var rendering
    @Environment(\.colorScheme) private var scheme
    @ScaledMetric(relativeTo: .subheadline) private var rowHeight: CGFloat = 44
    let title: String
    let symbol: String
    let list: URL
    let createTitle: String
    let create: URL?
    let summary: String
    let rows: [Row]
    let empty: String
    let updatedAt: Date?
    let failed: Bool
    let stale: Bool

    private var accent: Color {
        rendering == .fullColor ? Color(hex: scheme == .dark ? "#FB923C" : "#A64104") : .primary
    }

    private var muted: Color {
        rendering == .fullColor ? Color(hex: scheme == .dark ? "#B4B4C4" : "#56566B") : .secondary
    }

    // Link's primary style inherits the app tint in a host such as Preview.
    // Reserve orange for actions and items asking for attention.
    private var ink: Color {
        rendering == .fullColor ? Color(hex: scheme == .dark ? "#E8E8F0" : "#191A31") : .primary
    }

    var body: some View {
        GeometryReader { bounds in
            // Short iPhone families cannot fit four 44-point tap bands.
            // Move creation up beside refresh so both items remain reachable.
            content(compact: bounds.size.height < 176 && rows.count > 1)
        }
        .widgetURL(list)
        .containerBackground(for: .widget) {
            Color(hex: scheme == .dark ? "#1A1A2E" : "#FFFCFA")
        }
    }

    private func content(compact: Bool) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Link(destination: list) {
                    HStack(spacing: 7) {
                        Image(systemName: symbol).foregroundStyle(accent).widgetAccentable()
                        VStack(alignment: .leading, spacing: 0) {
                            Text(title).foregroundStyle(ink)
                            if compact { Text(summary).font(.caption2).foregroundStyle(muted) }
                        }
                    }
                    .font(.headline)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
                }
                Spacer(minLength: 0)
                refresh
                if compact, let create {
                    Link(destination: create) {
                        Image(systemName: "plus").font(.headline).foregroundStyle(accent)
                            .frame(width: 44, height: 44).contentShape(Rectangle())
                    }.accessibilityLabel(createTitle)
                }
            }
            .layoutPriority(1)
            if rows.isEmpty {
                Text(empty).foregroundStyle(muted).frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                GeometryReader { proxy in
                    let count = proxy.size.height >= 2 * max(44, rowHeight) ? 2 : 1
                    VStack(spacing: 0) {
                        ForEach(rows.prefix(count)) { row in
                            item(row)
                                .overlay(alignment: .top) {
                                    if row.id != rows.first?.id { Divider() }
                                }
                        }
                    }
                }
            }
            if !compact, let create {
                HStack(spacing: 8) {
                    Link(destination: list) {
                        ViewThatFits(in: .horizontal) {
                            Text(summary)
                            Text(tr("View all"))
                        }
                        .foregroundStyle(muted)
                        .frame(minWidth: 44, minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .accessibilityLabel(summary)
                    Spacer(minLength: 0)
                    Link(destination: create) {
                        Label(createTitle, systemImage: "plus")
                            .fontWeight(.semibold).foregroundStyle(accent)
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .layoutPriority(1)
                }
                .overlay(alignment: .top) { Divider() }
                .layoutPriority(1)
            }
        }
        .font(.footnote)
        .lineLimit(1)
        .minimumScaleFactor(0.85)
        .padding(.horizontal, 15)
        // Suppress WidgetKit's default movement of reordered rows and labels.
        // The glyph alone opts back in when its status actually changes.
        .transaction { transaction in
            transaction.animation = nil
            transaction.disablesAnimations = reduceMotion || failed || stale
        }
    }

    private var refresh: some View {
        let time = updatedAt?.formatted(.dateTime.hour().minute().locale(NativeLanguage.locale))
        let prefix = failed ? tr("Retry") : stale ? tr("Last") : nil
        return Button(intent: RefreshMobileWidgetIntent()) {
            RefreshLabel(text: [prefix, time].compactMap { $0 }.joined(separator: " · "))
            .invalidatableContent()
            .foregroundStyle(failed || stale ? accent : muted)
            .frame(minWidth: 44, minHeight: 44, alignment: .trailing)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel([failed ? tr("Retry") : tr("Refresh"), title, time == nil ? nil : tr("Last updated"), time]
            .compactMap { $0 }.joined(separator: ", "))
    }

    private struct RefreshLabel: View {
        @Environment(\.redactionReasons) private var reasons
        let text: String

        var body: some View {
            if reasons.contains(.invalidated) {
                Text(tr("Checking…")).unredacted()
            } else {
                HStack(spacing: 6) {
                    Text(text).monospacedDigit()
                    Image(systemName: "arrow.clockwise")
                }
            }
        }
    }

    private func tint(_ status: Status) -> Color {
        switch status {
        case .review, .needsYou: return accent
        case .unread: return rendering == .fullColor ? Color(hex: scheme == .dark ? "#90C7FF" : "#185E9E") : .primary
        default: return muted
        }
    }

    private func item(_ row: Row) -> some View {
        let label = row.status.label
        let animate = !reduceMotion && !stale && !failed &&
            (row.status == .working || row.status == .review || row.status == .unread)
        return Link(destination: row.destination) {
            HStack(spacing: 9) {
                // WidgetKit interpolates between snapshots. Only the changed mark
                // gets a new identity, never the time, label or surrounding row.
                ZStack {
                    glyph(row.status)
                        .id(row.status)
                        .transition(animate ? .asymmetric(insertion: .scale(scale: 0.72).combined(with: .opacity),
                                                         removal: .identity) : .identity)
                }
                .frame(width: 19, height: 19)
                .foregroundStyle(row.status == .working ? accent : tint(row.status))
                .animation(animate ? .spring(duration: 0.48, bounce: 0.28) : nil, value: row.status)
                VStack(alignment: .leading, spacing: 1) {
                    Text(row.title).font(.subheadline.weight(.semibold)).foregroundStyle(ink)
                    if !row.project.isEmpty { Text(row.project).foregroundStyle(muted) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Text(label.prefix(1).uppercased(with: NativeLanguage.locale) + label.dropFirst())
                    .foregroundStyle(tint(row.status)).layoutPriority(1)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(Rectangle())
            .privacySensitive()
        }
        .accessibilityLabel([row.title, row.project, label].filter { !$0.isEmpty }.joined(separator: ", "))
    }

    @ViewBuilder private func glyph(_ status: Status) -> some View {
        switch status {
        case .working: WorkingGlyph(scale: 1.3)
        case .unread: ChatStatusGlyph(.unread, scale: 1.3)
        case .needsYou: Image(systemName: "exclamationmark.triangle").font(.body)
        case .earlier: Image(systemName: "clock").font(.body)
        case .review:
            ZStack {
                RoundedRectangle(cornerRadius: 1.5).stroke(lineWidth: 1.5)
                    .frame(width: 13, height: 13).rotationEffect(.degrees(45))
                Image(systemName: "checkmark").font(.system(size: 8, weight: .bold))
            }
        case .todo: Image(systemName: "circle").font(.body)
        case .inProgress: Image(systemName: "circle.lefthalf.filled").font(.body)
        }
    }
}
