import WebKit

extension QuickAction {
    @MainActor
    func dispatch(to page: WKWebView, target: URL) async throws -> Bool {
        try await page.callAsyncJavaScript("""
            if (location.href !== expected || document.hidden || window.__ciaobotQuickActionsReady !== true)
                return false;
            window.dispatchEvent(new CustomEvent('ciaobot-quick-action', {detail: {action}}));
            return true;
            """, arguments: ["expected": target.absoluteString, "action": rawValue],
            in: nil, contentWorld: .page) as? Bool == true
    }
}

/// Bind a launch to one SPA transition or, on cold start, one WKNavigation.
@MainActor
final class QuickActionLaunch {
    private var task: Task<Void, Never>?
    private var navigation: WKNavigation?
    private var loaded = false
    private var cancelled = false
    private var watching = false
    private var routeObservation: NSKeyValueObservation?
    private weak var authorized: VoiceBridge?

    private func canAct(in page: WKWebView) -> Bool {
        !cancelled && !Task.isCancelled && AppLock.shared.allowsActions
            && page.window?.windowScene?.activationState == .foregroundActive
    }

    private func watchRoute(_ page: WKWebView, allowing target: URL? = nil) {
        let source = page.url
        routeObservation = page.observe(\.url, options: [.old, .new]) { [weak self] _, change in
            guard change.oldValue != change.newValue else { return }
            if let target, change.oldValue == source, change.newValue == target { return }
            MainActor.assumeIsolated { self?.cancel() }
        }
    }

    func cancel() {
        cancelled = true
        task?.cancel()
        authorized?.interruptQuickAction()
        authorized = nil
    }

    func started(_ other: WKNavigation?) {
        if watching && (navigation == nil || navigation !== other) { cancel() }
    }

    func finished(_ other: WKNavigation?, in page: WKWebView) {
        if let navigation, navigation === other {
            loaded = true
            watchRoute(page)
        } else if !watching {
            watching = true
            watchRoute(page)
        }
    }

    func failed(_ other: WKNavigation?) {
        if let navigation, navigation === other { cancel() }
    }

    /// WebKit can commit the origin before its scripts finish, and didFinish
    /// can precede Vue installing the router. Wait without retrying a push.
    private func waitForRouter(in page: WKWebView, source: URL, until limit: ContinuousClock.Instant) async -> Bool {
        watchRoute(page)
        while canAct(in: page), ContinuousClock.now < limit, page.url == source {
            if !page.isLoading {
                let ready = await ForegroundPageReceipt.timelyReply(timeout: min(.milliseconds(500), limit - .now)) { reply in
                    page.evaluateJavaScript("!document.hidden && typeof window.__ciaobotOpenQuickChat === 'function'") {
                        result, _ in reply(result as? Bool == true)
                    }
                }
                if ready {
                    return canAct(in: page) && !page.isLoading && page.url == source
                }
            }
            do { try await Task.sleep(for: .milliseconds(100)) } catch { return false }
        }
        return false
    }

    /// A warm page owns unsaved drafts and files. Never replace its document,
    /// including when an older app lacks the hook or the router declines.
    /// Late creations still navigate but cannot grant microphone access.
    func openCreatedChat(_ target: URL, in page: WKWebView, deadline: ContinuousClock.Instant) async -> Bool {
        guard !cancelled, !Task.isCancelled, AppLock.shared.allowsActions,
              let chatID = WebViewPool.chatID(in: target) else { return false }
        watching = true
        if page.url == nil || (page.isLoading && page.backForwardList.currentItem == nil) {
            routeObservation = nil
            navigation = page.load(URLRequest(url: target))
            return navigation != nil && ContinuousClock.now < deadline
        }
        // Give a late POST a bounded chance to navigate without renewing its
        // microphone deadline. Watch the source even before the hook exists.
        let now = ContinuousClock.now
        let routeLimit = deadline > now ? deadline : now + .seconds(1)
        guard let source = page.url, ServerOrigin(target.absoluteString)?.matches(source) == true,
              await waitForRouter(in: page, source: source, until: routeLimit) else { return false }
        watchRoute(page, allowing: target)
        let opened = await ForegroundPageReceipt.timelyReply(timeout: routeLimit - .now) { reply in
            page.callAsyncJavaScript("""
                if (document.hidden || location.href !== source || typeof window.__ciaobotOpenQuickChat !== 'function')
                    return false;
                const opened = await window.__ciaobotOpenQuickChat(chatId);
                return opened === true && location.href === target && !document.hidden;
                """, arguments: ["source": source.absoluteString, "target": target.absoluteString, "chatId": chatID],
                in: nil, in: .page) { result in reply((try? result.get() as? Bool) == true) }
        }
        guard opened, !cancelled, !Task.isCancelled, !page.isLoading,
              page.url == target, ContinuousClock.now < deadline else { return false }
        loaded = true
        return true
    }

    func start(_ action: QuickAction, server: Server, page: WKWebView, voice: VoiceBridge,
               deadline: ContinuousClock.Instant,
               completion: @escaping () -> Void) {
        task = Task {
            defer {
                routeObservation = nil
                completion()
            }
            do {
                while page.window?.windowScene?.activationState != .foregroundActive {
                    guard ContinuousClock.now < deadline else { return }
                    try await Task.sleep(for: .milliseconds(100))
                }
                guard canAct(in: page), ContinuousClock.now < deadline else { return }
                watching = !page.isLoading && page.url != nil
                if watching { watchRoute(page) }
                let client = CiaoClient(server: server)
                // The pool already loads the origin for a cold start. On
                // creation failure leave that page or the warm app intact.
                guard let project = try await client.defaultProject() else { return }
                guard canAct(in: page) else { return }
                let chat = try await client.createChat(projectID: project.id, title: "New Chat")
                guard canAct(in: page) else { return }
                let target = server.origin.url(path: "/chat/\(chat)")
                guard await openCreatedChat(target, in: page, deadline: deadline) else { return }
                while canAct(in: page) && ContinuousClock.now < deadline {
                    if loaded {
                        guard page.url == target, !page.isLoading else { return }
                        if try await page.evaluateJavaScript("!document.hidden && window.__ciaobotQuickActionsReady === true") as? Bool == true {
                            guard canAct(in: page), ContinuousClock.now < deadline else { return }
                            if voice.authorize(action, on: page, target: target) {
                                authorized = voice
                                if try await !action.dispatch(to: page, target: target) { cancel() }
                                return
                            }
                        }
                    }
                    try await Task.sleep(for: .milliseconds(100))
                }
            } catch {
                cancel()
            }
        }
    }
}
