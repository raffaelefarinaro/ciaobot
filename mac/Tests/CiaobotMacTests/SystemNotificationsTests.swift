import AppKit
import XCTest
import UserNotifications

@testable import CiaobotMac

/// The whole assessment is a pure function over the snapshot, so these tests
/// never touch a bundle, a notification centre, or the operator's Mac.
final class NotificationAuthorizationAssessmentTests: XCTestCase {
    private func snapshot(
        _ authorization: UNAuthorizationStatus,
        alert: UNNotificationSetting = .enabled,
        center: UNNotificationSetting = .enabled
    ) -> NotificationSettingsSnapshot {
        NotificationSettingsSnapshot(
            authorization: authorization,
            alertSetting: alert,
            notificationCenterSetting: center
        )
    }

    func testAuthorizedWithBothChannelsEnabledIsAuthorized() {
        let snapshot = snapshot(.authorized, alert: .enabled, center: .enabled)

        XCTAssertEqual(NotificationAuthorizationAssessment.assess(snapshot), .authorized)
    }

    func testAuthorizedWithBothChannelsDisabledIsDeliveryOff() {
        let snapshot = snapshot(.authorized, alert: .disabled, center: .disabled)

        XCTAssertEqual(NotificationAuthorizationAssessment.assess(snapshot), .deliveryOff)
    }

    func testAuthorizedWithOnlyAlertsEnabledIsAuthorized() {
        let snapshot = snapshot(.authorized, alert: .enabled, center: .disabled)

        XCTAssertEqual(NotificationAuthorizationAssessment.assess(snapshot), .authorized)
    }

    func testAuthorizedWithOnlyNotificationCentreEnabledIsAuthorized() {
        let snapshot = snapshot(.authorized, alert: .disabled, center: .enabled)

        XCTAssertEqual(NotificationAuthorizationAssessment.assess(snapshot), .authorized)
    }

    func testDeniedStaysDeniedEvenWhenBothChannelsAreDisabled() {
        let snapshot = snapshot(.denied, alert: .disabled, center: .disabled)

        XCTAssertEqual(NotificationAuthorizationAssessment.assess(snapshot), .denied)
    }

    func testNotDeterminedStaysNotDeterminedEvenWhenBothChannelsAreDisabled() {
        let snapshot = snapshot(.notDetermined, alert: .disabled, center: .disabled)

        XCTAssertEqual(NotificationAuthorizationAssessment.assess(snapshot), .notDetermined)
    }

    func testProvisionalWithBothChannelsDisabledIsDeliveryOff() {
        let snapshot = snapshot(.provisional, alert: .disabled, center: .disabled)

        XCTAssertEqual(NotificationAuthorizationAssessment.assess(snapshot), .deliveryOff)
    }

    func testProvisionalWithBothChannelsEnabledIsAuthorized() {
        let snapshot = snapshot(.provisional, alert: .enabled, center: .enabled)

        XCTAssertEqual(NotificationAuthorizationAssessment.assess(snapshot), .authorized)
    }
}

/// The foreground rule is a pure function over a snapshot of the app and its
/// main window, so no test activates the app or opens a window.
final class ForegroundPresentationPolicyTests: XCTestCase {
    private let front = ForegroundSnapshot(
        appIsActive: true,
        windowIsVisible: true,
        windowIsMiniaturized: false,
        windowIsOnScreen: true
    )

    private let shown: UNNotificationPresentationOptions = [.banner, .list]

    func testFrontmostAppWithVisibleWindowPresentsNothing() {
        XCTAssertTrue(ForegroundPresentationPolicy.isShowingInApp(front))
        XCTAssertEqual(ForegroundPresentationPolicy.options(front), [])
    }

    func testAppBehindAnotherApplicationStillPresents() {
        var snapshot = front
        snapshot.appIsActive = false

        XCTAssertEqual(ForegroundPresentationPolicy.options(snapshot), shown)
    }

    func testMinimisedWindowStillPresents() {
        var snapshot = front
        snapshot.windowIsMiniaturized = true

        XCTAssertEqual(ForegroundPresentationPolicy.options(snapshot), shown)
    }

    func testClosedOrHiddenWindowStillPresents() {
        var snapshot = front
        snapshot.windowIsVisible = false

        XCTAssertEqual(ForegroundPresentationPolicy.options(snapshot), shown)
    }

    func testWindowOnAnotherSpaceOrFullyCoveredStillPresents() {
        var snapshot = front
        snapshot.windowIsOnScreen = false

        XCTAssertEqual(ForegroundPresentationPolicy.options(snapshot), shown)
    }

    func testRunningAppWithoutAnyWindowStillPresents() {
        XCTAssertEqual(ForegroundPresentationPolicy.options(.notShowing), shown)
    }

    @MainActor
    func testActiveAppWithNoMainWindowIsNotShowing() {
        let snapshot = ForegroundSnapshot.live(appIsActive: true, mainWindow: nil)

        XCTAssertFalse(ForegroundPresentationPolicy.isShowingInApp(snapshot))
    }

    @MainActor
    func testLiveSnapshotReadsAWindowThatWasNeverOrderedIn() {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 200, height: 120),
            styleMask: [.titled],
            backing: .buffered,
            defer: true
        )
        window.isReleasedWhenClosed = false

        let snapshot = ForegroundSnapshot.live(appIsActive: true, mainWindow: window)

        XCTAssertFalse(snapshot.windowIsVisible)
        XCTAssertFalse(ForegroundPresentationPolicy.isShowingInApp(snapshot))
    }

    @MainActor
    func testClientRequiresAcknowledgmentAndRechecksTheWindowAtDeliveryTime() async {
        var snapshot = front
        let target = ChatNotificationTarget(chatID: "chat", origin: "https://fixture:443")
        var acknowledge = false
        var loseFocus = false
        let client = SystemNotificationPermissionClient(foreground: { snapshot }, confirmPage: { _, _, _ in
            if loseFocus { snapshot.appIsActive = false }
            return acknowledge
        })
        let declined = await client.presentationOptions(target: target, title: "Result", body: "Done")
        XCTAssertEqual(declined, shown)
        acknowledge = true
        let confirmed = await client.presentationOptions(target: target, title: "Result", body: "Done")
        XCTAssertEqual(confirmed, [])
        loseFocus = true
        let stale = await client.presentationOptions(target: target, title: "Result", body: "Done")
        XCTAssertEqual(stale, shown)
    }

    @MainActor
    func testMissingAndLatePageRepliesFavorDelivery() async {
        var late: ((Bool) -> Void)?
        let shown = await ForegroundPageReceipt.timelyReply(timeout: .milliseconds(5)) { late = $0 }
        XCTAssertFalse(shown)
        late?(true)
    }
}
