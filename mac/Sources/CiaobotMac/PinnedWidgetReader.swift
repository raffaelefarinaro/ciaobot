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

    func read() async throws -> WidgetContent {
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
        let workspace = feed.widgetWorkspaces.first
        let list = ChatListSnapshot(origin: origin.canonicalKey, chats: feed.chats, attentionCount: feed.attentionCount, fetchedAt: Date())
        var content = WidgetFeed.content(list, activity: nil, workspace: workspace)
        if let workspace {
            let boardData = try? await data("api/tasks", query: [.init(name: "workspace", value: workspace.name)])
            if let boardData, let board = try? JSONDecoder().decode(TaskGlance.Board.self, from: boardData), board.workspace == workspace.name {
                content.tasks = TaskGlance(board: board, projects: [:])
            }
        }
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
