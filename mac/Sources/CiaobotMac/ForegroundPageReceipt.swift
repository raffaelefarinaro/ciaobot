import WebKit

/// Query the already attached main frame. A late or missing reply never holds
/// up Notification Center, and the page cannot cause a toast by answering.
@MainActor
enum ForegroundPageReceipt {
    static func confirmed(chatID: String, title: String, body: String, origin: URL,
                          currentView: @escaping () -> WKWebView?) async -> Bool {
        guard !chatID.isEmpty, let view = currentView(), let url = view.url, !view.isLoading,
              view.window != nil else { return false }
        // Even reloading or navigating away and back to the same URL
        // invalidates the receipt for the original document.
        var navigated = false
        let urlChange = view.observe(\.url, options: [.new]) { _, _ in navigated = true }
        let loadChange = view.observe(\.isLoading, options: [.new]) { _, _ in navigated = true }
        defer { urlChange.invalidate(); loadChange.invalidate() }
        let acknowledged = await timelyReply { reply in
            view.callAsyncJavaScript("""
                if (location.href !== href || location.origin !== new URL(origin).origin) return false;
                return !window.dispatchEvent(new CustomEvent('ciaobot-check-notification', {
                    cancelable: true, detail: { kind: 'result', chat_id: chatID, title, body }
                }));
                """, arguments: ["href": url.absoluteString, "origin": origin.absoluteString,
                                 "chatID": chatID, "title": title, "body": body],
                in: nil, in: .page) { result in
                    reply((try? result.get() as? Bool) == true)
                }
        }
        return acknowledged && !navigated && currentView() === view && view.url == url && !view.isLoading && view.window != nil
    }

    static func timelyReply(timeout: Duration = .milliseconds(500),
                           ask: (@escaping (Bool) -> Void) -> Void) async -> Bool {
        let deadline = ContinuousClock.now + timeout
        return await withCheckedContinuation { continuation in
            var pending = true
            func finish(_ shown: Bool) {
                guard pending else { return }
                pending = false
                continuation.resume(returning: shown && ContinuousClock.now < deadline)
            }
            Task { @MainActor in
                try? await Task.sleep(until: deadline, clock: .continuous)
                finish(false)
            }
            ask(finish)
        }
    }
}
