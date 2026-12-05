import CryptoKit
import Foundation

/// The extension gets display names and expiring snapshots, never a cookie,
/// a web-store identifier or an address it could make requests to.
public struct WidgetServerChoice: Codable, Equatable, Identifiable {
    public static let thisMac = WidgetServerChoice(origin: "local-engine", label: "This Mac")
    public let id: String
    public let label: String
    public init(origin: String, label: String) {
        id = SHA256.hash(data: Data(origin.utf8)).map { String(format: "%02x", $0) }.joined()
        self.label = label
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
}
