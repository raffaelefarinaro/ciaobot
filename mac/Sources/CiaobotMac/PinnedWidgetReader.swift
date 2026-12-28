import CiaobotWidgetData
import Foundation
import WebKit

/// Reads only from a saved server's own persistent sign-in. Redirects, shared
/// cookies and shared credential storage are disabled for every request.
@MainActor
struct PinnedWidgetReader {
    enum Failure: Error { case signedOut, unavailable }
    let origin: Origin
    let store: WKWebsiteDataStore

    func read(workspace preference: String?) async throws -> WidgetContent {
        let cookies = await store.httpCookieStore.allCookies()
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForRequest = 12
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        func data(_ path: String, query: [URLQueryItem] = []) async throws -> Data {
            var parts = URLComponents(url: origin.url.appendingPathComponent(path), resolvingAgainstBaseURL: false)!
            parts.queryItems = query.isEmpty ? nil : query
            guard let url = parts.url, origin.navigation(url, userInitiated: false) == .inWindow else { throw Failure.unavailable }
            guard let header = SessionCookiePolicy.header(for: url, cookies: cookies) else { throw Failure.signedOut }
            var request = URLRequest(url: url)
            request.setValue(header, forHTTPHeaderField: "Cookie")
            let (bytes, response) = try await session.bytes(for: request, delegate: NoRedirect())
            guard let http = response as? HTTPURLResponse, http.url == url else { throw Failure.unavailable }
            if http.statusCode == 401 || http.statusCode == 403 { throw Failure.signedOut }
            guard http.statusCode == 200 else { throw Failure.unavailable }
            var body = Data()
            for try await byte in bytes {
                guard body.count < 512 * 1024 else { throw Failure.unavailable }
                body.append(byte)
            }
            return body
        }
        let raw = try await data("api/menubar-chats", query: [.init(name: "widget", value: "1"), .init(name: "limit", value: "20")])
        let feed = try ChatListPayload.decode(raw).get()
        return try await Self.content(origin: origin, feed: feed, preference: preference, usage: { workspace in
            try await data("api/stats", query: UsageGlance.query(workspace))
        }) { workspace in
            try await data("api/tasks", query: [.init(name: "workspace", value: workspace)])
        }
    }

    static func content(origin: Origin, feed: ChatListPayload, preference: String?,
                        requested: (String) -> Bool = WidgetServerShelf.isRequested,
                        usage: (String) async throws -> Data? = { _ in nil },
                        board: (String) async throws -> Data) async throws -> WidgetContent {
        let workspace = preference == nil ? feed.widgetWorkspaces.first : feed.widgetWorkspaces.first { $0.name == preference }
        let list = ChatListSnapshot(origin: origin.canonicalKey, chats: feed.chats, attentionCount: feed.attentionCount, fetchedAt: Date())
        var content = preference != nil && workspace == nil ? WidgetContent(status: .unavailable)
            : WidgetFeed.content(list, activity: nil, workspace: workspace)
        let serverID = WidgetServerChoice(origin: origin.canonicalKey, label: "").id
        var boards = feed.widgetWorkspaces.map { WidgetWorkspaceBoard(serverID: serverID, name: $0.name, color: $0.color) }
        content.defaultUsageBoardID = boards.first { $0.name == workspace?.name }?.id
        for index in boards.indices where requested(boards[index].usageRequestID) {
            let name = boards[index].name
            do {
                if let data = try await usage(name) {
                    boards[index].usage = UsageGlance.decode(data, workspace: name)
                }
            } catch Failure.signedOut { throw Failure.signedOut }
            catch { continue }
        }
        for index in boards.indices where boards[index].name == workspace?.name || requested(boards[index].id) {
            let name = boards[index].name
            let boardData: Data
            do { boardData = try await board(name) }
            catch Failure.signedOut { throw Failure.signedOut }
            catch { continue }
            if let board = try? JSONDecoder().decode(TaskGlance.Board.self, from: boardData), board.workspace == name {
                let glance = TaskGlance(board: board, projects: [:])
                boards[index].tasks = glance
                if name == workspace?.name { content.tasks = glance }
            }
        }
        content.workspaceBoards = boards
        return content
    }
}

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        completionHandler(challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust ? .performDefaultHandling : .cancelAuthenticationChallenge, nil)
    }
}
