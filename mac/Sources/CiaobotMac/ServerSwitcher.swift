import SwiftUI

extension ServerSwitchChoices.Row {
    var switchRequest: ServerSwitchRequest? {
        guard !current else { return nil }
        switch self {
        case .thisMac: return .thisMac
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
                        .accessibilityAddTraits(row.current ? .isSelected : [])
                        .help(row.serverHelp)
                    }
                }
                .padding(3)
                .background(.primary.opacity(0.08), in: RoundedRectangle(cornerRadius: 9))
                .accessibilityElement(children: .contain)
                .accessibilityLabel("Switch server")
                .font(.system(size: 13, weight: .regular))
                .fixedSize()
            } else if !rows.isEmpty && (rows.count > 1 || current == nil) {
                Menu {
                    ForEach(rows) { row in
                        Button { choose(row) } label: {
                            if row.current { Label(row.label, systemImage: "checkmark") }
                            else { Text(verbatim: row.label) }
                        }
                        .accessibilityAddTraits(row.current ? .isSelected : [])
                        .help(row.serverHelp)
                    }
                } label: {
                    compactTitle
                }
                .menuStyle(.borderlessButton)
                .frame(width: compactWidth + 24)
                .accessibilityLabel("Switch server")
                .accessibilityValue(current?.label ?? "Not connected")
                .help(current?.serverHelp ?? "Switch server")
            } else if let current {
                compactTitle.accessibilityLabel("Current server: \(current.label)").help(current.serverHelp)
            }
            Button(action: manage) { Image(systemName: "gearshape") }
                .accessibilityLabel("Manage servers")
                .help("Manage servers")
        }
        .disabled(busy)
    }

    private var compactWidth: CGFloat {
        let title = (current?.label ?? "Servers") as NSString
        return min(138, ceil(title.size(withAttributes: [.font: NSFont.boldSystemFont(ofSize: 13)]).width))
    }

    private var compactTitle: some View {
        Text(verbatim: current?.label ?? "Servers")
            .lineLimit(1).truncationMode(.middle).frame(width: compactWidth)
    }

    private func choose(_ row: ServerSwitchChoices.Row) {
        if let request = row.switchRequest { select(request) }
    }
}
