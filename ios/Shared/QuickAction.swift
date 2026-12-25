import AppIntents
import Foundation

enum QuickAction: String, AppEnum {
    case chat, voice, dictate

    static let widgetKind = "CiaobotQuickActions"
    static var typeDisplayRepresentation: TypeDisplayRepresentation = "Quick Action"
    static var caseDisplayRepresentations: [Self: DisplayRepresentation] = [
        .chat: "New chat", .voice: "Voice", .dictate: "Dictate"
    ]

    var label: String {
        switch self {
        case .chat: tr("New chat")
        case .voice: tr("Voice")
        case .dictate: tr("Dictate")
        }
    }

    var symbol: String {
        switch self {
        case .chat: "square.and.pencil"
        case .voice: "waveform"
        case .dictate: "mic"
        }
    }

    var explanation: String {
        switch self {
        case .chat: tr("Open a blank chat ready to type.")
        case .voice: tr("Start a hands-free conversation with Ciaobot.")
        case .dictate: tr("Dictate an editable draft without sending it.")
        }
    }
}

/// An intent can arrive before SwiftUI constructs its first scene. Keep only
/// the latest launch in process, without extending its microphone deadline.
@MainActor
final class QuickActionDispatcher {
    static let shared = QuickActionDispatcher()
    typealias Handler = (QuickAction, UUID?, ContinuousClock.Instant) -> Void
    private var handler: Handler?
    private var pending: (QuickAction, UUID?, ContinuousClock.Instant)?

    func submit(_ action: QuickAction, server: UUID?, deadline: ContinuousClock.Instant = .now + .seconds(15)) {
        if let handler { handler(action, server, deadline) }
        else { pending = (action, server, deadline) }
    }

    func install(_ handler: @escaping Handler) {
        self.handler = handler
        if let (action, server, deadline) = pending {
            pending = nil
            handler(action, server, deadline)
        }
    }
}

/// Runs in the foreground app. No URL or App Group flag grants capture.
struct QuickActionIntent: AppIntent {
    static var title: LocalizedStringResource = "Ciaobot Quick Action"
    static var openAppWhenRun = true
    static var isDiscoverable = false
    static var authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    @Parameter(title: "Action") var action: QuickAction
    @Parameter(title: "Server") var server: ServerEntity?

    init() {}
    init(_ action: QuickAction, server: Server? = nil) {
        self.action = action
        self.server = server.map(ServerEntity.init)
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        QuickActionDispatcher.shared.submit(action, server: server?.id)
        return .result()
    }
}
