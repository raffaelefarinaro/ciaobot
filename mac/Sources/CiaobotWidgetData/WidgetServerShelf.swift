import CryptoKit
import Foundation

/// The extension gets display names and expiring snapshots, never a cookie,
/// a web-store identifier or an address it could make requests to.
public struct WidgetServerChoice: Codable, Equatable, Identifiable {
    public static var thisMac: WidgetServerChoice { WidgetServerChoice(origin: "local-engine", label: tr("This Mac")) }
    public let id: String
    public let label: String
    public init(origin: String, label: String) {
        id = Self.identifier(origin)
        self.label = label
    }
    static func identifier(_ value: String) -> String {
        SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}
public struct WidgetServerShelf: Codable {
    public var choices: [WidgetServerChoice] = []
    public var snapshots: [String: WidgetSnapshot] = [:]
    public init() {}
    public static func file() -> URL? { WidgetSnapshot.file()?.deletingLastPathComponent().appendingPathComponent("widget-servers.json") }
    public static func demandFile(for id: String) -> URL? {
        guard id.utf8.count == 64, id.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else { return nil }
        return file()?.deletingLastPathComponent().appendingPathComponent("widget-request-" + id)
    }
    public static func read() -> Self {
        guard let url = file(), let data = try? Data(contentsOf: url), let shelf = try? JSONDecoder().decode(Self.self, from: data) else { return Self() }
        return shelf
    }

    public static func request(_ id: String) {
        if let url = demandFile(for: id) { try? Data().write(to: url, options: .atomic) }
    }

    public static func isRequested(_ id: String) -> Bool {
        guard let url = demandFile(for: id),
              let date = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate else { return false }
        return Date().timeIntervalSince(date) < 1800
    }

    public static func snapshot(serverID: String?) -> WidgetSnapshot? {
        if let serverID {
            let shelf = read()
            guard shelf.choices.contains(where: { $0.id == serverID }) else { return nil }
            request(serverID)
            return shelf.snapshots[serverID]
        }
        return WidgetSnapshot.file().flatMap { try? Data(contentsOf: $0) }
            .flatMap { try? JSONDecoder().decode(WidgetSnapshot.self, from: $0) }
    }
}
