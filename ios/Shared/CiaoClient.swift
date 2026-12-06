import Foundation

enum CiaoClientError: LocalizedError, Equatable {
    case signedOut
    case server(Int, String)
    case unreachable(String)
    case invalidResponse

    var errorDescription: String? {
        switch self {
        case .signedOut: return "Signed out. Open Ciaobot and sign in to this server again."
        case .server(let status, let message): return message.isEmpty ? "The server answered \(status)." : message
        case .unreachable(let reason): return "Can't reach the server. \(reason)"
        case .invalidResponse: return "The server sent something Ciaobot doesn't understand."
        }
    }
}

/// The few engine routes the native surfaces call, authenticated with the
/// session the web view signed in with. Requests send no `Origin`: the engine
/// accepts a state-changing request without one on the session alone, exactly
/// like any non-browser client.
struct CiaoClient {
    let server: Server
    var session: URLSession = .shared

    private var cookie: String? { SessionVault.cookieHeader(serverID: server.id) }

    var isSignedIn: Bool { cookie != nil }

    func chatFeed(limit: Int = 20) async throws -> ChatFeed {
        try await get("/api/menubar-chats", query: [URLQueryItem(name: "limit", value: String(limit)), URLQueryItem(name: "widget", value: "1")])
    }

    func taskGlance(workspace: String?) async throws -> TaskGlance {
        let projects = try await projects()
        guard let name = workspace ?? projects.first(where: { $0.isAuto && !$0.isSystem })?.workspace ?? projects.first?.workspace else { throw CiaoClientError.invalidResponse }
        let board: TaskGlance.Board = try await get("/api/tasks", query: [.init(name: "workspace", value: name)])
        guard board.workspace == name else { throw CiaoClientError.invalidResponse }
        let labels = projects.filter { $0.workspace == name }.map { ($0.id, $0.name) }
        var glance = TaskGlance(board: board, projects: Dictionary(labels, uniquingKeysWith: { first, _ in first }))
        do { glance.workspaceColor = try await workspaces().first { $0.name == name }?.color }
        catch CiaoClientError.signedOut { throw CiaoClientError.signedOut }
        catch { /* Older engines can return the board without workspace colours. */ }
        return glance
    }

    struct Workspace: Decodable { let name: String; let color: String? }

    func workspaces() async throws -> [Workspace] {
        struct ListResponse: Decodable { let workspaces: [Workspace] }
        let response: ListResponse = try await get("/api/workspaces")
        return response.workspaces
    }

    func projects() async throws -> [ProjectSummary] {
        try await get("/api/projects")
    }

    /// The project a new chat lands in when nothing else was chosen: the
    /// primary workspace's General project, as Home does.
    func defaultProject() async throws -> ProjectSummary? {
        let list = try await projects().filter { !$0.isSystem }
        return list.first { $0.isAuto && $0.name == "General" } ?? list.first
    }

    struct CreatedChat: Decodable { let chat_id: String }

    func createChat(projectID: String, title: String) async throws -> String {
        let body = try JSONSerialization.data(withJSONObject: ["title": title])
        let created: CreatedChat = try await send("POST", "/api/projects/\(escape(projectID))/chats", json: body)
        guard ChatSummary.isValidID(created.chat_id) else { throw CiaoClientError.invalidResponse }
        return created.chat_id
    }

    struct Upload {
        let filename: String
        let mimeType: String
        let data: Data
        var isImage: Bool { mimeType.hasPrefix("image/") }
    }

    struct FileRef: Decodable { let ref: String; let name: String? }
    private struct ImageResult: Decodable { let ref: String?; let file_ref: FileRef?; let error: String? }
    private struct AttachmentResult: Decodable { let file_refs: [FileRef]; let errors: [[String: String]]? }

    /// Images go to the image store (they reach the model as images); every
    /// other file becomes a chat attachment referenced from the prompt.
    func upload(_ files: [Upload], chatID: String) async throws -> (images: [String], fileRefs: [FileRef]) {
        var images: [String] = []
        var refs: [FileRef] = []
        let pictures = files.filter(\.isImage)
        let others = files.filter { !$0.isImage }
        if !pictures.isEmpty {
            let results: [ImageResult] = try await multipart("/api/chats/\(escape(chatID))/images", files: pictures)
            for result in results {
                if let ref = result.ref { images.append(ref) }
                if let fileRef = result.file_ref { refs.append(fileRef) }
            }
        }
        if !others.isEmpty {
            let result: AttachmentResult = try await multipart("/api/chats/\(escape(chatID))/attachments", files: others)
            refs += result.file_refs
        }
        return (images, refs)
    }

    struct PromptResult: Decodable { let ok: Bool? }

    func sendPrompt(_ prompt: String, chatID: String, images: [String] = []) async throws {
        let body = try JSONSerialization.data(withJSONObject: ["prompt": prompt, "images": images])
        let _: PromptResult = try await send("POST", "/api/chats/\(escape(chatID))/prompt", json: body)
    }

    func markRead(chatID: String) async throws {
        let _: PromptResult = try await send("POST", "/api/chats/\(escape(chatID))/read", json: Data("{}".utf8))
    }

    // MARK: - Transport

    private func escape(_ segment: String) -> String {
        segment.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_"))) ?? segment
    }

    private func request(_ method: String, _ path: String, query: [URLQueryItem] = []) throws -> URLRequest {
        guard let cookie else { throw CiaoClientError.signedOut }
        var request = URLRequest(url: server.origin.url(path: path, query: query), timeoutInterval: 20)
        request.httpMethod = method
        request.httpShouldHandleCookies = false
        request.setValue(cookie, forHTTPHeaderField: "Cookie")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        return request
    }

    private func get<T: Decodable>(_ path: String, query: [URLQueryItem] = []) async throws -> T {
        try await perform(request("GET", path, query: query))
    }

    private func send<T: Decodable>(_ method: String, _ path: String, json: Data) async throws -> T {
        var request = try request(method, path)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = json
        return try await perform(request)
    }

    private func multipart<T: Decodable>(_ path: String, files: [Upload]) async throws -> T {
        var request = try request("POST", path)
        request.timeoutInterval = 300
        let boundary = "ciaobot-\(UUID().uuidString)"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        var body = Data()
        for (index, file) in files.enumerated() {
            let name = file.filename.replacingOccurrences(of: "\"", with: "'").replacingOccurrences(of: "\r", with: "").replacingOccurrences(of: "\n", with: "")
            body.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\(index)\"; filename=\"\(name)\"\r\nContent-Type: \(file.mimeType)\r\n\r\n".utf8))
            body.append(file.data)
            body.append(Data("\r\n".utf8))
        }
        body.append(Data("--\(boundary)--\r\n".utf8))
        let (data, response) = try await transfer { try await session.upload(for: request, from: body) }
        return try decode(data, response)
    }

    private func perform<T: Decodable>(_ request: URLRequest) async throws -> T {
        let (data, response) = try await transfer { try await session.data(for: request) }
        return try decode(data, response)
    }

    private func transfer(_ work: () async throws -> (Data, URLResponse)) async throws -> (Data, URLResponse) {
        do { return try await work() }
        catch let error as URLError { throw CiaoClientError.unreachable(error.localizedDescription) }
    }

    private func decode<T: Decodable>(_ data: Data, _ response: URLResponse) throws -> T {
        guard let http = response as? HTTPURLResponse else { throw CiaoClientError.invalidResponse }
        if http.statusCode == 401 {
            SessionVault.remove(serverID: server.id)
            throw CiaoClientError.signedOut
        }
        guard (200..<300).contains(http.statusCode) else {
            let message = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String ?? ""
            throw CiaoClientError.server(http.statusCode, String(message.prefix(300)))
        }
        do { return try JSONDecoder().decode(T.self, from: data) }
        catch { throw CiaoClientError.invalidResponse }
    }
}
