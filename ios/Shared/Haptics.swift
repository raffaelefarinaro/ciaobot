import UIKit

/// The haptic vocabulary, kept small so each one keeps its meaning:
/// a tap when something is sent, success when a turn you were watching is
/// done or a server is added, a warning when Ciaobot needs your answer, and
/// a selection tick for a button press or a server switch, and a light tap
/// when a notice appears on screen.
enum Haptic: String {
    case send, success, warning, selection, error, tap

    @MainActor
    func play() {
        switch self {
        case .send: UIImpactFeedbackGenerator(style: .light).impactOccurred()
        case .success: UINotificationFeedbackGenerator().notificationOccurred(.success)
        case .warning: UINotificationFeedbackGenerator().notificationOccurred(.warning)
        case .error: UINotificationFeedbackGenerator().notificationOccurred(.error)
        case .selection: UISelectionFeedbackGenerator().selectionChanged()
        case .tap: UIImpactFeedbackGenerator(style: .soft).impactOccurred()
        }
    }
}
