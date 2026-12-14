import XCTest
import Combine
import AppKit

@testable import CiaobotMac

@MainActor
final class AppSettingsFakeNotifications: NotificationMenuProviding {
    let subject: CurrentValueSubject<ChatNotificationState, Never>
    let streamSubject: CurrentValueSubject<ChatNotificationStreamStatus, Never>
    private(set) var actionCount = 0
    private(set) var refreshCount = 0
    var performResult = true

    init(_ state: ChatNotificationState = .off, stream: ChatNotificationStreamStatus = .ready) {
        subject = CurrentValueSubject(state)
        streamSubject = CurrentValueSubject(stream)
    }

    var state: ChatNotificationState { subject.value }
    var statePublisher: AnyPublisher<ChatNotificationState, Never> { subject.eraseToAnyPublisher() }
    var streamStatus: ChatNotificationStreamStatus { streamSubject.value }
    var streamStatusPublisher: AnyPublisher<ChatNotificationStreamStatus, Never> { streamSubject.eraseToAnyPublisher() }

    func performMenuAction() -> Bool { actionCount += 1; return performResult }
    func refreshIfNeeded() {}
    func refreshAuthorization() { refreshCount += 1 }
    func stop() {}
}

/// Records what the bridge asked of the updater. Sparkle is never reached.
@MainActor
final class AppSettingsFakeUpdates: ClientUpdateControlling {
    var canCheckForUpdates: Bool
    var unavailableReason: String?
    var automaticallyInstallsUpdates: Bool
    private(set) var checkCount = 0
    private(set) var automaticSets: [Bool] = []
    let changeSubject = PassthroughSubject<Void, Never>()

    init(canCheck: Bool = true, reason: String? = nil, automatic: Bool = false) {
        canCheckForUpdates = canCheck
        unavailableReason = reason
        automaticallyInstallsUpdates = automatic
    }

    var changes: AnyPublisher<Void, Never> { changeSubject.eraseToAnyPublisher() }
    func setAutomaticallyInstallsUpdates(_ on: Bool) {
        automaticSets.append(on)
        automaticallyInstallsUpdates = on
    }
    func start() {}
    func checkForUpdates() { checkCount += 1 }
}

@MainActor
final class AppSettingsFakeSystemSettings: SystemSettingsOpening {
    private(set) var notificationSettingsCount = 0
    func openNotificationSettings() { notificationSettingsCount += 1 }
    func openLoginItemsSettings() {}
}

@MainActor
final class AppSettingsBridgeTests: XCTestCase {
    private let allStates: [ChatNotificationState] = [
        .off, .on, .denied, .deliveryOff, .unavailable(.unbundled),
    ]
    private let expectedNames = ["off", "on", "denied", "deliveryOff", "unavailable"]
    private let expectedActions = ["toggle", "toggle", "openSystemSettings", "openSystemSettings", "none"]

    func testSnapshotBeforeBindHasNullNotifications() {
        let snapshot = AppSettingsBridge().snapshot()
        XCTAssertEqual(snapshot["v"] as? Int, 1)
        XCTAssertTrue(snapshot["notifications"] is NSNull)
        XCTAssertTrue(snapshot["updates"] is NSNull)
        XCTAssertTrue(snapshot["newChatShortcut"] is NSNull)
    }

    func testRefreshNotificationsReadsTheProviderWithoutPerformingAnAction() {
        let bridge = AppSettingsBridge()
        let notifications = AppSettingsFakeNotifications(.deliveryOff)
        bridge.bind(notifications: notifications, systemSettings: nil)

        bridge.refreshNotifications()

        XCTAssertEqual(notifications.refreshCount, 1)
        XCTAssertEqual(notifications.actionCount, 0)
    }

    func testSnapshotUpdatesIsNullWithoutAnUpdater() {
        let bridge = AppSettingsBridge()
        bridge.bind(notifications: AppSettingsFakeNotifications(), systemSettings: nil)
        XCTAssertTrue(bridge.snapshot()["updates"] is NSNull)
    }

    func testSnapshotMapsUpdates() throws {
        let cases: [(AppSettingsFakeUpdates, [String: Any])] = [
            (AppSettingsFakeUpdates(canCheck: true, automatic: false),
             ["available": true, "automatic": false, "canCheck": true, "reason": ""]),
            (AppSettingsFakeUpdates(canCheck: false, automatic: true),
             ["available": true, "automatic": true, "canCheck": false, "reason": ""]),
            (AppSettingsFakeUpdates(canCheck: false, reason: "Updates are unavailable in a debug build."),
             ["available": false, "automatic": false, "canCheck": false, "reason": "Updates are unavailable in a debug build."]),
        ]
        for (updates, expected) in cases {
            let bridge = AppSettingsBridge()
            bridge.bind(notifications: AppSettingsFakeNotifications(), systemSettings: nil, updates: updates)
            let value = try XCTUnwrap(bridge.snapshot()["updates"] as? [String: Any])
            XCTAssertEqual(Set(value.keys), ["available", "automatic", "canCheck", "reason"])
            XCTAssertEqual(value["available"] as? Bool, expected["available"] as? Bool)
            XCTAssertEqual(value["automatic"] as? Bool, expected["automatic"] as? Bool)
            XCTAssertEqual(value["canCheck"] as? Bool, expected["canCheck"] as? Bool)
            XCTAssertEqual(value["reason"] as? String, expected["reason"] as? String)
        }
    }

    func testCheckForUpdatesRunsOnlyWhenAvailableAndIdle() {
        let cases: [(AppSettingsFakeUpdates, Bool)] = [
            (AppSettingsFakeUpdates(canCheck: true), true),
            (AppSettingsFakeUpdates(canCheck: false), false),
            (AppSettingsFakeUpdates(canCheck: true, reason: "No feed."), false),
        ]
        for (updates, expected) in cases {
            let bridge = AppSettingsBridge()
            bridge.bind(notifications: AppSettingsFakeNotifications(), systemSettings: nil, updates: updates)
            XCTAssertEqual(bridge.checkForUpdates(), expected)
            XCTAssertEqual(updates.checkCount, expected ? 1 : 0)
        }
        XCTAssertFalse(AppSettingsBridge().checkForUpdates(), "An unbound bridge has no updater to check.")
    }

    func testSetAutomaticUpdatesRunsOnlyWhenAvailable() {
        let available = AppSettingsFakeUpdates(automatic: false)
        let bridge = AppSettingsBridge()
        bridge.bind(notifications: AppSettingsFakeNotifications(), systemSettings: nil, updates: available)
        XCTAssertTrue(bridge.setAutomaticUpdates(true))
        XCTAssertEqual(available.automaticSets, [true])

        let unavailable = AppSettingsFakeUpdates(reason: "No key.")
        let refused = AppSettingsBridge()
        refused.bind(notifications: AppSettingsFakeNotifications(), systemSettings: nil, updates: unavailable)
        XCTAssertFalse(refused.setAutomaticUpdates(true))
        XCTAssertTrue(unavailable.automaticSets.isEmpty, "An unavailable updater must not be changed.")
        XCTAssertFalse(AppSettingsBridge().setAutomaticUpdates(true))
    }

    func testPerformStillRefusesUpdateOps() {
        let updates = AppSettingsFakeUpdates()
        let bridge = AppSettingsBridge()
        bridge.bind(notifications: AppSettingsFakeNotifications(), systemSettings: nil, updates: updates)
        XCTAssertFalse(bridge.perform("checkForUpdates"), "Update ops take their own entry points.")
        XCTAssertEqual(updates.checkCount, 0)
    }

    func testChangesFireOnUpdaterChanges() {
        let updates = AppSettingsFakeUpdates()
        let bridge = AppSettingsBridge()
        bridge.bind(notifications: AppSettingsFakeNotifications(), systemSettings: nil, updates: updates)
        var count = 0
        let token = bridge.changes.sink { count += 1 }
        updates.changeSubject.send()
        XCTAssertEqual(count, 1)
        token.cancel()
    }

    func testSnapshotMapsEveryState() throws {
        for (index, state) in allStates.enumerated() {
            for stream in [ChatNotificationStreamStatus.ready, .connecting] {
                let bridge = AppSettingsBridge()
                bridge.bind(notifications: AppSettingsFakeNotifications(state, stream: stream), systemSettings: nil)
                let value = try XCTUnwrap(bridge.snapshot()["notifications"] as? [String: Any])
                XCTAssertEqual(Set(value.keys), ["state", "ready", "action", "title", "detail"])
                XCTAssertEqual(value["state"] as? String, expectedNames[index])
                XCTAssertEqual(value["ready"] as? Bool, stream == .ready)
                XCTAssertEqual(value["action"] as? String, expectedActions[index])
                XCTAssertEqual(value["title"] as? String, MenuBarController.notificationTitle(for: state, streamStatus: stream))
                XCTAssertEqual(value["detail"] as? String, MenuBarController.notificationToolTip(for: state, streamStatus: stream))
            }
        }
    }

    func testToggleCallsPerformMenuActionOnce() {
        for state in [ChatNotificationState.off, .on] {
            let fake = AppSettingsFakeNotifications(state)
            let settings = AppSettingsFakeSystemSettings()
            let bridge = AppSettingsBridge()
            bridge.bind(notifications: fake, systemSettings: settings)
            XCTAssertTrue(bridge.perform("notifications"))
            XCTAssertEqual(fake.actionCount, 1)
            XCTAssertEqual(settings.notificationSettingsCount, 0)
        }
    }

    func testToggleThatDidNothingIsNotReportedAsSuccess() {
        let fake = AppSettingsFakeNotifications(.off)
        fake.performResult = false
        let bridge = AppSettingsBridge()
        bridge.bind(notifications: fake, systemSettings: nil)
        XCTAssertFalse(bridge.perform("notifications"))
    }

    func testDeniedAndDeliveryOffOpenSystemSettingsOnly() {
        for state in [ChatNotificationState.denied, .deliveryOff] {
            let fake = AppSettingsFakeNotifications(state)
            let settings = AppSettingsFakeSystemSettings()
            let bridge = AppSettingsBridge()
            bridge.bind(notifications: fake, systemSettings: settings)
            XCTAssertTrue(bridge.perform("notifications"))
            XCTAssertEqual(settings.notificationSettingsCount, 1)
            XCTAssertEqual(fake.actionCount, 0, "Opening System Settings must not toggle the opt-in.")
        }
    }

    func testUnavailableRefuses() {
        let fake = AppSettingsFakeNotifications(.unavailable(.unbundled))
        let settings = AppSettingsFakeSystemSettings()
        let bridge = AppSettingsBridge()
        bridge.bind(notifications: fake, systemSettings: settings)
        XCTAssertFalse(bridge.perform("notifications"))
        XCTAssertEqual(fake.actionCount, 0)
        XCTAssertEqual(settings.notificationSettingsCount, 0)
    }

    func testUnknownOpRefuses() {
        let fake = AppSettingsFakeNotifications(.off)
        let bridge = AppSettingsBridge()
        bridge.bind(notifications: fake, systemSettings: nil)
        for op in ["get", "checkForUpdates", "", "Notifications"] {
            XCTAssertFalse(bridge.perform(op), op)
        }
        XCTAssertEqual(fake.actionCount, 0)
        XCTAssertFalse(AppSettingsBridge().perform("notifications"), "An unbound bridge has nothing to act on.")
    }

    func testChangesFireOnStateAndStreamChanges() {
        let fake = AppSettingsFakeNotifications(.off, stream: .connecting)
        let bridge = AppSettingsBridge()
        bridge.bind(notifications: fake, systemSettings: nil)
        var count = 0
        let token = bridge.changes.sink { count += 1 }
        XCTAssertEqual(count, 0, "Binding replays the current value but is not a change.")
        fake.subject.send(.on)
        XCTAssertEqual(count, 1)
        fake.streamSubject.send(.ready)
        XCTAssertEqual(count, 2)
        token.cancel()
    }

    func testMenuAndBridgeShareTheRule() throws {
        for state in allStates {
            let fake = AppSettingsFakeNotifications(state)
            let settings = AppSettingsFakeSystemSettings()
            let controller = MenuBarController(
                status: AppSessionStatus(),
                statusItemFactory: NoopStatusItemFactory(),
                openWindow: {},
                quit: {},
                notifications: fake,
                systemSettings: settings
            )
            controller.start()
            let title = MenuBarController.notificationTitle(for: state, streamStatus: .ready)
            let item = try XCTUnwrap(Self.find(title, in: try XCTUnwrap(controller.menu)), title)
            switch state.settingAction {
            case .toggle:
                XCTAssertEqual(item.action, #selector(MenuBarController.toggleNotifications(_:)))
                XCTAssertTrue(item.isEnabled)
            case .openSystemSettings:
                XCTAssertEqual(item.action, #selector(MenuBarController.openNotificationSettings(_:)))
                XCTAssertTrue(item.isEnabled)
            case .none:
                XCTAssertNil(item.action)
                XCTAssertFalse(item.isEnabled)
            }
        }
    }

    private static func find(_ title: String, in menu: NSMenu) -> NSMenuItem? {
        for item in menu.items {
            if item.title == title { return item }
            if let submenu = item.submenu, let found = find(title, in: submenu) { return found }
        }
        return nil
    }
}

@MainActor
private final class NoopStatusItem: MenuBarStatusItem {
    var title: String?
    var image: NSImage?
    var toolTip: String?
    var menu: NSMenu?
    var isVisible = false
    func remove() {}
}

@MainActor
private final class NoopStatusItemFactory: StatusItemFactory {
    func makeStatusItem(length: CGFloat) -> MenuBarStatusItem { NoopStatusItem() }
}
