import CiaobotWidgetData
import Foundation
import WebKit

/// A server the Share extension can send to, resolved inside the app. The
/// extension only ever sees its hashed id and label; the origin, the TLS pin
/// and the sign-in stay here.
struct ShareTarget {
    let origin: Origin
    let tlsIdentity: LocalEngineTLSIdentity?
    /// The cookies of the sign-in this app already holds for that server.
    let cookies: @MainActor () async -> [HTTPCookie]
}

enum ShareTargetError: Error, Equatable {
    case unavailable(String)

    var message: String {
        switch self { case .unavailable(let text): return text }
    }
}

@MainActor
protocol ShareTargetProviding: AnyObject {
    var servers: [ShareServer] { get }
    var currentServerID: String? { get }
    func target(for id: String) throws -> ShareTarget
}

/// Maps the extension's server ids onto the app's own connections: the
/// connected server uses the session's own WebKit store (and the bundled
/// engine's TLS pin); another saved server uses its saved sign-in, exactly as
/// pinned widgets read it. Nothing here is written to the App Group.
@MainActor
final class AppShareTargets: ShareTargetProviding {
    private let session: AppSessionStatus
    private let hosts: HostListStoring
    private let localAvailable: Bool
    private let ownPorts: () -> Set<Int>
    private let signIn: SessionSignIn

    init(session: AppSessionStatus, hosts: HostListStoring, localAvailable: Bool,
         ownPorts: @escaping () -> Set<Int>, signIn: SessionSignIn? = nil) {
        self.session = session
        self.hosts = hosts
        self.localAvailable = localAvailable
        self.ownPorts = ownPorts
        self.signIn = signIn ?? .live
    }

    private func isThisMac(_ origin: Origin) -> Bool {
        ServerSwitchChoices.isThisMac(origin, ownPorts: ownPorts(), localAvailable: localAvailable)
    }

    private func id(for origin: Origin) -> String {
        isThisMac(origin) ? WidgetServerChoice.thisMac.id : WidgetServerChoice(origin: origin.canonicalKey, label: "").id
    }

    var servers: [ShareServer] {
        var list: [ShareServer] = []
        if localAvailable { list.append(.init(id: WidgetServerChoice.thisMac.id, label: WidgetServerChoice.thisMac.label)) }
        for host in hosts.hosts {
            guard let origin = Origin(host.origin), !isThisMac(origin) else { continue }
            let id = id(for: origin)
            if !list.contains(where: { $0.id == id }) {
                list.append(.init(id: id, label: HostRecord.sanitizedLabel(host.label, origin: host.origin)))
            }
        }
        if let current = session.currentOrigin, session.isConnected, !list.contains(where: { $0.id == id(for: current) }) {
            list.append(.init(id: id(for: current), label: HostRecord.defaultLabel(for: current.canonicalKey)))
        }
        return list
    }

    var currentServerID: String? {
        guard session.isConnected else { return nil }
        return session.currentOrigin.map(id(for:))
    }

    func target(for id: String) throws -> ShareTarget {
        if session.isConnected, let current = session.currentOrigin, self.id(for: current) == id {
            let store = session.dataStore
            return ShareTarget(origin: current, tlsIdentity: session.tlsIdentity) {
                await store?.httpCookieStore.allCookies() ?? []
            }
        }
        if id == WidgetServerChoice.thisMac.id {
            throw ShareTargetError.unavailable(tr("Switch Ciaobot to This Mac, then share again."))
        }
        guard let host = hosts.hosts.first(where: { WidgetServerChoice(origin: $0.origin, label: "").id == id }),
              let origin = Origin(host.origin) else {
            throw ShareTargetError.unavailable(tr("That server is no longer saved in Ciaobot."))
        }
        let resolver = HostChatStoreResolver(hosts: hosts, signIn: signIn)
        guard let binding = resolver.binding(for: origin), let store = resolver.makeStore(for: origin, binding: binding) else {
            let label = HostRecord.sanitizedLabel(host.label, origin: host.origin)
            throw ShareTargetError.unavailable(
                tr("Ciaobot has no saved sign-in for {server}. Switch to it in Ciaobot (or sign in with Keep me signed in), then share again.", ["server": label]))
        }
        return ShareTarget(origin: origin, tlsIdentity: nil) { await store.httpCookieStore.allCookies() }
    }
}

/// The app half of the Share extension: it answers the requests the
/// extension leaves in the App Group mailbox (see `ShareHandoff`).
@MainActor
final class ShareInbox {
    static let fallbackTitle = "Shared from Mac"

    private let mailbox: ShareMailbox
    private let targets: ShareTargetProviding
    private let transport: (ShareTarget) -> ShareDelivery.Transport
    private let now: () -> Date
    /// How long a request waits for its server (the app may still be
    /// connecting right after the extension launched it).
    private let targetWait: TimeInterval
    private var inFlight = Set<UUID>()
    private var timer: Timer?
    private var observing = false

    init?(root: URL? = ShareHandoff.directory(), targets: ShareTargetProviding,
          transport: @escaping (ShareTarget) -> ShareDelivery.Transport = ShareHTTPClient.transport(for:),
          now: @escaping () -> Date = Date.init, targetWait: TimeInterval = 20) {
        guard let root else { return nil }
        mailbox = ShareMailbox(root: root)
        self.targets = targets
        self.transport = transport
        self.now = now
        self.targetWait = targetWait
    }

    func start() {
        try? FileManager.default.createDirectory(at: mailbox.root, withIntermediateDirectories: true,
                                                 attributes: [.posixPermissions: 0o700])
        if !observing {
            observing = true
            CFNotificationCenterAddObserver(
                CFNotificationCenterGetDarwinNotifyCenter(), Unmanaged.passUnretained(self).toOpaque(),
                { _, observer, _, _, _ in
                    guard let observer else { return }
                    let inbox = Unmanaged<ShareInbox>.fromOpaque(observer).takeUnretainedValue()
                    DispatchQueue.main.async { MainActor.assumeIsolated { _ = inbox.drain() } }
                },
                ShareHandoff.requestNotification as CFString, nil, .deliverImmediately)
        }
        recoverInterruptedSends()
        // A missed notification (the app was busy launching) is picked up here.
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { _ = self?.drain() }
        }
        drain()
    }

    /// A send this app accepted before it quit or crashed would otherwise
    /// stay "accepted" forever; say so instead of resending (it may have
    /// partly reached the server).
    func recoverInterruptedSends() {
        for folder in mailbox.pendingFolders() {
            guard let id = UUID(uuidString: folder.lastPathComponent), !inFlight.contains(id),
                  mailbox.response(for: id)?.state == .accepted else { continue }
            try? mailbox.write(.failed(tr("Ciaobot quit while sending this. Check the server for a partial chat before sharing again.")),
                               for: id)
        }
    }

    func stop() {
        timer?.invalidate()
        timer = nil
        if observing {
            observing = false
            CFNotificationCenterRemoveObserver(CFNotificationCenterGetDarwinNotifyCenter(),
                                               Unmanaged.passUnretained(self).toOpaque(),
                                               CFNotificationName(ShareHandoff.requestNotification as CFString), nil)
        }
    }

    /// Picks up every whole, fresh request that has no answer yet. Returns
    /// the tasks it started (tests await them).
    @discardableResult
    func drain() -> [Task<Void, Never>] {
        var started: [Task<Void, Never>] = []
        let current = now()
        for folder in mailbox.pendingFolders() {
            guard let id = UUID(uuidString: folder.lastPathComponent), !inFlight.contains(id) else { continue }
            let created = (try? folder.resourceValues(forKeys: [.creationDateKey]).creationDate) ?? current
            guard let request = mailbox.request(at: folder) else {
                // A draft the extension is still filling in, or a leftover.
                if current.timeIntervalSince(created) > ShareHandoff.folderLifetime { mailbox.remove(id) }
                continue
            }
            if mailbox.response(for: id) != nil {
                if current.timeIntervalSince(created) > ShareHandoff.folderLifetime { mailbox.remove(id) }
                continue
            }
            let age = current.timeIntervalSince(request.createdAt)
            guard age < ShareHandoff.requestLifetime, age > -60 else {
                mailbox.remove(id)
                continue
            }
            // The claim is exclusive: a second running copy of the app with
            // the same App Group never sends the same request again.
            guard mailbox.claim(id) else { continue }
            guard (try? mailbox.write(.accepted, for: id)) != nil else { continue }
            inFlight.insert(id)
            started.append(Task { [weak self] in
                guard let self else { return }
                let response = await self.handle(request)
                try? self.mailbox.write(response, for: id)
                // A failed send keeps its files: the sheet stays open and a
                // retry writes the request again over the same staged copies.
                if request.kind == .send && response.state == .sent {
                    try? FileManager.default.removeItem(at: self.mailbox.filesFolder(id))
                }
                self.inFlight.remove(id)
            })
        }
        return started
    }

    func handle(_ request: ShareRequest) async -> ShareResponse {
        switch request.kind {
        case .catalog: return await catalog(request)
        case .send: return await send(request)
        }
    }

    private func catalog(_ request: ShareRequest) async -> ShareResponse {
        let servers = targets.servers
        guard !servers.isEmpty else { return .failed(tr("Connect Ciaobot to a server first, then share again.")) }
        func known(_ id: String?) -> String? { id.flatMap { id in servers.contains { $0.id == id } ? id : nil } }
        if request.serverID == nil && targets.currentServerID == nil {
            // Launched by the extension: give the connection a moment so the
            // default is the server the app is about to show, not the first.
            let deadline = now().addingTimeInterval(min(targetWait, 10))
            while targets.currentServerID == nil && now() < deadline {
                try? await Task.sleep(nanoseconds: 250_000_000)
            }
        }
        let selected = known(request.serverID) ?? known(targets.currentServerID) ?? servers[0].id
        var response = ShareResponse(state: .catalog)
        response.servers = servers
        response.serverID = selected
        do {
            let target = try await resolveTarget(selected)
            let listed = try await ShareDelivery(transport: transport(target)).projects()
            response.projects = listed.projects
            response.defaultProjectID = listed.defaultID
            if listed.projects.isEmpty { response.problem = tr("That server has no projects yet.") }
        } catch {
            response.problem = Self.message(for: error)
        }
        return response
    }

    private func send(_ request: ShareRequest) async -> ShareResponse {
        guard let serverID = request.serverID, let projectID = request.projectID, !projectID.isEmpty else {
            return .failed(tr("Choose a server and a project."))
        }
        let contents: [ShareContent]
        let mailbox = mailbox
        // Up to 500 MB of staged files: read them off the main thread.
        let read = await Task.detached { ShareDraft.contents(of: request, mailbox: mailbox) }.value
        switch read {
        case .success(let value): contents = value
        case .failure(let error):
            if case .files(let failures) = error { return .failed(Self.message(for: error), failures: failures) }
            return .failed(Self.message(for: error))
        }
        let note = String((request.note ?? "").prefix(ShareLimits.maxTextCharacters))
        guard !contents.isEmpty || !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return .failed(tr("There is nothing to send."))
        }
        do {
            let target = try await resolveTarget(serverID)
            let result = try await ShareDelivery(transport: transport(target))
                .deliver(note: note, contents: contents, projectID: projectID, fallbackTitle: Self.fallbackTitle)
            var response = ShareResponse(state: .sent)
            response.chatID = result.chatID
            response.notices = result.notices.isEmpty ? nil : result.notices
            return response
        } catch ShareDeliveryError.files(let failures) {
            return .failed(Self.message(for: ShareDeliveryError.files(failures)), failures: failures)
        } catch ShareDeliveryError.promptRefused(let chatID, let reason) {
            // The chat exists: report it so the sheet does not offer a blind retry.
            var response = ShareResponse.failed(Self.message(for: ShareDeliveryError.promptRefused(chatID: chatID, reason: reason)))
            response.chatID = chatID
            return response
        } catch {
            return .failed(Self.message(for: error))
        }
    }

    /// The connected server can still be coming up when the extension
    /// launched the app, so a failing lookup is retried for a short while.
    private func resolveTarget(_ id: String) async throws -> ShareTarget {
        let deadline = now().addingTimeInterval(targetWait)
        while true {
            do { return try targets.target(for: id) } catch {
                guard now() < deadline else { throw error }
                try? await Task.sleep(nanoseconds: 500_000_000)
            }
        }
    }

    static func message(for error: Error) -> String {
        if let error = error as? ShareTargetError { return error.message }
        if let error = error as? ShareDeliveryError { return error.errorDescription ?? tr("Ciaobot could not send this.") }
        return tr("Ciaobot could not send this.")
    }
}

/// The one HTTP path of the Share extension's work: an ephemeral session with
/// no cookie storage, credential storage or cache, redirects refused, the
/// bundled engine's certificate pinned, and only the exact `ciao_session`
/// cookie the app already holds for that origin.
final class ShareHTTPClient: NSObject, URLSessionTaskDelegate {
    static let maximumResponseBytes = 1024 * 1024

    private let target: ShareTarget

    init(target: ShareTarget) {
        self.target = target
    }

    static func transport(for target: ShareTarget) -> ShareDelivery.Transport {
        let client = ShareHTTPClient(target: target)
        return { try await client.perform($0) }
    }

    static func configuration() -> URLSessionConfiguration {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.httpAdditionalHeaders = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        return config
    }

    func perform(_ request: ShareHTTPRequest) async throws -> ShareHTTPResponse {
        guard request.path.hasPrefix("/api/"),
              let url = URL(string: request.path, relativeTo: target.origin.url)?.absoluteURL,
              target.origin.navigation(url, userInitiated: false) == .inWindow else {
            throw ShareDeliveryError.invalidResponse
        }
        let cookies = await target.cookies()
        let header = SessionCookiePolicy.header(for: url, cookies: cookies)
        // A remote server is never asked anything without its session.
        guard target.origin.isLoopback || header != nil else { throw ShareDeliveryError.signedOut }
        var urlRequest = URLRequest(url: url, timeoutInterval: request.isUpload ? 120 : 20)
        urlRequest.httpMethod = request.method
        urlRequest.httpShouldHandleCookies = false
        urlRequest.cachePolicy = .reloadIgnoringLocalCacheData
        urlRequest.setValue("application/json", forHTTPHeaderField: "Accept")
        if let header { urlRequest.setValue(header, forHTTPHeaderField: "Cookie") }
        if let type = request.contentType { urlRequest.setValue(type, forHTTPHeaderField: "Content-Type") }
        let session = URLSession(configuration: Self.configuration(), delegate: self, delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        let data: Data
        let response: URLResponse
        do {
            if let body = request.body {
                (data, response) = try await session.upload(for: urlRequest, from: body)
            } else {
                (data, response) = try await session.data(for: urlRequest)
            }
        } catch let error as URLError {
            throw ShareDeliveryError.unreachable(code: error.code)
        }
        guard let http = response as? HTTPURLResponse, http.url == url,
              data.count <= Self.maximumResponseBytes else { throw ShareDeliveryError.invalidResponse }
        return ShareHTTPResponse(status: http.statusCode, body: data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        // A redirect could carry the Cookie header elsewhere; never follow one.
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        if let identity = target.tlsIdentity {
            guard identity.origin == target.origin, identity.accepts(challenge),
                  let trust = challenge.protectionSpace.serverTrust else {
                completionHandler(.cancelAuthenticationChallenge, nil)
                return
            }
            completionHandler(.useCredential, URLCredential(trust: trust))
        } else if URLSessionChatListTransport.acceptsServerTrust(challenge.protectionSpace.authenticationMethod) {
            completionHandler(.performDefaultHandling, nil)
        } else {
            completionHandler(.cancelAuthenticationChallenge, nil)
        }
    }
}
