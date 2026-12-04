import Combine
import Foundation
import WebKit

/// The only connection fact the menu bar is allowed to show. It is reported by
/// the connection screen after its credential-free probe succeeds and cleared
/// when that session is left or fails. It is not a sign-in state, a chat count,
/// a notification source, or a server-health claim.
@MainActor
final class AppSessionStatus: ObservableObject {
    enum Connection: Equatable {
        case disconnected
        case connected(String)
    }

    @Published private(set) var connection: Connection = .disconnected

    /// The exact origin the user selected, kept beside the display string so
    /// the tray can build only same-origin URLs. Nil while disconnected.
    private(set) var currentOrigin: Origin?
    /// The connection's own WebKit store. Never the default shared store.
    private(set) var dataStore: WKWebsiteDataStore?
    private(set) var tlsIdentity: LocalEngineTLSIdentity?
    /// The live main web view, used only to open a chat path on the exact
    /// selected origin. Weak: closing or replacing the view clears it naturally.
    private weak var webView: WKWebView?
    /// One selected chat path waiting for a web view to attach. It is cleared
    /// by a connection change and never claimed to have opened until loaded.
    private var pendingChatURL: URL?
    /// Invalidates a queued attach load when a newer selection or connection
    /// change supersedes it.
    private var chatNavigationGeneration = 0

    /// The one place a chat URL is handed to this session's own view.
    /// Production calls `WKWebView.load`; tests replace it to observe the exact
    /// view and URL at that boundary. A test process cannot rely on WebKit
    /// delivering a navigation delegate callback before the assertion deadline,
    /// so the load decision itself has to be observable without a server.
    var loadChatURL: (WKWebView, URL) -> Void = { webView, url in
        webView.load(URLRequest(url: url))
    }

    var isConnected: Bool {
        if case .connected = connection { return true }
        return false
    }

    func reportConnected(_ origin: Origin, dataStore: WKWebsiteDataStore? = nil,
                         tlsIdentity: LocalEngineTLSIdentity? = nil) {
        if currentOrigin?.canonicalKey != origin.canonicalKey {
            webView = nil
        }
        pendingChatURL = nil
        chatNavigationGeneration += 1
        currentOrigin = origin
        self.dataStore = dataStore
        self.tlsIdentity = tlsIdentity
        connection = .connected(origin.canonicalKey)
    }

    func reportDisconnected() {
        currentOrigin = nil
        dataStore = nil
        tlsIdentity = nil
        webView = nil
        pendingChatURL = nil
        chatNavigationGeneration += 1
        connection = .disconnected
    }

    /// Called by the WebWindow once WebKit created the connection's view. A
    /// late callback from a replaced connection is refused by origin and by
    /// view identity.
    func attachWebView(_ webView: WKWebView, for origin: Origin) {
        guard currentOrigin?.canonicalKey == origin.canonicalKey else { return }
        self.webView = webView
        guard let url = pendingChatURL else { return }
        pendingChatURL = nil
        chatNavigationGeneration += 1
        let generation = chatNavigationGeneration
        // The representable loads its root after this callback; wait one turn
        // so the pending chat path is the last navigation. Re-check the
        // generation, origin, and that a live view still exists; a newer
        // selection or connection change supersedes this load.
        DispatchQueue.main.async { [weak self] in
            guard let self,
                  self.chatNavigationGeneration == generation,
                  self.currentOrigin?.canonicalKey == origin.canonicalKey,
                  let webView = self.webView else { return }
            self.loadChatURL(webView, url)
        }
    }

    /// Opens the intended chat in the existing in-app window. The URL is built
    /// from the selected origin and a single validated path segment; the web
    /// view's navigation delegate then re-checks it like any other navigation.
    /// If the view is not attached yet, the request is queued for the next
    /// attach on this same origin and reported as accepted, not as opened.
    @discardableResult
    func openChat(chatID: String) -> Bool {
        guard let origin = currentOrigin,
              let url = ChatLink.url(origin: origin, chatID: chatID) else { return false }
        openChatURL(url)
        return true
    }

    /// Ask the current page to open its project picker without navigating
    /// away from the current chat or discarding its draft.
    func openNewChat(workspace: String? = nil) {
        guard let origin = currentOrigin, let webView, let url = webView.url,
              origin.navigation(url, userInitiated: false) == .inWindow else { return }
        webView.callAsyncJavaScript(
            """
            window.dispatchEvent(new CustomEvent('ciaobot-widget-new-chat', {
                cancelable: true, detail: { workspace }
            }));
            """,
            arguments: ["workspace": workspace as Any? ?? NSNull()],
            in: nil, in: .page, completionHandler: nil
        )
    }

    func readWidgetWorkspace(completion: @escaping (String) -> Void) {
        guard let origin = currentOrigin, let webView, let url = webView.url,
              origin.navigation(url, userInitiated: false) == .inWindow else { return }
        webView.evaluateJavaScript("document.getElementById('ciao-app')?.dataset.workspaceName") {
            [weak self, weak webView] result, _ in
            guard let self, let webView, self.webView === webView,
                  self.currentOrigin == origin, let name = result as? String, !name.isEmpty else { return }
            completion(name)
        }
    }

    private func openChatURL(_ url: URL) {
        chatNavigationGeneration += 1
        guard let webView else {
            pendingChatURL = url
            return
        }
        pendingChatURL = nil
        loadChatURL(webView, url)
    }
}
