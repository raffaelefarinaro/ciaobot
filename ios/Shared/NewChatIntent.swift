import AppIntents
import Foundation

/// Opens the app ready for a new chat. Shared with the widget extension so the
/// Control Center button can name it; it always runs in the app process, where
/// the app has installed the handler.
struct NewChatIntent: AppIntent {
    static var title: LocalizedStringResource = "New Ciaobot Chat"
    static var description = IntentDescription("Open Ciaobot ready to start a new chat.")
    static var openAppWhenRun = true

    @MainActor static var handler: (() -> Void)?

    @MainActor
    func perform() async throws -> some IntentResult {
        Self.handler?()
        return .result()
    }
}
