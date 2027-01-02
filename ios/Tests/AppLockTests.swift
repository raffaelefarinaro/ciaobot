import LocalAuthentication
import XCTest
@testable import Ciaobot

@MainActor
final class AppLockTests: XCTestCase {
    private func isolatedDefaults() -> UserDefaults {
        let suite = UUID().uuidString
        addTeardownBlock { UserDefaults.standard.removePersistentDomain(forName: suite) }
        return UserDefaults(suiteName: suite)!
    }

    func testOptInAndDisableRequireSuccessfulAuthentication() async {
        let defaults = isolatedDefaults()
        var allow = false
        let lock = AppLock(defaults: defaults) { _, _ in allow }
        XCTAssertFalse(lock.enabled)
        XCTAssertFalse(lock.locked)
        XCTAssertFalse(lock.activate())
        await lock.setEnabled(true)
        XCTAssertFalse(lock.enabled)
        allow = true
        await lock.setEnabled(true)
        XCTAssertTrue(lock.enabled)
        XCTAssertFalse(lock.locked)
        allow = false
        await lock.setEnabled(false)
        XCTAssertTrue(AppLock(defaults: defaults).locked)
        allow = true
        await lock.setEnabled(false)
        XCTAssertFalse(AppLock(defaults: defaults).locked)
    }

    func testColdLaunchAlwaysLocksAndCancellationRequiresExplicitRetry() async {
        let defaults = isolatedDefaults()
        let initial = AppLock(defaults: defaults) { _, _ in true }
        await initial.setEnabled(true)
        initial.setTimeout(.fifteenMinutes)
        var attempts = 0
        let lock = AppLock(defaults: defaults) { _, _ in
            attempts += 1
            if attempts == 1 { throw LAError(.userCancel) }
            return true
        }
        XCTAssertEqual(lock.timeout, .fifteenMinutes)
        XCTAssertTrue(lock.locked)
        XCTAssertTrue(lock.activate())
        await lock.unlock()
        XCTAssertTrue(lock.locked)
        XCTAssertNil(lock.failure)
        XCTAssertFalse(lock.activate())
        await lock.setEnabled(false)
        XCTAssertTrue(lock.enabled)
        await lock.unlock()
        XCTAssertFalse(lock.locked)
        XCTAssertEqual(attempts, 2)
    }

    func testColdAddServerLinkWaitsForSuccessfulRetryAndActiveScene() async {
        let defaults = isolatedDefaults()
        let initial = AppLock(defaults: defaults) { _, _ in true }
        await initial.setEnabled(true)
        var cancel = true
        let lock = AppLock(defaults: defaults) { _, _ in
            if cancel { throw LAError(.userCancel) }
            return true
        }
        let model = AppModel(lock: lock)
        model.handle(DeepLink.addServer.url)
        XCTAssertFalse(model.showingAddServer)
        XCTAssertTrue(lock.activate())
        await lock.unlock()
        XCTAssertFalse(lock.allowsActions)
        XCTAssertFalse(model.showingAddServer)
        cancel = false
        lock.resignActive() // Face ID may finish before didActivate.
        await lock.unlock()
        XCTAssertFalse(model.showingAddServer)
        XCTAssertFalse(lock.activate())
        XCTAssertTrue(model.showingAddServer)
        model.showingAddServer = false
        XCTAssertFalse(lock.activate())
        XCTAssertFalse(model.showingAddServer)
    }

    func testColdQuickActionReplacesPendingLinkWithoutRunningBeforeUnlock() async {
        let defaults = isolatedDefaults()
        let initial = AppLock(defaults: defaults) { _, _ in true }
        await initial.setEnabled(true)
        var allow = false
        let lock = AppLock(defaults: defaults) { _, _ in allow }
        let model = AppModel(lock: lock)
        model.handle(DeepLink.addServer.url)
        let dispatcher = QuickActionDispatcher()
        // An unknown server must never fall back to an installed one.
        dispatcher.submit(.voice, server: UUID())
        dispatcher.install(model.start)
        XCTAssertTrue(lock.activate())
        await lock.unlock()
        XCTAssertFalse(lock.allowsActions)
        XCTAssertFalse(model.showingAddServer)
        allow = true
        await lock.unlock()
        XCTAssertTrue(lock.allowsActions)
        XCTAssertFalse(model.showingAddServer)
    }

    func testLaunchBeforeActivationWaitsForTimeoutDecision() async {
        let lock = AppLock(defaults: isolatedDefaults()) { _, _ in true }
        XCTAssertFalse(lock.activate())
        await lock.setEnabled(true)
        lock.setTimeout(.minute)
        var delivered = 0
        let start = ContinuousClock.now
        lock.enterBackground(at: start)
        lock.whenUnlocked { delivered += 1 }
        XCTAssertFalse(lock.locked)
        XCTAssertFalse(lock.allowsActions)
        XCTAssertEqual(delivered, 0)
        XCTAssertTrue(lock.activate(at: start + .seconds(60)))
        XCTAssertEqual(delivered, 0)
        await lock.unlock()
        XCTAssertEqual(delivered, 1)
        lock.enterBackground(at: start + .seconds(65))
        lock.whenUnlocked { delivered += 1 }
        XCTAssertEqual(delivered, 1)
        XCTAssertFalse(lock.activate(at: start + .seconds(66)))
        XCTAssertEqual(delivered, 2)
    }

    func testTimeoutCountsOnlyUninterruptedBackgroundTime() async {
        let lock = AppLock(defaults: isolatedDefaults()) { _, _ in true }
        await lock.setEnabled(true)
        lock.setTimeout(.minute)
        let start = ContinuousClock.now
        lock.enterBackground(at: start)
        XCTAssertFalse(lock.activate(at: start + .seconds(59)))
        XCTAssertFalse(lock.locked)
        lock.enterBackground(at: start + .seconds(60))
        lock.enterBackground(at: start + .seconds(90))
        XCTAssertTrue(lock.activate(at: start + .seconds(120)))
        XCTAssertTrue(lock.locked)
        await lock.unlock()
        lock.setTimeout(.immediately)
        XCTAssertFalse(lock.activate())
        XCTAssertFalse(lock.locked)
        lock.enterBackground()
        XCTAssertTrue(lock.locked)
        XCTAssertTrue(lock.activate())
    }

    func testStaleSuccessCannotUnlockAfterBackgrounding() async {
        let defaults = isolatedDefaults()
        let initial = AppLock(defaults: defaults) { _, _ in true }
        await initial.setEnabled(true)
        var interrupt: (() -> Void)?
        let lock = AppLock(defaults: defaults) { _, _ in
            interrupt?()
            return true
        }
        interrupt = { [weak lock] in lock?.enterBackground() }
        XCTAssertTrue(lock.activate())
        await lock.unlock()
        XCTAssertTrue(lock.locked)
        XCTAssertFalse(lock.authenticating)
        XCTAssertTrue(lock.activate())
        interrupt = nil
        await lock.unlock()
        XCTAssertFalse(lock.locked)
    }
}
