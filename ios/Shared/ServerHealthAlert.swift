import Foundation

/// Validation and bounds for server health alerts, shared by the live event
/// stream and the `/api/server/alerts` catch-up route. Both payloads come from
/// the engine; malformed alerts are ignored before they can reach notifications.
enum ServerHealthAlertRules {
    static let maxTitleLength = 120
    static let maxBodyLength = 500

    static func isValidEventID(_ id: String) -> Bool {
        id.utf8.count == 32 && id.utf8.allSatisfy { byte in
            (48...57).contains(byte) || (97...102).contains(byte)
        }
    }

    static func sanitize(_ raw: String, limit: Int) -> String {
        let cleaned = raw.unicodeScalars.filter {
            !CharacterSet.controlCharacters.contains($0) && $0.properties.generalCategory != .format
        }
        let text = String(String.UnicodeScalarView(cleaned)).trimmingCharacters(in: .whitespacesAndNewlines)
        return String(text.prefix(limit))
    }

    static func payload(eventID: String, title: String, body: String) -> (eventID: String, title: String, body: String)? {
        guard isValidEventID(eventID) else { return nil }
        let cleanTitle = sanitize(title, limit: maxTitleLength)
        let cleanBody = sanitize(body, limit: maxBodyLength)
        guard !cleanTitle.isEmpty, !cleanBody.isEmpty else { return nil }
        return (eventID.lowercased(), cleanTitle, cleanBody)
    }
}

/// One entry from `GET /api/server/alerts`; only present while an incident is
/// active.
struct ServerAlert: Decodable, Equatable {
    let eventID: String
    let title: String
    let body: String
    let time: String

    private enum CodingKeys: String, CodingKey {
        case eventID = "event_id", title, body, time
    }

    init(eventID: String, title: String, body: String, time: String) {
        self.eventID = eventID
        self.title = title
        self.body = body
        self.time = time
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        let rawID = try values.decode(String.self, forKey: .eventID)
        let rawTitle = try values.decode(String.self, forKey: .title)
        let rawBody = try values.decode(String.self, forKey: .body)
        let decodedTime = try values.decode(String.self, forKey: .time)
        guard let clean = ServerHealthAlertRules.payload(eventID: rawID, title: rawTitle, body: rawBody),
              ChatSummary.parseTimestamp(decodedTime) != nil else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Invalid server alert"))
        }
        eventID = clean.eventID
        title = clean.title
        body = clean.body
        time = decodedTime
    }
}

struct ServerAlerts: Decodable, Equatable {
    let enabled: Bool
    let available: Bool
    let latest: ServerAlert?
}

/// Remembers which server+event alerts were already posted, so the live stream
/// and the background/catch-up route never notify twice for the same incident.
final class ServerHealthAlertDedup {
    static let shared = ServerHealthAlertDedup()
    private let defaults: UserDefaults
    private let key = "CiaobotSeenServerHealthAlerts"
    private let limit: Int

    init(defaults: UserDefaults = AppGroup.defaults, limit: Int = 100) {
        self.defaults = defaults
        self.limit = max(1, limit)
    }

    func claim(serverID: UUID, eventID: String) -> Bool {
        let token = "\(serverID.uuidString.lowercased())/\(eventID.lowercased())"
        var seen = defaults.stringArray(forKey: key) ?? []
        if seen.contains(token) { return false }
        seen.append(token)
        if seen.count > limit { seen.removeFirst(seen.count - limit) }
        defaults.set(seen, forKey: key)
        return true
    }
}
