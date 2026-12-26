import AppIntents
import Foundation

public enum QuickAction: String, CaseIterable {
    case chat, voice, dictate

    public var label: String {
        switch self {
        case .chat: tr("New chat")
        case .voice: tr("Voice")
        case .dictate: tr("Dictate")
        }
    }

    public var symbol: String {
        switch self {
        case .chat: "square.and.pencil"
        case .voice: "waveform"
        case .dictate: "mic"
        }
    }
}

/// Linked into both executables. Only the foreground app installs the handler.
/// No reusable microphone request crosses the App Group or a URL.
public struct QuickActionIntent: AppIntent {
    public static let title: LocalizedStringResource = "Open Quick Action"
    public static let openAppWhenRun = true
    public static let isDiscoverable = false
    public static let authenticationPolicy: IntentAuthenticationPolicy = .requiresLocalDeviceAuthentication

    @Parameter(title: "Action") public var action: String
    @Parameter(title: "Server") public var server: String
    // A cold launch can deliver perform() before the app delegate installs
    // its handler. Keep only the newest tap and never extend its deadline.
    @MainActor private static var pending: (QuickAction, String, ContinuousClock.Instant)?
    @MainActor public static var open: ((QuickAction, String, ContinuousClock.Instant) -> Void)? {
        didSet { deliver() }
    }

    @MainActor private static func deliver() {
        guard let open, let (action, server, deadline) = pending else { return }
        pending = nil
        if .now < deadline { open(action, server, deadline) }
    }

    public init() {}
    public init(_ action: QuickAction, server: String) {
        self.action = action.rawValue
        self.server = server
    }

    @MainActor public func perform() async throws -> some IntentResult {
        if let action = QuickAction(rawValue: action), !server.isEmpty {
            Self.pending = (action, server, .now + .seconds(15))
            Self.deliver()
        }
        return .result()
    }
}
