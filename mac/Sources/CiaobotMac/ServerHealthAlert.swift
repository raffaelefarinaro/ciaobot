import Foundation

/// Validation and bounds for server health alerts delivered on `/ws/events`.
/// The payload is server-supplied input: only a lowercase 32-character UUID
/// hex event id and bounded, sanitized text may become a local notification.
enum ServerHealthAlertRules {
    static let maxTitleLength = 120
    static let maxBodyLength = 500

    /// The engine publishes `uuid4().hex`, which is exactly 32 lowercase hex
    /// digits. Dashed UUIDs, uppercase hex, and any other shape are refused
    /// rather than normalized, so one incident cannot bypass deduplication by
    /// changing its spelling.
    static func isValidEventID(_ id: String) -> Bool {
        id.utf8.count == 32 && id.utf8.allSatisfy { byte in
            (48...57).contains(byte) || (97...102).contains(byte)
        }
    }

    static func payload(eventID: String, title: String, body: String) -> (eventID: String, title: String, body: String)? {
        guard isValidEventID(eventID) else { return nil }
        let cleanTitle = MenuTextSanitizer.sanitize(title, limit: maxTitleLength, fallback: "")
        let cleanBody = MenuTextSanitizer.sanitize(body, limit: maxBodyLength, fallback: "")
        guard !cleanTitle.isEmpty, !cleanBody.isEmpty else { return nil }
        return (eventID, cleanTitle, cleanBody)
    }
}

enum ServerHealthAlertNotification {
    static let categoryIdentifier = "CIAOBOT_SERVER_HEALTH"
    static let threadIdentifier = "ciaobot.server-health"
}

/// A server health alert's click target: the exact canonical origin whose
/// stream delivered it. The event id is validated and carried only for
/// diagnostics; navigation uses the server's fixed `/settings/advanced` route,
/// never a server-supplied URL.
struct ServerHealthAlertTarget: Equatable {
    let eventID: String
    let origin: String

    var isValid: Bool {
        guard ServerHealthAlertRules.isValidEventID(eventID),
              let parsed = Origin(origin),
              parsed.canonicalKey == origin else { return false }
        return true
    }
}

struct ServerHealthNotificationMessage: Equatable {
    let identifier: String
    let title: String
    let body: String
    let target: ServerHealthAlertTarget
}

/// Bounded, in-memory deduplication per origin and event id. The event stream
/// is live-only and has no backlog replay, so nothing here needs to survive a
/// relaunch; a reconnect in the same run cannot repeat the same alert.
final class ServerHealthAlertDeduplicator {
    private var seen = Set<String>()
    private var order: [String] = []
    private let limit: Int

    init(limit: Int = 256) {
        self.limit = max(1, limit)
    }

    func claim(origin: String, eventID: String) -> Bool {
        let token = origin + "\u{0}" + eventID
        guard seen.insert(token).inserted else { return false }
        order.append(token)
        while order.count > limit {
            let evicted = order.removeFirst()
            seen.remove(evicted)
        }
        return true
    }

    func reset() {
        seen.removeAll()
        order.removeAll()
    }
}

/// Opens the fixed Advanced settings page on the exact connected origin. The
/// URL is built from that origin, never from notification text, and goes
/// through the same `loadChatURL` seam as chat navigation so tests can observe
/// the exact load without a real window.
@MainActor
extension AppSessionStatus {
    @discardableResult
    func openAdvancedSettings(for expected: Origin) -> Bool {
        guard let origin = currentOrigin,
              origin.canonicalKey == expected.canonicalKey,
              let url = URL(string: "/settings/advanced", relativeTo: origin.url)?.absoluteURL,
              origin.navigation(url, userInitiated: false) == .inWindow,
              let webView else { return false }
        loadChatURL(webView, url)
        return true
    }
}
