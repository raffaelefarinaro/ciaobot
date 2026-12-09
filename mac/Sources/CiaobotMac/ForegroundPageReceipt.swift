import WebKit

/// Ask the attached main frame to present this occurrence. A late or missing
/// reply never holds up Notification Center.
@MainActor
enum ForegroundPageReceipt {
    static func confirmed(eventID: String, chatID: String, title: String, body: String, origin: URL,
                          currentView: @escaping () -> WKWebView?) async -> Bool {
        guard !eventID.isEmpty, !chatID.isEmpty, let view = currentView(), let url = view.url, !view.isLoading,
              view.window != nil else { return false }
        // Even reloading or navigating away and back to the same URL
        // invalidates the receipt for the original document.
        var navigated = false
        let urlChange = view.observe(\.url, options: [.new]) { _, _ in navigated = true }
        let loadChange = view.observe(\.isLoading, options: [.new]) { _, _ in navigated = true }
        defer { urlChange.invalidate(); loadChange.invalidate() }
        let acknowledged = await timelyReply { reply in
            view.callAsyncJavaScript("""
                if (location.href !== href || location.origin !== new URL(origin).origin || Date.now() >= deadline) return false;
                const channel = new MessageChannel();
                return await new Promise(resolve => {
                    const finish = shown => { channel.port1.close(); resolve(shown); };
                    const timer = setTimeout(() => finish(false), deadline - Date.now());
                    channel.port1.onmessage = ev => {
                        clearTimeout(timer);
                        finish(location.href === href && ev.data?.shown === true);
                    };
                    window.dispatchEvent(new MessageEvent('ciaobot-present-notification', {
                        data: { kind: 'result', event_id: eventID, chat_id: chatID, title, body, deadline },
                        ports: [channel.port2]
                    }));
                });
                """, arguments: ["href": url.absoluteString, "origin": origin.absoluteString,
                                 "deadline": Date().timeIntervalSince1970 * 1000 + 500,
                                 "eventID": eventID, "chatID": chatID, "title": title, "body": body],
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
