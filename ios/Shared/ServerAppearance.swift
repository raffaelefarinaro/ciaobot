import SwiftUI

/// How a server shows itself: a one-letter tile in a colour that stays the
/// same for that server, so several servers are told apart at a glance in the
/// switcher, the page header and the widgets.
extension Server {
    static let tintPalette = ["#FB923C", "#8B6FE0", "#4CAF50", "#38BDF8", "#F472B6", "#FACC15"]

    var monogram: String {
        let letter = label.first(where: { $0.isLetter || $0.isNumber }) ?? origin.host.first ?? "C"
        return String(letter).uppercased()
    }

    /// By position in the saved list, so the first six servers never share a
    /// colour; the list is shared with the widgets, so they agree.
    var tintHex: String {
        let index = ServerStore.shared.servers.firstIndex { $0.id == id } ?? 0
        return Self.tintPalette[index % Self.tintPalette.count]
    }

    var tint: Color { Color(hex: tintHex) }
}

extension Color {
    init(hex: String) {
        let value = UInt64(hex.trimmingCharacters(in: CharacterSet(charactersIn: "#")), radix: 16) ?? 0
        self.init(red: Double((value >> 16) & 0xFF) / 255, green: Double((value >> 8) & 0xFF) / 255, blue: Double(value & 0xFF) / 255)
    }
}

struct ServerTile: View {
    let server: Server
    var size: CGFloat = 28

    var body: some View {
        Text(server.monogram)
            .font(.system(size: size * 0.5, weight: .bold, design: .rounded))
            .foregroundStyle(Color(hex: "#1A1A2E"))
            .frame(width: size, height: size)
            .background(server.tint, in: RoundedRectangle(cornerRadius: size * 0.28, style: .continuous))
            .accessibilityHidden(true)
    }
}
