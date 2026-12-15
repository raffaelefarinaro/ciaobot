import AppIntents
import Foundation

/// The existing Siri and Shortcuts entry point for a new chat.
struct NewChatIntent: AppIntent {
    static var title: LocalizedStringResource = "New Ciaobot Chat"
    static var description = IntentDescription("Open Ciaobot ready to start a new chat.")
    static var openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        QuickActionDispatcher.shared.submit(.chat, server: nil)
        return .result()
    }
}
