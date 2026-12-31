import Foundation

/// One parsed `/ws/events` payload; the same subset the Mac app reads.
enum ChatEvent: Equatable {
    case snapshot(Set<String>)
    case streamingStarted(String)
    case streamingDone(String)
    case resultReady(chatID: String, title: String, snippet: String, workspace: String, memoryPass: Bool, quietLoopRun: Bool, eventID: String? = nil)
    case chatRead(String)
    /// A task board changed (`tasks_changed`); the workspace's display name.
    case tasksChanged(workspace: String)
    case serverHealthAlert(eventID: String, title: String, body: String)
    case ignored

    static func decode(_ data: Data) -> ChatEvent? {
        guard data.count <= 512 * 1024,
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = object["type"] as? String else { return nil }
        func chatID() -> String? {
            (object["chat_id"] as? String).flatMap { ChatSummary.isValidID($0) ? $0 : nil }
        }
        func flag(_ key: String) -> Bool {
            (object[key] as? NSNumber).map { CFGetTypeID($0) == CFBooleanGetTypeID() && $0.boolValue } ?? false
        }
        func text(_ key: String, _ limit: Int) -> String { String((object[key] as? String ?? "").prefix(limit)) }
        switch type {
        case "snapshot":
            guard let streams = object["active_streams"] as? [Any] else { return nil }
            let ids = streams.prefix(500).compactMap { ($0 as? [String: Any])?["chat_id"] as? String }.filter(ChatSummary.isValidID)
            return .snapshot(Set(ids))
        case "chat_streaming_started": return chatID().map(ChatEvent.streamingStarted)
        case "chat_streaming_done": return chatID().map(ChatEvent.streamingDone)
        case "chat_read": return chatID().map(ChatEvent.chatRead)
        case "tasks_changed":
            guard let workspace = object["workspace"] as? String, !workspace.isEmpty, workspace.count <= 200 else { return .ignored }
            return .tasksChanged(workspace: workspace)
        case "chat_result_ready":
            guard let id = chatID() else { return nil }
            return .resultReady(chatID: id, title: text("title", 512), snippet: text("snippet", 2048),
                                workspace: text("workspace", 256), memoryPass: flag("memory_pass"), quietLoopRun: flag("quiet_loop_run"), eventID: object["event_id"] as? String)
        case "server_health_alert":
            guard let rawID = object["event_id"] as? String,
                  let rawTitle = object["title"] as? String,
                  let rawBody = object["body"] as? String,
                  let alert = ServerHealthAlertRules.payload(eventID: rawID, title: rawTitle, body: rawBody) else { return .ignored }
            return .serverHealthAlert(eventID: alert.eventID, title: alert.title, body: alert.body)
        default: return .ignored
        }
    }
}

/// The authenticated `/ws/events` socket for one server, reconnecting with
/// backoff while the app is active. A 401/403 handshake means the session is
/// gone, which stops the loop instead of hammering the server.
@MainActor
final class EventStream {
    enum Status: Equatable { case connecting, live, offline, signedOut }

    var onEvent: ((ChatEvent) -> Void)?
    var onStatus: ((Status) -> Void)?

    private let server: Server
    private var task: URLSessionWebSocketTask?
    private var stopped = false
    private var attempt = 0
    private let session = URLSession(configuration: .ephemeral)

    init(server: Server) { self.server = server }

    func start() {
        stopped = false
        connect()
    }

    func stop() {
        stopped = true
        task?.cancel(with: .goingAway, reason: nil)
        task = nil
    }

    private func connect() {
        guard !stopped else { return }
        guard let cookie = SessionVault.cookieHeader(serverID: server.id) else {
            onStatus?(.signedOut)
            return
        }
        onStatus?(.connecting)
        var request = URLRequest(url: server.origin.webSocketURL(path: "/ws/events"))
        request.setValue(cookie, forHTTPHeaderField: "Cookie")
        // The engine checks every WebSocket handshake for same-origin.
        request.setValue(server.origin.description, forHTTPHeaderField: "Origin")
        let task = session.webSocketTask(with: request)
        self.task = task
        task.resume()
        receive(task)
    }

    private func receive(_ task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            Task { @MainActor in
                guard let self, self.task === task else { return }
                switch result {
                case .success(let message):
                    self.attempt = 0
                    self.onStatus?(.live)
                    let data: Data? = switch message {
                    case .string(let text): Data(text.utf8)
                    case .data(let data): data
                    @unknown default: nil
                    }
                    if let data, let event = ChatEvent.decode(data) { self.onEvent?(event) }
                    self.receive(task)
                case .failure:
                    let status = (task.response as? HTTPURLResponse)?.statusCode
                    if status == 401 || status == 403 {
                        self.onStatus?(.signedOut)
                        return
                    }
                    self.onStatus?(.offline)
                    self.scheduleReconnect()
                }
            }
        }
    }

    private func scheduleReconnect() {
        guard !stopped else { return }
        attempt += 1
        let delay = min(30.0, pow(2.0, Double(min(attempt, 5))))
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            self?.connect()
        }
    }
}
