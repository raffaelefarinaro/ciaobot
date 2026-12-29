import CiaobotWidgetData
import Combine
import Foundation
import WebKit

/// One native action result reported back to the engine. `prompt` is native
/// text describing any on-host confirmation or window the action opened.
struct MacManagementActionOutcome: Equatable {
    let ok: Bool
    let error: String
    let prompt: String
}

extension AppSettingsBridge {
    /// The subset of the native settings snapshot the engine's Mac management
    /// hub understands. It reuses the same native state as the in-window
    /// Settings bridge, so both surfaces cannot disagree.
    func managementSnapshot() -> [String: Any] {
        refreshManagementState()
        let full = snapshot()
        return [
            "keepAwake": full["keepAwake"] ?? NSNull(),
            "startAtSignIn": full["startAtSignIn"] ?? NSNull(),
            "updates": full["updates"] ?? NSNull(),
        ]
    }

    /// Run one validated action through the same native bridge the tray and
    /// window use. No arbitrary command or path reaches this method.
    func executeManagementAction(_ action: String, on: Bool? = nil) -> MacManagementActionOutcome {
        switch action {
        case "setKeepAwake":
            guard let on else { return Self.outcome(false, "") }
            return setDevicePreference("setKeepAwake", on: on) ? Self.outcome(true, "") : Self.outcome(false, "")
        case "setStartAtSignIn":
            guard let on else { return Self.outcome(false, "") }
            let ok = setDevicePreference("setStartAtSignIn", on: on)
            let login = snapshot()["startAtSignIn"] as? [String: Any]
            let detail = (login?["detail"] as? String) ?? ""
            let needsApproval = (login?["retry"] as? Bool) == true
            if ok {
                let prompt = on && needsApproval
                    ? tr("Open Ciaobot at login. macOS may ask you to approve it in Login Items.")
                    : ""
                return Self.outcome(true, "", prompt)
            }
            let fallback = on
                ? tr("Could not enable Start at Sign In.")
                : tr("Could not disable Start at Sign In.")
            return Self.outcome(false, detail.isEmpty ? fallback : detail, "")
        case "setAutomaticUpdates":
            guard let on else { return Self.outcome(false, "") }
            if setAutomaticUpdates(on) { return Self.outcome(true, "") }
            return Self.outcome(false, updatesReason(), "")
        case "checkForUpdates":
            if checkForUpdates() {
                return Self.outcome(
                    true,
                    "",
                    tr("Download and install a verified Ciaobot update. Ciaobot waits until no chat is working, then restarts the app and its engine together.")
                )
            }
            return Self.outcome(false, updatesReason(), "")
        default:
            return Self.outcome(false, "")
        }
    }

    private func updatesReason() -> String {
        (snapshot()["updates"] as? [String: Any])?["reason"] as? String ?? ""
    }

    private static func outcome(_ ok: Bool, _ error: String, _ prompt: String = "") -> MacManagementActionOutcome {
        MacManagementActionOutcome(ok: ok, error: error, prompt: prompt)
    }
}

enum MacManagementTransportFailure: Error, Equatable {
    case invalidRequest
    case redirected
    case unauthorized
    case requestFailed
    case invalidResponse
}

@MainActor
protocol MacManagementTransporting: AnyObject {
    func exchange(
        origin: Origin,
        tlsIdentity: LocalEngineTLSIdentity,
        cookieHeader: String,
        body: [String: Any]
    ) async -> Result<[String: Any], MacManagementTransportFailure>
}

/// The real transport: one ephemeral POST to this Mac's pinned HTTPS engine.
/// It carries only the exact selected session cookie, refuses redirects and
/// other challenges, never stores cookies or credentials, and only accepts an
/// answer under 64 KiB.
@MainActor
final class MacManagementHTTPTransport: MacManagementTransporting {
    static let timeout: TimeInterval = 5
    static let maxRequestBytes = 16 * 1024
    static let maxResponseBytes = 64 * 1024

    func exchange(
        origin: Origin,
        tlsIdentity: LocalEngineTLSIdentity,
        cookieHeader: String,
        body: [String: Any]
    ) async -> Result<[String: Any], MacManagementTransportFailure> {
        guard origin.isLoopback, tlsIdentity.origin == origin,
              let url = URL(string: "\(origin.canonicalKey)/api/mac/management/native"),
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.scheme == "https", components.host == "127.0.0.1", components.port == tlsIdentity.port,
              let payload = try? JSONSerialization.data(withJSONObject: body),
              payload.count <= Self.maxRequestBytes else {
            return .failure(.invalidRequest)
        }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = Self.timeout
        configuration.timeoutIntervalForResource = Self.timeout
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.httpShouldHandleCookies = false
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = Self.timeout
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        request.httpBody = payload
        let delegate = MacManagementHTTPDelegate(origin: origin, identity: tlsIdentity)
        let session = URLSession(configuration: configuration)
        defer { session.finishTasksAndInvalidate() }
        do {
            let (data, response) = try await session.data(for: request, delegate: delegate)
            guard let http = response as? HTTPURLResponse else { return .failure(.invalidResponse) }
            guard http.url == url else { return .failure(.redirected) }
            if (300...399).contains(http.statusCode) { return .failure(.redirected) }
            if http.statusCode == 401 || http.statusCode == 403 { return .failure(.unauthorized) }
            guard http.statusCode == 200 else { return .failure(.requestFailed) }
            guard data.count <= Self.maxResponseBytes,
                  let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                return .failure(.invalidResponse)
            }
            return .success(object)
        } catch {
            return .failure(.requestFailed)
        }
    }
}

private final class MacManagementHTTPDelegate: NSObject, URLSessionTaskDelegate {
    private let origin: Origin
    private let identity: LocalEngineTLSIdentity

    init(origin: Origin, identity: LocalEngineTLSIdentity) {
        self.origin = origin
        self.identity = identity
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        guard identity.origin == origin, identity.accepts(challenge),
              let trust = challenge.protectionSpace.serverTrust else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }
}

/// Reports this Mac's native settings to its own bundled engine and executes
/// one pending fixed action at a time. It only talks to the local pinned
/// HTTPS origin: a window showing another server never registers this Mac's
/// native controls there.
@MainActor
final class MacManagementReporter {
    nonisolated static let defaultPollInterval: TimeInterval = 2
    static let actionFollowUpDelay: TimeInterval = 0.15
    nonisolated static let defaultRetryDelay: TimeInterval = 5

    private let context: ConnectionContext
    private let bridge: AppSettingsBridge
    private let transport: MacManagementTransporting
    private let cookieProviderFactory: (WKWebsiteDataStore) -> ChatCookieProviding
    private let now: () -> Date
    private let pollInterval: TimeInterval
    private let retryDelay: TimeInterval

    private var started = false
    private var subscription: AnyCancellable?
    private var generation = 0
    private var workItem: DispatchWorkItem?
    private var inFlight = false
    private var pendingResult: [String: Any]?
    private var lastExecutedID: String?
    private var localKey: String?
    private var localIdentity: LocalEngineTLSIdentity?
    private var localOrigin: Origin?

    init(
        context: ConnectionContext,
        bridge: AppSettingsBridge,
        transport: MacManagementTransporting? = nil,
        cookieProviderFactory: @escaping (WKWebsiteDataStore) -> ChatCookieProviding = { WebKitCookieProvider(dataStore: $0) },
        now: @escaping () -> Date = Date.init,
        pollInterval: TimeInterval = MacManagementReporter.defaultPollInterval,
        retryDelay: TimeInterval = MacManagementReporter.defaultRetryDelay
    ) {
        self.context = context
        self.bridge = bridge
        self.transport = transport ?? MacManagementHTTPTransport()
        self.cookieProviderFactory = cookieProviderFactory
        self.now = now
        self.pollInterval = pollInterval
        self.retryDelay = retryDelay
    }

    func start() {
        guard !started else { return }
        started = true
        subscription = context.connectionPublisher.sink { [weak self] _ in
            Task { @MainActor in self?.syncConnection() }
        }
        syncConnection()
    }

    func stop() {
        guard started else { return }
        started = false
        subscription?.cancel()
        subscription = nil
        generation += 1
        cancelTimer()
        inFlight = false
        pendingResult = nil
        lastExecutedID = nil
        localKey = nil
        localIdentity = nil
        localOrigin = nil
    }

    private func localEndpoint() -> (origin: Origin, identity: LocalEngineTLSIdentity)? {
        guard context.isConnected, let origin = context.currentOrigin,
              let identity = context.tlsIdentity,
              origin.isLoopback, identity.origin == origin,
              context.dataStore != nil else { return nil }
        return (origin, identity)
    }

    private func syncConnection() {
        guard started else { return }
        let endpoint = localEndpoint()
        let key = endpoint?.origin.canonicalKey
        guard key != localKey || endpoint?.identity != localIdentity else { return }
        generation += 1
        cancelTimer()
        inFlight = false
        pendingResult = nil
        lastExecutedID = nil
        localKey = key
        localIdentity = endpoint?.identity
        localOrigin = endpoint?.origin
        if endpoint != nil {
            schedule(0)
        }
    }

    private func cancelTimer() {
        workItem?.cancel()
        workItem = nil
    }

    private func schedule(_ delay: TimeInterval) {
        guard started else { return }
        cancelTimer()
        let expected = generation
        let item = DispatchWorkItem { [weak self] in
            Task { @MainActor in
                guard let self, self.started, self.generation == expected else { return }
                await self.poll(generation: expected)
            }
        }
        workItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + max(0, delay), execute: item)
    }

    private func poll(generation expected: Int) async {
        guard started, generation == expected,
              let origin = localOrigin, let identity = localIdentity,
              origin == context.currentOrigin, identity == context.tlsIdentity,
              let dataStore = context.dataStore else { return }
        guard !inFlight else { return }
        inFlight = true
        let url = origin.url.appendingPathComponent("api/mac/management/native")
        let cookies: [HTTPCookie] = await withCheckedContinuation { continuation in
            cookieProviderFactory(dataStore).cookies(for: url) { continuation.resume(returning: $0) }
        }
        await send(origin: origin, identity: identity, url: url, cookies: cookies, generation: expected)
    }

    private func send(
        origin: Origin,
        identity: LocalEngineTLSIdentity,
        url: URL,
        cookies: [HTTPCookie],
        generation expected: Int
    ) async {
        guard started, generation == expected else { return }
        guard let cookieHeader = SessionCookiePolicy.header(for: url, cookies: cookies, now: now()) else {
            inFlight = false
            schedule(retryDelay)
            return
        }
        var body: [String: Any] = ["v": 1, "snapshot": bridge.managementSnapshot()]
        if let pendingResult {
            body["result"] = pendingResult
        } else {
            body["result"] = NSNull()
        }
        let outcome = await transport.exchange(
            origin: origin, tlsIdentity: identity, cookieHeader: cookieHeader, body: body
        )
        guard started, generation == expected else { return }
        inFlight = false
        switch outcome {
        case .success(let payload):
            handle(payload)
            // If the app executed an action in this turn, follow up quickly
            // with the result and the refreshed snapshot.
            if pendingResult != nil {
                schedule(Self.actionFollowUpDelay)
            } else {
                schedule(pollInterval)
            }
        case .failure(_):
            schedule(retryDelay)
        }
    }

    private func handle(_ payload: [String: Any]) {
        if let ack = payload["ack"] as? String,
           let pendingID = pendingResult?["id"] as? String, ack == pendingID {
            pendingResult = nil
        }
        guard let pending = payload["pending"] as? [String: Any],
              let id = pending["id"] as? String, !id.isEmpty,
              let action = pending["action"] as? String else {
            if pendingResult == nil { lastExecutedID = nil }
            return
        }
        let on = pending["on"] as? Bool
        if lastExecutedID == id { return }
        let outcome = bridge.executeManagementAction(action, on: on)
        pendingResult = [
            "id": id,
            "ok": outcome.ok,
            "error": outcome.error,
            "prompt": outcome.prompt,
        ]
        lastExecutedID = id
    }
}
