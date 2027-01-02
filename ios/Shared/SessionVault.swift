import Foundation
import OSLog
import Security

let ciaoLog = Logger(subsystem: "com.raffaelefarinaro.ciaobot", category: "app")

/// The `ciao_session` cookie each server issued to the app's web view, kept
/// in the App Group keychain so the widgets, the share extension and intents
/// act with the same sign-in. Nothing else is stored: no password, no URL.
enum SessionVault {
    static let cookieName = "ciao_session"
    private static let service = "ciaobot.session"

    struct Session: Codable, Equatable {
        let value: String
        let expires: Date?

        var isExpired: Bool { expires.map { $0 <= Date() } ?? false }
    }

    static func session(serverID: UUID) -> Session? {
        var query = baseQuery(serverID)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data,
              let session = try? JSONDecoder().decode(Session.self, from: data),
              !session.isExpired else { return nil }
        return session
    }

    static func save(_ session: Session, serverID: UUID) {
        guard let data = try? JSONEncoder().encode(session) else { return }
        // A replacement sign-in may arrive without a logout callback, e.g.
        // after the previous cookie expired while the app was suspended.
        if self.session(serverID: serverID)?.value != session.value {
            clearWidgetData(serverID: serverID)
        }
        let query = baseQuery(serverID)
        let update = [kSecValueData as String: data]
        let updated = SecItemUpdate(query as CFDictionary, update as CFDictionary)
        if updated == errSecItemNotFound {
            var add = query
            add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
            let added = SecItemAdd(add as CFDictionary, nil)
            if added != errSecSuccess { ciaoLog.error("Keychain add failed: \(added)") }
        } else if updated != errSecSuccess {
            ciaoLog.error("Keychain update failed: \(updated)")
        }
    }

    static func remove(serverID: UUID) {
        SecItemDelete(baseQuery(serverID) as CFDictionary)
        clearWidgetData(serverID: serverID)
    }

    private static func clearWidgetData(serverID: UUID) {
        if let root = WidgetCache.root(serverID) { try? FileManager.default.removeItem(at: root) }
        // Remove legacy server-only chat data on sign-out or replacement.
        WidgetSnapshot.remove(serverID: serverID)
    }

    static func cookieHeader(serverID: UUID) -> String? {
        session(serverID: serverID).map { "\(cookieName)=\($0.value)" }
    }

    private static func baseQuery(_ serverID: UUID) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: serverID.uuidString,
        ]
        if let group = AppGroup.identifier { query[kSecAttrAccessGroup as String] = group }
        return query
    }
}
