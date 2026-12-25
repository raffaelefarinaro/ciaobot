import CiaobotWidgetData
import SwiftUI

extension ServerSwitchChoices.Row: Identifiable {
    var id: String {
        switch self {
        case .thisMac: return "local-engine"
        case .host(let origin, _, _): return origin.canonicalKey
        }
    }

    var label: String {
        switch self {
        case .thisMac: return ServerSwitchChoices.thisMacLabel
        case .host(_, let label, _): return label
        }
    }

    var current: Bool {
        switch self {
        case .thisMac(let checked), .host(_, _, let checked): return checked
        }
    }

    func switchRequest(offersThisMac: Bool) -> ServerSwitchRequest? {
        guard !current else { return nil }
        switch self {
        case .thisMac: return offersThisMac ? .thisMac : nil
        case .host(let origin, _, _): return .host(origin)
        }
    }

    var serverHelp: String {
        if case .host(let origin, _, _) = self { return origin.canonicalKey }
        return label
    }
}

/// Only a verified connection selects a segment. A click requests a switch;
/// a failed probe or cancelled operation never needs to undo a local selection.
struct ServerSwitcher: ToolbarContent {
    let rows: [ServerSwitchChoices.Row]
    let wide: Bool
    let busy: Bool
    let offersThisMac: Bool
    let select: (ServerSwitchRequest) -> Void
    let manage: () -> Void

    private var current: ServerSwitchChoices.Row? { rows.first(where: \.current) }

    var showsSegments: Bool {
        guard wide, (2...4).contains(rows.count), current != nil else { return false }
        // Leave room for the window title and gear at the narrowest wide size.
        let widths = rows.map {
            ($0.label as NSString).size(withAttributes: [.font: NSFont.systemFont(ofSize: 13)]).width
        }
        return widths.allSatisfy { $0 <= 144 } && widths.reduce(0, +) + CGFloat(rows.count * 24) <= 320
    }

    var body: some ToolbarContent {
        // Separate, stable item sizes: resizing a single toolbar item in place
        // can leave its trailing controls clipped on macOS 26.
        if showsSegments {
            item(width: 370)
        } else {
            item(width: 206)
        }
    }

    @ToolbarContentBuilder
    private func item(width: CGFloat) -> some ToolbarContent {
        let item = ToolbarItem(placement: .automatic) {
            controls.frame(width: width, alignment: .trailing)
        }
        if #available(macOS 26, *) {
            item.sharedBackgroundVisibility(.hidden)
        } else {
            item
        }
    }

    private var controls: some View {
        HStack(spacing: 8) {
            if showsSegments {
                ServerSegments(rows: rows, choose: choose)
            } else if !rows.isEmpty && (rows.count > 1 || current == nil) {
                Menu {
                    ForEach(rows) { row in
                        Button { choose(row) } label: {
                            if row.current { Label(row.label, systemImage: "checkmark") }
                            else { Text(verbatim: row.label) }
                        }
                        .disabled(row.switchRequest(offersThisMac: offersThisMac) == nil)
                        .accessibilityLabel(Text(verbatim: row.label))
                        .accessibilityAddTraits(row.current ? .isSelected : [])
                        .help(row.serverHelp)
                    }
                } label: {
                    compactTitle
                }
                .menuStyle(.borderlessButton)
                .frame(width: compactWidth + 24)
                .disabled(!rows.contains { $0.switchRequest(offersThisMac: offersThisMac) != nil })
                .accessibilityLabel(tr("Switch server"))
                .accessibilityValue(current?.label ?? tr("Not connected"))
                .help(current?.serverHelp ?? tr("Switch server"))
            } else if let current {
                compactTitle.accessibilityLabel(tr("Current server: {server}", ["server": current.label])).help(current.serverHelp)
            }
            Button(action: manage) { Image(systemName: "gearshape") }
                .accessibilityLabel(tr("Manage servers"))
                .help(tr("Manage servers"))
        }
        .disabled(busy)
    }

    var title: String {
        if let current { return current.label }
        if !offersThisMac && rows.contains(.thisMac(checked: false)) { return tr("Not connected") }
        return tr("Servers")
    }

    private var compactWidth: CGFloat {
        let title = title as NSString
        return min(138, ceil(title.size(withAttributes: [.font: NSFont.boldSystemFont(ofSize: 13)]).width))
    }

    private var compactTitle: some View {
        Text(verbatim: title)
            .lineLimit(1).truncationMode(.middle).frame(width: compactWidth)
    }

    private func choose(_ row: ServerSwitchChoices.Row) {
        guard !busy, let request = row.switchRequest(offersThisMac: offersThisMac) else { return }
        select(request)
    }
}

/// Focus belongs to this layout only. Collapsing to the menu discards the
/// focus target without activating it or moving focus out of the web view.
struct ServerSegments: View {
    let rows: [ServerSwitchChoices.Row]
    let choose: (ServerSwitchChoices.Row) -> Void
    @FocusState private var focused: String?
    @Environment(\.layoutDirection) private var direction

    var body: some View {
        HStack(spacing: 1) {
            ForEach(rows) { row in
                Button { choose(row) } label: {
                    Text(verbatim: row.label)
                        .padding(.horizontal, 11).padding(.vertical, 4)
                        .background(row.current ? Color(nsColor: .windowBackgroundColor) : .clear,
                                    in: RoundedRectangle(cornerRadius: 6))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                // Replace the button's default activation stop with one
                // directional focus stop, also when Keyboard Navigation is off.
                .focusable(false)
                .focusable(true, interactions: .edit)
                .focused($focused, equals: row.id)
                .onKeyPress(keys: [.leftArrow, .rightArrow]) { press in
                    guard press.modifiers.intersection([.command, .control, .option, .shift]).isEmpty else {
                        return .ignored
                    }
                    let forward = (press.key == .rightArrow) == (direction == .leftToRight)
                    focused = Self.neighbor(of: row.id, in: rows, forward: forward)
                    return .handled
                }
                .onKeyPress(keys: [.return, .space], phases: .down) { press in
                    guard press.modifiers.isEmpty else { return .ignored }
                    choose(row)
                    return .handled
                }
                .accessibilityLabel(Text(verbatim: row.label))
                .accessibilityAddTraits(row.current ? .isSelected : [])
                .help(row.serverHelp)
            }
        }
        .padding(3)
        .background(.primary.opacity(0.08), in: RoundedRectangle(cornerRadius: 9))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(tr("Switch server"))
        .font(.system(size: 13, weight: .regular))
        .fixedSize()
    }

    static func neighbor(of id: String, in rows: [ServerSwitchChoices.Row], forward: Bool) -> String? {
        guard let index = rows.firstIndex(where: { $0.id == id }) else { return nil }
        let next = index + (forward ? 1 : -1)
        return rows.indices.contains(next) ? rows[next].id : id
    }
}
