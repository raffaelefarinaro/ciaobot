import XCTest
import Combine
import WebKit

@testable import CiaobotMac

@MainActor
private final class ManagementFakeLoginItem: LoginItemControlling {
    var state: LoginItemState
    private(set) var registerCount = 0
    private(set) var unregisterCount = 0

    init(_ state: LoginItemState) { self.state = state }
    func refresh() {}
    func register() throws { registerCount += 1; state = .enabled }
    func unregister() throws { unregisterCount += 1; state = .notRegistered }
}

@MainActor
private final class ManagementFakeSettingsOpener: SystemSettingsOpening {
    private(set) var loginItemsCount = 0
    func openNotificationSettings() {}
    func openLoginItemsSettings() { loginItemsCount += 1 }
}

@MainActor
private final class ManagementNoopStatusItem: MenuBarStatusItem {
    var title: String?
    var image: NSImage?
    var toolTip: String?
    var menu: NSMenu?
    var isVisible = false
    func remove() {}
}

@MainActor
private struct ManagementNoopStatusItemFactory: StatusItemFactory {
    func makeStatusItem(length: CGFloat) -> MenuBarStatusItem { ManagementNoopStatusItem() }
}

@MainActor
private final class ManagementFakeContext: ConnectionContext {
    let subject = PassthroughSubject<Void, Never>()
    var isConnected = true
    var currentOrigin: Origin?
    var dataStore: WKWebsiteDataStore?
    var tlsIdentity: LocalEngineTLSIdentity?
    var connectionPublisher: AnyPublisher<Void, Never> { subject.eraseToAnyPublisher() }
}

@MainActor
private final class ManagementFakeCookies: ChatCookieProviding {
    func cookies(for url: URL, completion: @escaping ([HTTPCookie]) -> Void) {
        let cookie = HTTPCookie(properties: [
            .domain: "127.0.0.1", .path: "/", .name: "ciao_session", .value: "session", .secure: "TRUE",
        ])
        completion(cookie.map { [$0] } ?? [])
    }
}

@MainActor
private final class ManagementFakeTransport: MacManagementTransporting {
    var responses: [Result<[String: Any], MacManagementTransportFailure>] = []
    private(set) var bodies: [[String: Any]] = []
    private(set) var cookieHeaders: [String] = []

    func exchange(
        origin: Origin,
        tlsIdentity: LocalEngineTLSIdentity,
        cookieHeader: String,
        body: [String: Any]
    ) async -> Result<[String: Any], MacManagementTransportFailure> {
        bodies.append(body)
        cookieHeaders.append(cookieHeader)
        guard !responses.isEmpty else { return .failure(.requestFailed) }
        return responses.removeFirst()
    }
}

@MainActor
final class MacManagementBridgeTests: XCTestCase {
    private func bindBridge(
        updates: AppSettingsFakeUpdates,
        loginItem: LoginItemControlling? = nil,
        opener: SystemSettingsOpening? = nil
    ) -> (AppSettingsBridge, MenuBarController?) {
        let bridge = AppSettingsBridge()
        bridge.bind(notifications: AppSettingsFakeNotifications(), systemSettings: opener, updates: updates)
        guard let loginItem else { return (bridge, nil) }
        let controller = MenuBarController(
            status: AppSessionStatus(),
            statusItemFactory: ManagementNoopStatusItemFactory(),
            openWindow: {},
            quit: {},
            notifications: AppSettingsFakeNotifications(),
            loginItem: loginItem,
            systemSettings: opener,
            updates: updates
        )
        controller.start()
        bridge.bindDeviceSettings(controller)
        return (bridge, controller)
    }

    func testManagementSnapshotReusesNativeUpdatesState() throws {
        let updates = AppSettingsFakeUpdates(canCheck: true, automatic: true)
        let (bridge, _) = bindBridge(updates: updates)
        let snapshot = bridge.managementSnapshot()
        XCTAssertTrue(snapshot["keepAwake"] is NSNull)
        XCTAssertTrue(snapshot["startAtSignIn"] is NSNull)
        let block = try XCTUnwrap(snapshot["updates"] as? [String: Any])
        XCTAssertEqual(block["available"] as? Bool, true)
        XCTAssertEqual(block["automatic"] as? Bool, true)
        XCTAssertEqual(block["canCheck"] as? Bool, true)
        XCTAssertEqual(block["reason"] as? String, "")
    }

    func testManagementActionUsesExistingSparkleBridgeAndRespectsUnavailable() {
        let updates = AppSettingsFakeUpdates(canCheck: true, automatic: true)
        let (bridge, _) = bindBridge(updates: updates)
        let automatic = bridge.executeManagementAction("setAutomaticUpdates", on: false)
        XCTAssertTrue(automatic.ok)
        XCTAssertEqual(updates.automaticSets, [false])
        let check = bridge.executeManagementAction("checkForUpdates")
        XCTAssertTrue(check.ok)
        XCTAssertEqual(updates.checkCount, 1)
        XCTAssertFalse(check.prompt.isEmpty, "The check opens Sparkle's window on the Mac.")

        let unavailable = AppSettingsFakeUpdates(reason: "Updates are unavailable in a debug build.")
        let (refusedBridge, _) = bindBridge(updates: unavailable)
        let refused = refusedBridge.executeManagementAction("checkForUpdates")
        XCTAssertFalse(refused.ok)
        XCTAssertEqual(refused.error, "Updates are unavailable in a debug build.")
        XCTAssertEqual(unavailable.checkCount, 0)
        let refusedSet = refusedBridge.executeManagementAction("setAutomaticUpdates", on: true)
        XCTAssertFalse(refusedSet.ok)
        XCTAssertTrue(unavailable.automaticSets.isEmpty)
        XCTAssertFalse(refusedBridge.executeManagementAction("runCommand").ok)
    }

    func testManagementActionDrivesKeepAwakeAndLoginItemTruthfully() {
        let login = ManagementFakeLoginItem(.requiresApproval)
        let opener = ManagementFakeSettingsOpener()
        let updates = AppSettingsFakeUpdates()
        let bridge = AppSettingsBridge()
        bridge.bind(notifications: AppSettingsFakeNotifications(), systemSettings: opener, updates: updates)
        let suite = UserDefaults(suiteName: "MacManagementBridgeTests-\(UUID().uuidString)")!
        var active = false
        let keepAwake = KeepAwake(
            defaults: suite,
            acquire: { active = true; return 7 },
            release: { _ in active = false; return true }
        )
        // Bind a controller with the real KeepAwake so the native bridge reads it.
        let deviceController = MenuBarController(
            status: AppSessionStatus(),
            statusItemFactory: ManagementNoopStatusItemFactory(),
            openWindow: {},
            quit: {},
            notifications: AppSettingsFakeNotifications(),
            loginItem: login,
            systemSettings: opener,
            updates: updates,
            keepAwake: keepAwake
        )
        deviceController.start()
        defer { deviceController.stop() }
        bridge.bindDeviceSettings(deviceController)

        let on = bridge.executeManagementAction("setKeepAwake", on: true)
        XCTAssertTrue(on.ok)
        XCTAssertTrue(active)
        XCTAssertEqual(bridge.managementSnapshot()["keepAwake"] as? Bool, true)

        let loginResult = bridge.executeManagementAction("setStartAtSignIn", on: true)
        XCTAssertTrue(loginResult.ok)
        XCTAssertEqual(opener.loginItemsCount, 1, "macOS needs approval, so Login Items opens on the host.")
        XCTAssertFalse(loginResult.prompt.isEmpty, "The host prompt is surfaced to the remote caller.")
        let loginValue = bridge.managementSnapshot()["startAtSignIn"] as? [String: Any]
        XCTAssertTrue(loginValue?["enabled"] is NSNull)
        XCTAssertEqual(loginValue?["retry"] as? Bool, true)
        XCTAssertEqual(login.registerCount, 0, "Approval-needed state opens System Settings instead of registering again.")
    }

    func testReporterPollsLocalEngineExecutesActionAndReportsResultWithFreshSnapshot() async throws {
        let origin = try XCTUnwrap(Origin("https://127.0.0.1:8443"))
        let identity = try XCTUnwrap(LocalEngineTLSIdentity(
            pid: 1234, startupID: "startup", port: 8443, sha256: String(repeating: "a", count: 64)
        ))
        let context = ManagementFakeContext()
        context.currentOrigin = origin
        context.tlsIdentity = identity
        context.dataStore = WKWebsiteDataStore.nonPersistent()
        let updates = AppSettingsFakeUpdates(canCheck: true, automatic: true)
        let (bridge, _) = bindBridge(updates: updates)
        let transport = ManagementFakeTransport()
        transport.responses = [
            .success([
                "v": 1,
                "pending": ["id": "op-1", "action": "setAutomaticUpdates", "on": false],
                "ack": NSNull(),
            ]),
            .success(["v": 1, "pending": NSNull(), "ack": "op-1"]),
        ]
        let reporter = MacManagementReporter(
            context: context,
            bridge: bridge,
            transport: transport,
            cookieProviderFactory: { _ in ManagementFakeCookies() },
            pollInterval: 60,
            retryDelay: 60
        )
        reporter.start()
        let deadline = Date().addingTimeInterval(2)
        while transport.bodies.count < 2 && Date() < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        reporter.stop()

        XCTAssertEqual(transport.bodies.count, 2)
        XCTAssertEqual(transport.cookieHeaders.first, "ciao_session=session")
        XCTAssertEqual(updates.automaticSets, [false], "The pending action ran through the native bridge.")
        let report = try XCTUnwrap(transport.bodies.last)
        let result = try XCTUnwrap(report["result"] as? [String: Any])
        XCTAssertEqual(result["id"] as? String, "op-1")
        XCTAssertEqual(result["ok"] as? Bool, true)
        let snapshot = try XCTUnwrap(report["snapshot"] as? [String: Any])
        let updatesBlock = try XCTUnwrap(snapshot["updates"] as? [String: Any])
        XCTAssertEqual(updatesBlock["automatic"] as? Bool, false, "The follow-up carries the post-action snapshot.")
    }

    func testReporterNeverRegistersWithARemoteOrigin() async throws {
        let context = ManagementFakeContext()
        context.currentOrigin = try XCTUnwrap(Origin("https://ciaobot.example.com"))
        context.dataStore = WKWebsiteDataStore.nonPersistent()
        let updates = AppSettingsFakeUpdates()
        let (bridge, _) = bindBridge(updates: updates)
        let transport = ManagementFakeTransport()
        let reporter = MacManagementReporter(
            context: context,
            bridge: bridge,
            transport: transport,
            cookieProviderFactory: { _ in ManagementFakeCookies() },
            pollInterval: 60,
            retryDelay: 60
        )
        reporter.start()
        try await Task.sleep(for: .milliseconds(100))
        reporter.stop()
        XCTAssertTrue(transport.bodies.isEmpty, "Only the bundled engine's pinned loopback origin is managed.")
    }
}
