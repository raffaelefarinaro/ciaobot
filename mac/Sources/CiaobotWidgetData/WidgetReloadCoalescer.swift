import Foundation

#if os(macOS)
/// Rewriting the App Group file does not move the expiry entry in a
/// timeline WidgetKit has already loaded. One reload covers every server.
public struct WidgetTimelineRenewal {
    private var lastRequest: Date?

    public init() {}

    public mutating func shouldReload(changed: Bool, at now: Date) -> Bool {
        if !changed, let lastRequest {
            let elapsed = now.timeIntervalSince(lastRequest)
            if elapsed >= 0, elapsed < WidgetSnapshot.lifetime / 2 { return false }
        }
        lastRequest = now
        return true
    }
}

#endif

/// Collects widget reload requests and passes them to WidgetKit at most once
/// per `window`, naming every kind asked for meanwhile. A burst of events (a
/// turn ending, its feed refresh and a task write land within a second) then
/// costs one reload: WidgetKit throttles frequent reloads even from a running
/// app, and outside the foreground each reload spends the widget's daily budget.
/// The app writes the shared snapshot first and requests the reload after, so
/// whichever reload runs reads the newest file.
@MainActor
public final class WidgetReloadCoalescer {
    /// Nonisolated: it is the default window a caller passes in from any
    /// context, and a constant holds no actor state.
    nonisolated public static let window: TimeInterval = 1

    private let delay: TimeInterval
    private let schedule: (TimeInterval, @escaping @MainActor () -> Void) -> Void
    private let reload: (Set<String>) -> Void
    private var pending = Set<String>()

    public init(
        delay: TimeInterval = WidgetReloadCoalescer.window,
        schedule: @escaping (TimeInterval, @escaping @MainActor () -> Void) -> Void = { delay, work in
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { MainActor.assumeIsolated { work() } }
        },
        reload: @escaping (Set<String>) -> Void
    ) {
        self.delay = delay
        self.schedule = schedule
        self.reload = reload
    }

    public func request(_ kinds: String...) {
        request(Set(kinds))
    }

    public func request(_ kinds: Set<String>) {
        guard !kinds.isEmpty else { return }
        let idle = pending.isEmpty
        pending.formUnion(kinds)
        guard idle else { return }
        schedule(delay) { [weak self] in self?.flush() }
    }

    /// Sends what is pending now, for a last reload before the app leaves.
    public func flush() {
        guard !pending.isEmpty else { return }
        let kinds = pending
        pending.removeAll()
        reload(kinds)
    }
}
