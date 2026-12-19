import UserNotifications
import WebKit
import XCTest
@testable import Ciaobot

final class NotificationSettingsTests: XCTestCase {
    func testOptOutClearsPendingAndDeliveredReplyActionsAndBadge() {
        final class Center: NotificationCleanup {
            var pending = ["chat"]
            var delivered = ["reply", "answer"]
            var badge = 3
            func removeAllPendingNotificationRequests() { pending.removeAll() }
            func removeAllDeliveredNotifications() { delivered.removeAll() }
            func setBadgeCount(_ count: Int, withCompletionHandler completionHandler: (@Sendable (Error?) -> Void)?) {
                badge = count
            }
        }
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preference = NotificationPreference(defaults: defaults)
        let center = Center()
        preference.disable(in: center)
        XCTAssertFalse(preference.enabled)
        XCTAssertTrue(center.pending.isEmpty)
        XCTAssertTrue(center.delivered.isEmpty)
        XCTAssertEqual(center.badge, 0)
    }

    @MainActor
    func testMutationRequiresSameSignedInSessionAndNativeConfirmation() async {
        let signedIn = SessionVault.Session(value: "session", expires: nil)
        let expired = SessionVault.Session(value: "session", expires: .distantPast)
        let permission = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        let current = NotificationPreference(defaults: .standard).status(permission)
        for action in [NotificationAction.enable, .disable, .openSettings] {
            for invalid in [nil, expired, SessionVault.Session(value: "", expires: nil)] {
                let result = await Notifications.perform(action, active: { true }, session: { invalid }) {
                    XCTFail("A signed-out page cannot present a confirmation")
                    return false
                }
                XCTAssertEqual(result, "unavailable")
            }
            let cancelled = await Notifications.perform(action, active: { true }, session: { signedIn }) { false }
            XCTAssertEqual(cancelled, current)
            var session = signedIn
            let changed = await Notifications.perform(action, active: { true }, session: { session }) {
                session = .init(value: "different", expires: nil)
                return true
            }
            XCTAssertEqual(changed, "unavailable")
            var visible = true
            let hidden = await Notifications.perform(action, active: { visible }, session: { signedIn }) {
                visible = false
                return true
            }
            XCTAssertEqual(hidden, "unavailable")
        }
    }

    @MainActor
    func testWebKitReplyUsesSystemStatusAndRejectsHiddenMutationsAndWrongOrigins() async throws {
        let server = Server(origin: ServerOrigin("https://studio.local:8443")!)
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        var paired = true
        WebViewPool.installNativeBridge(in: configuration.userContentController, server: server,
                                        homeSwitcher: { _ in }, paired: { _ in paired })
        let page = WKWebView(frame: .zero, configuration: configuration)
        func load(_ url: URL) async throws {
            page.loadSimulatedRequest(URLRequest(url: url), responseHTML: "<iframe srcdoc='hello'></iframe>")
            let deadline = ContinuousClock.now + .seconds(5)
            while page.isLoading && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
        }
        try await load(server.origin.url)
        let permission = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        let expected = NotificationPreference(defaults: .standard).status(permission)
        func evaluate(_ script: String) async throws -> Any {
            try await withCheckedThrowingContinuation { continuation in
                page.callAsyncJavaScript(script, in: nil, in: .page) { continuation.resume(with: $0) }
            }
        }
        let replies = try await evaluate("""
            const notify = window.ciaobotNative.notifications;
            return await Promise.all([notify('status'), notify('disable'), notify('bogus'),
                frames[0].webkit.messageHandlers.ciaoNotifications.postMessage('status')]);
            """)
        XCTAssertEqual(replies as? [String], [expected, "unavailable", "unavailable", "unavailable"])
        for origin in ["https://studio.local", "http://studio.local:8443", "https://other.local:8443", server.origin.description] {
            paired = origin != server.origin.description
            try await load(ServerOrigin(origin)!.url)
            let result = try await evaluate("return await window.ciaobotNative.notifications('status')")
            XCTAssertEqual(result as? String, "unavailable", origin)
        }
    }

    func testPreferenceSurvivesRelaunchAndDefaultsOnForExistingInstalls() {
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preference = NotificationPreference(defaults: defaults)
        XCTAssertTrue(preference.enabled)
        for status in [UNAuthorizationStatus.authorized, .provisional, .ephemeral] {
            XCTAssertEqual(preference.status(status), "on")
        }
        XCTAssertEqual(preference.status(.denied), "denied")
        XCTAssertEqual(preference.status(.notDetermined), "notDetermined")
        preference.enabled = false
        XCTAssertEqual(NotificationPreference(defaults: UserDefaults(suiteName: suite)!).status(.authorized), "off")
        XCTAssertEqual(preference.status(.denied), "off")
        preference.enabled = true
        XCTAssertEqual(preference.status(.denied), "denied")
    }

    func testOnlyStatusCanRunOnAnInactivePairedPage() {
        XCTAssertEqual(NotificationAction("status", active: false), .status)
        for action in ["enable", "disable", "openSettings"] {
            XCTAssertNil(NotificationAction(action, active: false))
            XCTAssertEqual(NotificationAction(action, active: true)?.rawValue, action)
        }
        XCTAssertNil(NotificationAction("toggle", active: true))
        XCTAssertNil(NotificationAction(["action": "enable"], active: true))
    }
}
