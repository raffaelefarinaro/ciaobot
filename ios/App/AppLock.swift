import LocalAuthentication
import SwiftUI

@MainActor
final class AppLock: ObservableObject {
    static let shared = AppLock()

    enum Timeout: Int, CaseIterable {
        case immediately = 0, minute = 60, fiveMinutes = 300, fifteenMinutes = 900
    }

    @Published private(set) var enabled: Bool
    @Published private(set) var locked: Bool
    @Published private(set) var authenticating = false
    @Published private(set) var failure: String?
    @Published private(set) var timeout: Timeout
    @Published private(set) var active = false
    private var pendingLaunch: (() -> Void)?

    // Incoming URLs and intents can precede didActivate and its timeout check.
    var allowsActions: Bool { !enabled || (active && !locked) }

    func whenUnlocked(_ launch: @escaping () -> Void) {
        // Match QuickActionDispatcher: a newer request supersedes an older one.
        pendingLaunch = launch
        deliverIfAllowed()
    }

    private func deliverIfAllowed() {
        guard allowsActions, let launch = pendingLaunch else { return }
        pendingLaunch = nil
        launch()
    }

    private let defaults: UserDefaults
    private var backgrounded: ContinuousClock.Instant?
    private var context: LAContext?
    private var promptOnActivation: Bool
    private let evaluate: (LAContext, String) async throws -> Bool

    init(defaults: UserDefaults = .standard,
         evaluate: @escaping (LAContext, String) async throws -> Bool = { context, reason in
             try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
         }) {
        self.defaults = defaults
        self.evaluate = evaluate
        let enabled = defaults.bool(forKey: "appLock.enabled")
        self.enabled = enabled
        locked = enabled
        promptOnActivation = enabled
        timeout = Timeout(rawValue: defaults.integer(forKey: "appLock.timeout")) ?? .immediately
    }

    func setTimeout(_ value: Timeout) {
        guard enabled, !locked, !authenticating else { return }
        timeout = value
        defaults.set(value.rawValue, forKey: "appLock.timeout")
    }

    func setEnabled(_ value: Bool) async {
        guard !locked, value != enabled else { return }
        guard await authenticate(value ? tr("Enable app lock") : tr("Disable app lock")) else { return }
        defaults.set(value, forKey: "appLock.enabled")
        enabled = value
        deliverIfAllowed()
    }

    func resignActive() {
        active = false
    }

    func enterBackground(at now: ContinuousClock.Instant = .now) {
        resignActive()
        context?.invalidate()
        context = nil
        authenticating = false
        failure = nil
        guard enabled, backgrounded == nil else { return }
        backgrounded = now
        if timeout == .immediately { locked = true }
        promptOnActivation = true
    }

    /// Authentication temporarily resigns active. Only a real background trip
    /// starts the timer or rearms automatic prompting after cancellation.
    func activate(at now: ContinuousClock.Instant = .now) -> Bool {
        if let backgrounded {
            if backgrounded.duration(to: now) >= .seconds(timeout.rawValue) { locked = true }
            self.backgrounded = nil
        }
        active = true
        let prompt = locked && promptOnActivation
        promptOnActivation = false
        deliverIfAllowed()
        return prompt
    }

    func unlock() async {
        guard locked, await authenticate(tr("Unlock Ciaobot")) else { return }
        locked = false
        deliverIfAllowed()
    }

    private func authenticate(_ reason: String) async -> Bool {
        guard context == nil, backgrounded == nil else { return false }
        let attempt = LAContext()
        context = attempt
        authenticating = true
        failure = nil
        defer {
            if context === attempt {
                context = nil
                authenticating = false
            }
        }
        do {
            let success = try await evaluate(attempt, reason)
            return context === attempt && success
        } catch {
            if context === attempt, (error as? LAError)?.code != .userCancel {
                failure = error.localizedDescription
            }
            return false
        }
    }
}
