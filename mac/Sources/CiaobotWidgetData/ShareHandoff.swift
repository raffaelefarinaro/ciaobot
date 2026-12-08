import Foundation

/// The Share extension's mailbox in the App Group, the same channel the
/// widgets use: the sandboxed extension never holds a cookie or a server
/// address. It writes a request (and the shared files) into
/// `<group>/share/<request id>/`, and the running app answers in the same
/// folder after doing the work with its own sign-in for that server.
///
/// Layout of one request folder:
/// - `files/0` … `files/9`: staged copies of the shared files
/// - `request.json`: written last, so a reader only ever sees a whole request
/// - `response.json`: the app's answer, rewritten as the state advances
public enum ShareHandoff {
    /// Posted (Darwin notification) by the extension after writing a request.
    public static let requestNotification = "local.ciaobot.mac.share.request"
    /// Opened when the app does not pick a request up: it launches the app,
    /// which drains the mailbox. Carries no data.
    public static let wakeURL = URL(string: "\(WidgetLink.scheme)://share")!
    /// A request the app has not picked up by then is ignored and pruned.
    public static let requestLifetime: TimeInterval = 10 * 60
    /// Leftover folders (an extension that was closed mid-way) are removed
    /// after this long.
    public static let folderLifetime: TimeInterval = 60 * 60

    public static func isWakeURL(_ url: URL) -> Bool {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return false }
        return parts.scheme == WidgetLink.scheme && parts.host == "share"
            && (parts.percentEncodedPath.isEmpty || parts.percentEncodedPath == "/")
            && parts.query == nil && parts.fragment == nil && parts.user == nil && parts.port == nil
    }

    /// `<group>/share`, or nil in a build without the App Group (unsigned or
    /// ad-hoc), which therefore cannot share.
    public static func directory(in bundle: Bundle = .main) -> URL? {
        WidgetSnapshot.file(in: bundle)?.deletingLastPathComponent()
            .appendingPathComponent("share", isDirectory: true)
    }

    public static let requestFile = "request.json"
    public static let responseFile = "response.json"
    /// Created exclusively by the app copy that takes a request, so two
    /// running copies never both send it. A retry removes it.
    public static let claimFile = "claim"
    public static let maxRequestBytes = 4 * 1024 * 1024
    public static let filesFolder = "files"

    /// Staged file names are the item's index, nothing a request could use
    /// to point outside its own folder.
    public static func isValidStagedName(_ name: String) -> Bool {
        guard let index = Int(name), String(index) == name else { return false }
        return (0..<ShareLimits.maxItems).contains(index)
    }
}

public struct ShareServer: Codable, Equatable, Identifiable {
    /// The widget shelf's server id: a hash of the origin, never the address.
    public let id: String
    public let label: String

    public init(id: String, label: String) {
        self.id = id
        self.label = label
    }
}

public struct ShareProject: Codable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let workspace: String

    public init(id: String, name: String, workspace: String) {
        self.id = id
        self.name = name
        self.workspace = workspace
    }
}

public struct ShareRequest: Codable, Equatable {
    public enum Kind: String, Codable { case catalog, send }

    public struct Item: Codable, Equatable {
        public enum Kind: String, Codable { case text, link, file }
        public let kind: Kind
        public let text: String?
        public let filename: String?
        public let mimeType: String?
        public let staged: String?

        public static func text(_ value: String) -> Item { .init(kind: .text, text: value, filename: nil, mimeType: nil, staged: nil) }
        public static func link(_ value: String) -> Item { .init(kind: .link, text: value, filename: nil, mimeType: nil, staged: nil) }
        public static func file(filename: String, mimeType: String, staged: String) -> Item {
            .init(kind: .file, text: nil, filename: filename, mimeType: mimeType, staged: staged)
        }
    }

    public let id: UUID
    public let kind: Kind
    public let createdAt: Date
    /// For a catalog, the server whose projects to list (nil: the app's own).
    public let serverID: String?
    public let projectID: String?
    public let note: String?
    public let items: [Item]?

    public static func catalog(id: UUID = UUID(), serverID: String?, now: Date = Date()) -> ShareRequest {
        .init(id: id, kind: .catalog, createdAt: now, serverID: serverID, projectID: nil, note: nil, items: nil)
    }

    public static func send(id: UUID, serverID: String, projectID: String, note: String, items: [Item],
                            now: Date = Date()) -> ShareRequest {
        .init(id: id, kind: .send, createdAt: now, serverID: serverID, projectID: projectID, note: note, items: items)
    }
}

public struct ShareResponse: Codable, Equatable {
    public enum State: String, Codable { case accepted, catalog, sent, failed }

    public let state: State
    public var servers: [ShareServer]?
    public var serverID: String?
    public var projects: [ShareProject]?
    public var defaultProjectID: String?
    /// Why the selected server's projects could not be listed.
    public var problem: String?
    public var chatID: String?
    public var message: String?
    public var failures: [ShareFailure]?
    public var notices: [String]?

    public init(state: State) { self.state = state }

    public static let accepted = ShareResponse(state: .accepted)

    public static func failed(_ message: String, failures: [ShareFailure] = []) -> ShareResponse {
        var response = ShareResponse(state: .failed)
        response.message = message
        response.failures = failures.isEmpty ? nil : failures
        return response
    }
}

/// File operations on one request folder, used by both sides.
public struct ShareMailbox {
    public let root: URL

    public init(root: URL) { self.root = root }

    public func folder(_ id: UUID) -> URL {
        root.appendingPathComponent(id.uuidString.lowercased(), isDirectory: true)
    }

    public func filesFolder(_ id: UUID) -> URL {
        folder(id).appendingPathComponent(ShareHandoff.filesFolder, isDirectory: true)
    }

    public func makeFolder(_ id: UUID) throws -> URL {
        let url = filesFolder(id)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        return folder(id)
    }

    public func write(_ request: ShareRequest) throws {
        _ = try makeFolder(request.id)
        let data = try Self.encoder.encode(request)
        try data.write(to: folder(request.id).appendingPathComponent(ShareHandoff.requestFile), options: .atomic)
    }

    public func write(_ response: ShareResponse, for id: UUID) throws {
        let data = try Self.encoder.encode(response)
        try data.write(to: folder(id).appendingPathComponent(ShareHandoff.responseFile), options: .atomic)
    }

    public func response(for id: UUID) -> ShareResponse? {
        let url = folder(id).appendingPathComponent(ShareHandoff.responseFile)
        guard let data = Self.readRegularFile(url, limit: 1024 * 1024) else { return nil }
        return try? Self.decoder.decode(ShareResponse.self, from: data)
    }

    public func request(at folder: URL) -> ShareRequest? {
        guard Self.isRealDirectory(folder),
              let data = Self.readRegularFile(folder.appendingPathComponent(ShareHandoff.requestFile),
                                              limit: ShareHandoff.maxRequestBytes),
              let request = try? Self.decoder.decode(ShareRequest.self, from: data),
              folder.lastPathComponent == request.id.uuidString.lowercased() else { return nil }
        return request
    }

    public func remove(_ id: UUID) {
        try? FileManager.default.removeItem(at: folder(id))
    }

    /// Takes a request for this process: true only for the first caller.
    public func claim(_ id: UUID) -> Bool {
        guard Self.isRealDirectory(folder(id)) else { return false }
        let descriptor = open(folder(id).appendingPathComponent(ShareHandoff.claimFile).path,
                              O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard descriptor >= 0 else { return false }
        close(descriptor)
        return true
    }

    /// Clears the answer and the claim so the same folder can be sent again.
    public func resetForRetry(_ id: UUID) {
        for name in [ShareHandoff.requestFile, ShareHandoff.responseFile, ShareHandoff.claimFile] {
            try? FileManager.default.removeItem(at: folder(id).appendingPathComponent(name))
        }
    }

    /// Request folders currently in the mailbox, oldest first.
    public func pendingFolders() -> [URL] {
        let keys: [URLResourceKey] = [.isDirectoryKey, .isSymbolicLinkKey, .creationDateKey]
        let entries = (try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: keys,
                                                                    options: [.skipsHiddenFiles])) ?? []
        return entries.filter { url in
            guard let values = try? url.resourceValues(forKeys: Set(keys)),
                  values.isDirectory == true, values.isSymbolicLink != true,
                  UUID(uuidString: url.lastPathComponent) != nil else { return false }
            return true
        }.sorted {
            let left = (try? $0.resourceValues(forKeys: [.creationDateKey]).creationDate) ?? .distantPast
            let right = (try? $1.resourceValues(forKeys: [.creationDateKey]).creationDate) ?? .distantPast
            return left < right
        }
    }

    /// Reads a staged file of a request: a regular file (never a link) inside
    /// that request's own `files/` folder, within the size limit.
    public func stagedFile(_ name: String, request id: UUID) -> Data? {
        guard ShareHandoff.isValidStagedName(name), Self.isRealDirectory(folder(id)),
              Self.isRealDirectory(filesFolder(id)) else { return nil }
        return Self.readRegularFile(filesFolder(id).appendingPathComponent(name), limit: ShareLimits.maxFileBytes)
    }

    /// A directory itself, not a link to one (the app is not sandboxed, so a
    /// linked folder could point anywhere).
    static func isRealDirectory(_ url: URL) -> Bool {
        var info = stat()
        return lstat(url.path, &info) == 0 && (info.st_mode & S_IFMT) == S_IFDIR
    }

    static func readRegularFile(_ url: URL, limit: Int) -> Data? {
        // O_NONBLOCK: a FIFO planted under the name must not hang the reader.
        let descriptor = open(url.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard descriptor >= 0 else { return nil }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        var info = stat()
        guard fstat(descriptor, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG,
              info.st_size <= off_t(limit) else { return nil }
        guard let data = try? handle.readToEnd() ?? Data(), data.count <= limit else { return nil }
        return data
    }

    static let encoder: JSONEncoder = {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        return encoder
    }()

    static let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        return decoder
    }()
}
