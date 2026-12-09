import Combine
import Foundation
import WebKit

/// A server whose chat results banner while the window shows another one.
struct BackgroundNotificationSource: Equatable {
    let origin: Origin
    /// This Mac's engine: its pinned private-listener identity. nil for a saved
    /// host, which is checked by the system trust store like its window is.
    let tlsIdentity: LocalEngineTLSIdentity?
}

/// Where `ChatNotificationController` finds the servers it listens to in the
/// background, their credentials, and the switch a banner click asks for.
@MainActor
protocol BackgroundNotificationSourcing: AnyObject {
    /// Every saved host and, while its engine runs, This Mac; never
    /// `excluding`, the origin the window shows.
    func sources(excluding current: Origin?) -> [BackgroundNotificationSource]
    /// One cookie read from the source's own persistent sign-in store. nil when
    /// there is no such store: the source stays idle.
    func readCookies(for source: BackgroundNotificationSource, url: URL, completion: @escaping ([HTTPCookie]?) -> Void)
    /// The window switch a banner from `origin` asks for: This Mac's request,
    /// a saved host's (its Servers row), or nil for any other origin.
    func switchRequest(for origin: Origin) -> ServerSwitchRequest?
    /// Fires when the set may have changed: the saved hosts, or the engine.
    var changes: AnyPublisher<Void, Never> { get }
}

/// The real sources: the saved host list and the bundled engine.
@MainActor
final class SavedServerNotificationSources: BackgroundNotificationSourcing {
    private let hosts: HostListStoring
    private let supervisor: EngineSupervisor?
    private let localAvailable: Bool
    private let signIn: SessionSignIn
    private let resolver: HostChatStoreResolver

    init(hosts: HostListStoring, supervisor: EngineSupervisor?, localAvailable: Bool, signIn: SessionSignIn? = nil) {
        let signIn = signIn ?? .live
        self.hosts = hosts
        self.supervisor = supervisor
        self.localAvailable = localAvailable
        self.signIn = signIn
        self.resolver = HostChatStoreResolver(hosts: hosts, signIn: signIn)
    }

    var changes: AnyPublisher<Void, Never> {
        let saved = NotificationCenter.default.publisher(for: UserDefaultsHostListStore.changed).map { _ in () }
        guard let supervisor else { return saved.eraseToAnyPublisher() }
        return saved.merge(with: supervisor.$state.map { _ in () }).eraseToAnyPublisher()
    }

    func sources(excluding current: Origin?) -> [BackgroundNotificationSource] {
        BackgroundNotificationSources.sources(
            hosts: hosts.hosts,
            engine: localAvailable ? runningIdentity : nil,
            ownPorts: supervisor?.ownPorts ?? [],
            localAvailable: localAvailable,
            excluding: current
        )
    }

    func readCookies(for source: BackgroundNotificationSource, url: URL, completion: @escaping ([HTTPCookie]?) -> Void) {
        guard let store = store(for: source) else {
            completion(nil)
            return
        }
        // The store is held only for this one read, so forgetting a host's
        // sign-in is never blocked by a stream that stays open.
        store.httpCookieStore.getAllCookies { cookies in
            _ = store
            completion(cookies)
        }
    }

    func switchRequest(for origin: Origin) -> ServerSwitchRequest? {
        BackgroundNotificationSources.switchRequest(
            for: origin,
            hosts: hosts.hosts,
            engineOrigin: localAvailable ? runningIdentity?.origin : nil,
            ownPorts: supervisor?.ownPorts ?? [],
            localAvailable: localAvailable
        )
    }

    private var runningIdentity: LocalEngineTLSIdentity? {
        guard let supervisor, case .running = supervisor.state else { return nil }
        return supervisor.runningTLSIdentity
    }

    /// This Mac reads the local engine's persistent store (the one its window
    /// session uses); a saved host reads its own saved store, resolved exactly
    /// like the pinned widgets do. An in-memory session leaves nothing to read.
    private func store(for source: BackgroundNotificationSource) -> WKWebsiteDataStore? {
        if source.tlsIdentity != nil {
            guard #available(macOS 14.0, *), signIn.persistentAvailable,
                  signIn.registry.isAvailable, signIn.registry.verifySnapshot(),
                  let identifier = signIn.registry.identifierIfPresent(for: .localEngine),
                  !signIn.retiredIdentifiers.contains(identifier) else { return nil }
            return WKWebsiteDataStore(forIdentifier: identifier)
        }
        guard let binding = resolver.binding(for: source.origin), case .saved = binding else { return nil }
        return resolver.makeStore(for: source.origin, binding: binding)
    }
}

/// The source and click decisions as pure functions.
enum BackgroundNotificationSources {
    static func sources(
        hosts: [HostRecord],
        engine: LocalEngineTLSIdentity?,
        ownPorts: Set<Int>,
        localAvailable: Bool,
        excluding current: Origin?
    ) -> [BackgroundNotificationSource] {
        var result: [BackgroundNotificationSource] = []
        var seen = Set<String>()
        if let current { seen.insert(current.canonicalKey) }
        if let engine, let origin = engine.origin, seen.insert(origin.canonicalKey).inserted {
            result.append(BackgroundNotificationSource(origin: origin, tlsIdentity: engine))
        }
        for record in hosts {
            // A saved spelling of the engine's own origin is This Mac, which is
            // listened to through its pinned identity or not at all.
            guard let origin = Origin(record.origin), origin.canonicalKey == record.origin,
                  !ServerSwitchChoices.isThisMac(origin, ownPorts: ownPorts, localAvailable: localAvailable),
                  seen.insert(origin.canonicalKey).inserted else { continue }
            result.append(BackgroundNotificationSource(origin: origin, tlsIdentity: nil))
        }
        return result
    }

    static func switchRequest(
        for origin: Origin,
        hosts: [HostRecord],
        engineOrigin: Origin?,
        ownPorts: Set<Int>,
        localAvailable: Bool
    ) -> ServerSwitchRequest? {
        if localAvailable,
           engineOrigin?.canonicalKey == origin.canonicalKey
            || ServerSwitchChoices.isThisMac(origin, ownPorts: ownPorts, localAvailable: true) {
            return .thisMac
        }
        if hosts.contains(where: { $0.origin == origin.canonicalKey }) { return .host(origin) }
        return nil
    }
}
