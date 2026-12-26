import Foundation

/// Limits a Share menu enforces before anything reaches a server. They match
/// the iOS share extension: ten items, 50 MB each.
public enum ShareLimits {
    public static let maxItems = 10
    public static let maxFileBytes = 50 * 1024 * 1024
    /// The engine's image store refuses a larger picture
    /// (`MAX_IMAGE_SIZE_BYTES` in ciao/config.py). A bigger image is sent as a
    /// chat attachment instead, so it still reaches the agent as a file.
    public static let maxImageBytes = 10 * 1024 * 1024
    public static let maxTextCharacters = 100_000
    /// The note plus every shared text and link. The engine's default API
    /// body limit is 1 MiB; this keeps a prompt well under it.
    public static let maxPromptCharacters = 200_000
    /// What the engine's image store takes (`_ALLOWED_IMAGE_EXTENSIONS` in
    /// ciao/web/project_chats.py, plus HEIC/HEIF, which it converts). Any
    /// other picture (TIFF, BMP, SVG…) is sent as a chat attachment.
    public static let imageStoreExtensions: Set<String> = ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif"]
}

/// One file to upload into a new chat.
public struct ShareUpload: Equatable {
    public let filename: String
    public let mimeType: String
    public let data: Data

    public init(filename: String, mimeType: String, data: Data) {
        self.filename = filename
        self.mimeType = mimeType
        self.data = data
    }

    /// Images go to the image store (they reach the model as images) unless
    /// the store would refuse their size; every other file becomes a chat
    /// attachment referenced from the prompt.
    public var goesToImageStore: Bool {
        let ext = (filename as NSString).pathExtension.lowercased()
        let heif = ext == "heic" || ext == "heif"
        return mimeType.lowercased().hasPrefix("image/") && ShareLimits.imageStoreExtensions.contains(ext)
            && (heif || data.count <= ShareLimits.maxImageBytes)
    }
}

/// What was shared, in the order it was shared.
public enum ShareContent: Equatable {
    case text(String)
    case link(String)
    case file(ShareUpload)
}

/// A file the server did not take, named so the person can see which one.
public struct ShareFailure: Codable, Hashable {
    public let name: String
    public let reason: String

    public init(name: String, reason: String) {
        self.name = name
        self.reason = reason
    }
}

public struct ShareHTTPRequest: Equatable {
    public let method: String
    /// An absolute path on the server's origin, already percent-encoded.
    public let path: String
    public let contentType: String?
    public let body: Data?
    /// Uploads may take minutes; JSON calls are short.
    public let isUpload: Bool
}

public struct ShareHTTPResponse: Equatable {
    public let status: Int
    public let body: Data

    public init(status: Int, body: Data) {
        self.status = status
        self.body = body
    }
}

public enum ShareDeliveryError: Error, Equatable, LocalizedError {
    case signedOut
    case server(Int, String)
    case unreachable(String)
    case invalidResponse
    /// Some files were refused. Nothing was sent and the empty chat was
    /// removed, so the share can be retried as a whole.
    case files([ShareFailure])
    /// The chat and its files exist but the message was refused, or its
    /// outcome is unknown (the connection dropped). Never retried blindly.
    case promptRefused(chatID: String, reason: String)

    public var errorDescription: String? {
        switch self {
        case .signedOut: return tr("Signed out. Open Ciaobot and sign in to this server again.")
        case .server(let status, let message): return message.isEmpty ? tr("The server answered {status}.", ["status": status]) : message
        case .unreachable(let reason): return tr("Can't reach the server. {reason}", ["reason": reason])
        case .invalidResponse: return tr("The server sent something Ciaobot doesn't understand.")
        case .files(let failures):
            let names = failures.map(\.name).joined(separator: ", ")
            return failures.count == 1 ? tr("{names} could not be attached. Nothing was sent.", ["names": names])
                : tr("{n} files could not be attached ({names}). Nothing was sent.", ["n": failures.count, "names": names])
        case .promptRefused(_, let reason):
            return tr("The chat was created, but the message may not have been sent. {reason} Check the chat in Ciaobot before sharing again.", ["reason": reason])
        }
    }

    /// Fixed text for a transport failure: a system message can name the
    /// host, and this text is written into the App Group.
    public static func unreachable(code: URLError.Code) -> ShareDeliveryError {
        switch code {
        case .timedOut: return .unreachable(tr("The request timed out."))
        case .notConnectedToInternet, .networkConnectionLost, .dataNotAllowed:
            return .unreachable(tr("The network connection is offline."))
        case .cannotFindHost, .dnsLookupFailed: return .unreachable(tr("The server's name could not be found."))
        case .cannotConnectToHost: return .unreachable(tr("The server is not answering."))
        case .serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateHasUnknownRoot,
             .serverCertificateNotYetValid, .secureConnectionFailed, .clientCertificateRejected, .cancelled:
            return .unreachable(tr("The secure connection failed."))
        default: return .unreachable(tr("The connection failed."))
        }
    }
}

/// The share flow both Share menus use: create a chat in the chosen project,
/// upload pictures to `/images` and other files to `/attachments`, then send
/// one prompt that carries the image refs and lists the files as `ciao-drop:`
/// references. A file the server refuses stops the share before the prompt,
/// so a message never goes out silently without one of its files.
public struct ShareDelivery {
    public typealias Transport = (ShareHTTPRequest) async throws -> ShareHTTPResponse

    public struct Result: Equatable {
        public let chatID: String
        /// Non-blocking notes from the server, such as a HEIC photo that went
        /// in as a file because it could not be converted.
        public let notices: [String]
    }

    let transport: Transport

    public init(transport: @escaping Transport) {
        self.transport = transport
    }

    public func deliver(note: String, contents: [ShareContent], projectID: String,
                        fallbackTitle: String) async throws -> Result {
        var lines: [String] = []
        let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { lines.append(trimmed) }
        var uploads: [ShareUpload] = []
        for content in contents {
            switch content {
            case .text(let text): lines.append(text)
            case .link(let link): lines.append(link)
            case .file(let upload): uploads.append(upload)
            }
        }
        let titleSource = lines.first ?? uploads.first?.filename ?? ""
        let chatID = try await createChat(projectID: projectID,
                                          title: ShareTitle.make(from: titleSource, fallback: fallbackTitle))
        let uploaded: Uploaded
        do {
            uploaded = try await upload(uploads, chatID: chatID)
        } catch {
            // Nothing was sent; do not leave an empty chat behind.
            _ = try? await transport(.init(method: "DELETE", path: "/api/chats/\(Self.escape(chatID))",
                                           contentType: nil, body: nil, isUpload: false))
            throw error
        }
        if !uploaded.fileRefs.isEmpty {
            lines.append("Attached files:\n" + uploaded.fileRefs.map { "- \($0.name ?? "file"): ciao-drop:\($0.ref)" }
                .joined(separator: "\n"))
        }
        if lines.isEmpty {
            lines.append(uploaded.images.count == 1 ? "Here is an image." : "Here are some images.")
        }
        do {
            try await sendPrompt(lines.joined(separator: "\n\n"), chatID: chatID, images: uploaded.images)
        } catch let error as ShareDeliveryError {
            switch error {
            case .server(_, let message): throw ShareDeliveryError.promptRefused(chatID: chatID, reason: message)
            case .signedOut: throw error
            default: throw ShareDeliveryError.promptRefused(chatID: chatID, reason: error.errorDescription ?? "")
            }
        } catch {
            throw ShareDeliveryError.promptRefused(chatID: chatID, reason: "")
        }
        return Result(chatID: chatID, notices: uploaded.notices)
    }

    /// The projects a share can start a chat in (system projects hidden), and
    /// the one a new chat lands in when nothing else is chosen: the primary
    /// workspace's General project, as Home does.
    public func projects() async throws -> (projects: [ShareProject], defaultID: String?) {
        let visible = try await visibleProjects()
        let projects = visible.map { ShareProject(id: $0.project_id, name: $0.name, workspace: $0.workspace ?? "") }
        let general = visible.first(where: \.isGeneral)?.project_id
        return (projects, general ?? projects.first?.id)
    }

    /// A widget never falls back to another workspace or sends a prompt.
    public func createGeneralChat(workspace: String) async throws -> String? {
        guard let project = try await visibleProjects().first(where: { $0.workspace == workspace && $0.isGeneral })
        else { return nil }
        try Task.checkCancellation()
        return try await createChat(projectID: project.project_id, title: "New Chat")
    }

    private struct Summary: Decodable {
        let project_id: String
        let name: String
        let workspace: String?
        let is_auto: Bool?
        let is_system: Bool?
        var isGeneral: Bool { is_auto == true && name == "General" }
    }

    private func visibleProjects() async throws -> [Summary] {
        let data = try check(await transport(.init(method: "GET", path: "/api/projects", contentType: nil,
                                                   body: nil, isUpload: false)))
        guard let list = try? JSONDecoder().decode([Summary].self, from: data) else {
            throw ShareDeliveryError.invalidResponse
        }
        return list.filter { $0.is_system != true && !$0.project_id.isEmpty }
    }

    // MARK: - Steps

    struct FileRef: Decodable, Equatable {
        let ref: String
        let name: String?
    }

    struct Uploaded: Equatable {
        var images: [String] = []
        var fileRefs: [FileRef] = []
        var notices: [String] = []
    }

    private struct CreatedChat: Decodable { let chat_id: String }

    func createChat(projectID: String, title: String) async throws -> String {
        let body = try JSONSerialization.data(withJSONObject: ["title": title])
        let data = try await json("POST", "/api/projects/\(Self.escape(projectID))/chats", body: body)
        guard let created = try? JSONDecoder().decode(CreatedChat.self, from: data),
              Self.isValidChatID(created.chat_id) else { throw ShareDeliveryError.invalidResponse }
        return created.chat_id
    }

    func upload(_ files: [ShareUpload], chatID: String) async throws -> Uploaded {
        var result = Uploaded()
        var failures: [ShareFailure] = []
        let pictures = files.filter(\.goesToImageStore)
        let others = files.filter { !$0.goesToImageStore }
        if !pictures.isEmpty {
            let data = try await multipart("/api/chats/\(Self.escape(chatID))/images", files: pictures)
            let parsed = try Self.parseImageResults(data, files: pictures)
            result.images = parsed.images
            result.fileRefs += parsed.fileRefs
            result.notices += parsed.notices
            failures += parsed.failures
        }
        if !others.isEmpty {
            let data = try await multipart("/api/chats/\(Self.escape(chatID))/attachments", files: others)
            let parsed = try Self.parseAttachmentResults(data, files: others)
            result.fileRefs += parsed.fileRefs
            failures += parsed.failures
        }
        guard failures.isEmpty else { throw ShareDeliveryError.files(failures) }
        return result
    }

    func sendPrompt(_ prompt: String, chatID: String, images: [String]) async throws {
        let body = try JSONSerialization.data(withJSONObject: ["prompt": prompt, "images": images])
        _ = try await json("POST", "/api/chats/\(Self.escape(chatID))/prompt", body: body)
    }

    // MARK: - Response parsing

    struct ParsedImages: Equatable {
        var images: [String] = []
        var fileRefs: [FileRef] = []
        var notices: [String] = []
        var failures: [ShareFailure] = []
    }

    /// `/images` answers one entry per uploaded part, in order: a `ref`, a
    /// `file_ref` with a `notice` (a HEIC kept as a file), or an `error`. A
    /// part with no entry at all is a failure too, never a silent drop.
    static func parseImageResults(_ data: Data, files: [ShareUpload]) throws -> ParsedImages {
        struct Entry: Decodable {
            let ref: String?
            let file_ref: FileRef?
            let notice: String?
            let error: String?
        }
        guard let entries = try? JSONDecoder().decode([Entry].self, from: data) else {
            throw ShareDeliveryError.invalidResponse
        }
        var parsed = ParsedImages()
        for (index, file) in files.enumerated() {
            guard index < entries.count else {
                parsed.failures.append(.init(name: file.filename, reason: tr("The server did not accept this image.")))
                continue
            }
            let entry = entries[index]
            if let ref = entry.ref, !ref.isEmpty {
                parsed.images.append(ref)
            } else if let fileRef = entry.file_ref {
                parsed.fileRefs.append(fileRef)
                if let notice = entry.notice, !notice.isEmpty { parsed.notices.append("\(file.filename): \(notice)") }
            } else {
                parsed.failures.append(.init(name: file.filename,
                                             reason: Self.bounded(entry.error) ?? tr("The server did not accept this image.")))
            }
        }
        return parsed
    }

    /// `/attachments` answers `{file_refs, errors}`: successes in order and an
    /// error per refused file. Every file must be accounted for.
    static func parseAttachmentResults(_ data: Data, files: [ShareUpload]) throws -> (fileRefs: [FileRef], failures: [ShareFailure]) {
        struct Response: Decodable {
            let file_refs: [FileRef]
            let errors: [[String: String]]?
        }
        guard let response = try? JSONDecoder().decode(Response.self, from: data) else {
            throw ShareDeliveryError.invalidResponse
        }
        var failures = (response.errors ?? []).map {
            ShareFailure(name: Self.bounded($0["filename"]) ?? tr("file"),
                         reason: Self.bounded($0["error"]) ?? tr("The server did not accept this file."))
        }
        let missing = files.count - response.file_refs.count - failures.count
        if missing > 0 {
            failures.append(.init(name: missing == 1 ? tr("1 file") : tr("{n} files", ["n": missing]),
                                  reason: tr("The server did not accept the upload.")))
        }
        return (response.file_refs, failures)
    }

    // MARK: - Transport helpers

    private func json(_ method: String, _ path: String, body: Data) async throws -> Data {
        try check(await transport(.init(method: method, path: path, contentType: "application/json",
                                        body: body, isUpload: false)))
    }

    private func multipart(_ path: String, files: [ShareUpload]) async throws -> Data {
        let boundary = "ciaobot-\(UUID().uuidString)"
        return try check(await transport(.init(method: "POST", path: path,
                                               contentType: "multipart/form-data; boundary=\(boundary)",
                                               body: Self.multipartBody(files, boundary: boundary), isUpload: true)))
    }

    private func check(_ response: ShareHTTPResponse) throws -> Data {
        if response.status == 401 || response.status == 403 { throw ShareDeliveryError.signedOut }
        guard (200..<300).contains(response.status) else {
            let message = (try? JSONSerialization.jsonObject(with: response.body) as? [String: Any])?["error"] as? String
            throw ShareDeliveryError.server(response.status, Self.bounded(message) ?? "")
        }
        return response.body
    }

    static func multipartBody(_ files: [ShareUpload], boundary: String) -> Data {
        var body = Data()
        for (index, file) in files.enumerated() {
            let name = file.filename.replacingOccurrences(of: "\\", with: "_").replacingOccurrences(of: "\"", with: "'")
                .replacingOccurrences(of: "\r", with: "").replacingOccurrences(of: "\n", with: "")
            let type = file.mimeType.filter { !$0.isNewline }
            body.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\(index)\"; filename=\"\(name)\"\r\nContent-Type: \(type)\r\n\r\n".utf8))
            body.append(file.data)
            body.append(Data("\r\n".utf8))
        }
        body.append(Data("--\(boundary)--\r\n".utf8))
        return body
    }

    static func escape(_ segment: String) -> String {
        segment.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_"))) ?? segment
    }

    public static func isValidChatID(_ id: String) -> Bool {
        WidgetLink.isValidChatID(id)
    }

    /// Server text shown to a person: one line, bounded.
    static func bounded(_ text: String?) -> String? {
        guard let text else { return nil }
        let line = text.components(separatedBy: .newlines).joined(separator: " ")
            .trimmingCharacters(in: .whitespaces)
        guard !line.isEmpty else { return nil }
        return line.count > 300 ? String(line.prefix(299)) + "…" : line
    }
}
