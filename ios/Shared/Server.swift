import Foundation

struct Server: Identifiable, Codable, Hashable {
    let id: UUID
    let origin: ServerOrigin
    var label: String
    let addedAt: Date

    init(origin: ServerOrigin, label: String? = nil) {
        id = UUID()
        self.origin = origin
        self.label = Self.sanitized(label ?? "", origin: origin)
        addedAt = Date()
    }

    static func sanitized(_ raw: String, origin: ServerOrigin) -> String {
        let cleaned = raw.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) && $0.properties.generalCategory != .format }
        let text = String(String.UnicodeScalarView(cleaned)).trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? origin.defaultLabel : String(text.prefix(48))
    }
}

/// The saved servers, shared with the widgets and the share extension.
final class ServerStore {
    static let shared = ServerStore()
    private let key = "CiaobotServers"
    private let selectedKey = "CiaobotSelectedServer"
    private let defaults: UserDefaults

    init(defaults: UserDefaults = AppGroup.defaults) {
        self.defaults = defaults
    }

    var servers: [Server] {
        guard let data = defaults.data(forKey: key),
              let list = try? JSONDecoder().decode([Server].self, from: data) else { return [] }
        return list
    }

    var selectedID: UUID? {
        get { defaults.string(forKey: selectedKey).flatMap(UUID.init(uuidString:)) }
        set { defaults.set(newValue?.uuidString, forKey: selectedKey) }
    }

    var selected: Server? {
        let list = servers
        return list.first { $0.id == selectedID } ?? list.first
    }

    /// Only an unscoped link may follow the server currently open in the app.
    func linkTarget(_ id: UUID?) -> Server? {
        if let id { return server(id: id) }
        return selected
    }

    func server(id: UUID) -> Server? { servers.first { $0.id == id } }

    @discardableResult
    func add(_ origin: ServerOrigin) -> Server {
        if let existing = servers.first(where: { $0.origin == origin }) { return existing }
        let server = Server(origin: origin)
        save(servers + [server])
        return server
    }

    func rename(_ id: UUID, to label: String) {
        save(servers.map { server in
            guard server.id == id else { return server }
            var copy = server
            copy.label = Server.sanitized(label, origin: server.origin)
            return copy
        })
    }

    func remove(_ id: UUID) {
        save(servers.filter { $0.id != id })
        SessionVault.remove(serverID: id)
        if selectedID == id { selectedID = servers.first?.id }
    }

    func move(from source: IndexSet, to destination: Int) {
        var list = servers
        list.move(fromOffsets: source, toOffset: destination)
        save(list)
    }

    private func save(_ list: [Server]) {
        if let data = try? JSONEncoder().encode(list) { defaults.set(data, forKey: key) }
    }
}
