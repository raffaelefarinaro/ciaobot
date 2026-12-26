import CiaobotWidgetData
import Combine
import Foundation

/// Redraws the native views and menu commands that observe it when the
/// interface language changes. `tr` itself reads the language on each call.
final class InterfaceLanguage: ObservableObject {
    static let shared = InterfaceLanguage()
    private var subscription: AnyCancellable?

    init() {
        subscription = NotificationCenter.default.publisher(for: NativeLanguage.changed)
            .sink { [weak self] _ in self?.objectWillChange.send() }
    }
}
