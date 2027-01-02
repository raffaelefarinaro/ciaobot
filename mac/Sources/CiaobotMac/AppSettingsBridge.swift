import CiaobotWidgetData
import Combine
import Foundation

/// The native side of the in-window Settings bridge. It owns no state: it reads
/// the same `NotificationMenuProviding` object the tray row reads and performs
/// exactly the action the tray row performs, through the shared
/// `ChatNotificationState.settingAction` rule.
///
/// The updates half reads the same `ClientUpdateControlling` the tray's Updates
/// rows read and runs the tray's Check for Updates… and automatic-install
/// actions through the same guards.
///
/// Created before any window so the connected main window can be handed it;
/// `bind` supplies the providers once the menu-bar controller exists. Until
/// then the snapshot reports its settings as null. Login and menu-bar
/// visibility both read their live values from the menu controller.
@MainActor
final class AppSettingsBridge {
    private var notifications: NotificationMenuProviding?
    private var systemSettings: SystemSettingsOpening?
    private var updates: ClientUpdateControlling?
    private weak var deviceSettings: MenuBarController?
    private weak var widgetFeed: WidgetFeed?
    private var widgetBinding: AnyCancellable?
    private var deviceSettingsBinding: AnyCancellable?
    private let changeSubject = PassthroughSubject<Void, Never>()
    private var bindings: [AnyCancellable] = []

    init() {}

    func bindWidgetFeed(_ feed: WidgetFeed?) {
        widgetFeed = feed
        widgetBinding = feed?.workspaceChanges.sink { [changeSubject] in changeSubject.send() }
    }

    private func widgetSnapshot(for origin: Origin?) -> Any {
        guard let origin, let widgetFeed, widgetFeed.providesWorkspaces(for: origin) else { return NSNull() }
        return ["choices": widgetFeed.workspaceChoices,
                "selected": widgetFeed.selectedWorkspace as Any? ?? NSNull()] as [String: Any]
    }

    func setWidgetWorkspace(_ name: String?, for origin: Origin) -> Bool {
        guard let widgetFeed, widgetFeed.providesWorkspaces(for: origin) else { return false }
        if let name, !widgetFeed.workspaceChoices.contains(name) { return false }
        widgetFeed.selectWorkspace(name)
        return true
    }

    func bindDeviceSettings(_ deviceSettings: MenuBarController) {
        self.deviceSettings = deviceSettings
        deviceSettingsBinding = deviceSettings.deviceSettingsChanges.sink { [changeSubject] in
            changeSubject.send()
        }
    }

    func bind(
        notifications: NotificationMenuProviding,
        systemSettings: SystemSettingsOpening?,
        updates: ClientUpdateControlling? = nil
    ) {
        bindings.removeAll()
        self.notifications = notifications
        self.systemSettings = systemSettings
        self.updates = updates
        var subscriptions = [
            notifications.statePublisher.dropFirst().sink { [changeSubject] _ in changeSubject.send() },
            notifications.streamStatusPublisher.dropFirst().sink { [changeSubject] _ in changeSubject.send() },
        ]
        if let updates {
            subscriptions.append(updates.changes.sink { [changeSubject] _ in changeSubject.send() })
        }
        bindings = subscriptions
    }

    /// Fires when there is a new native settings snapshot to read.
    var changes: AnyPublisher<Void, Never> { changeSubject.eraseToAnyPublisher() }

    func refreshNotifications() {
        notifications?.refreshAuthorization()
    }

    /// The v1 contract. Every string is native-authored. `updates` and
    /// `newChatShortcut` were added without a version bump: a page that
    /// predates them reads the keys as absent. `newChatShortcut` is null when
    /// unbound or when the tray has no shortcut controller (an addressed test
    /// launch).
    func snapshot(for origin: Origin? = nil) -> [String: Any] {
        var notificationsValue: Any = NSNull()
        if let notifications {
            let state = notifications.state
            let status = notifications.streamStatus
            notificationsValue = [
                "state": Self.stateName(state),
                "ready": status == .ready,
                "action": state.settingAction.rawValue,
                "title": MenuBarController.notificationTitle(for: state, streamStatus: status),
                "detail": MenuBarController.notificationToolTip(for: state, streamStatus: status),
            ] as [String: Any]
        }
        var updatesValue: Any = NSNull()
        if let updates {
            updatesValue = [
                "available": updates.unavailableReason == nil,
                "automatic": updates.automaticallyInstallsUpdates,
                "canCheck": updates.canCheckForUpdates,
                "reason": updates.unavailableReason ?? "",
            ] as [String: Any]
        }
        return [
            "v": 1, "notifications": notificationsValue, "updates": updatesValue,
            "startAtSignIn": loginSnapshot(),
            "showInMenuBar": deviceSettings?.showInMenuBar as Any? ?? NSNull(),
            "hideDockIcon": deviceSettings?.hideDockIcon as Any? ?? NSNull(),
            "keepAwake": deviceSettings?.keepAwakeEnabled as Any? ?? NSNull(),
            "widgetWorkspace": widgetSnapshot(for: origin),
            "newChatShortcut": deviceSettings?.newChatShortcutSnapshot as Any? ?? NSNull(),
        ]
    }

    private func loginSnapshot() -> Any {
        guard let state = deviceSettings?.loginItemState else { return NSNull() }
        switch state {
        case .enabled: return ["enabled": true, "detail": "", "retry": NSNull()] as [String: Any]
        case .notRegistered: return ["enabled": false, "detail": "", "retry": NSNull()] as [String: Any]
        case .requiresApproval:
            return ["enabled": NSNull(), "detail": tr("macOS needs your approval in Login Items."), "retry": true] as [String: Any]
        case .unavailable(let unavailable):
            return ["enabled": NSNull(), "detail": unavailable.reason, "retry": NSNull()] as [String: Any]
        case .failed(let operation, _):
            let detail = operation == .register ? tr("Could not enable Start at Sign In.") : tr("Could not disable Start at Sign In.")
            return ["enabled": NSNull(), "detail": detail, "retry": operation == .register] as [String: Any]
        }
    }

    func setDevicePreference(_ op: String, on: Bool) -> Bool {
        switch op {
        case "setStartAtSignIn": return deviceSettings?.setStartAtSignIn(on) ?? false
        case "setShowInMenuBar": return deviceSettings?.setShowInMenuBar(on) ?? false
        case "setHideDockIcon": return deviceSettings?.setHideDockIcon(on) ?? false
        case "setKeepAwake": return deviceSettings?.setKeepAwake(on) ?? false
        default: return false
        }
    }

    /// Re-reads the OS login-item status before a management snapshot so a
    /// remote view does not keep showing an approval state the host already
    /// changed. It only reads state; it never registers or unregisters.
    func refreshManagementState() {
        deviceSettings?.refreshLoginItem()
    }

    /// The tray's New Chat Shortcut rows. False for an unknown id or an
    /// unbound bridge.
    func setNewChatShortcut(_ id: String) -> Bool {
        deviceSettings?.setNewChatShortcut(id) ?? false
    }

    /// Runs one gesture-gated op. Returns false for an unknown op, an unbound
    /// bridge, a state with no action, or a toggle the notification controller
    /// did not act on (not started, request in flight); none of those has a
    /// side effect.
    func perform(_ op: String) -> Bool {
        guard op == "notifications", let notifications else { return false }
        switch notifications.state.settingAction {
        case .toggle:
            return notifications.performMenuAction()
        case .openSystemSettings:
            guard let systemSettings else { return false }
            systemSettings.openNotificationSettings()
            return true
        case .none:
            return false
        }
    }

    /// The tray's Check for Updates… row, with its guards. Returns false when
    /// the updater is unbound, unavailable or already busy.
    func checkForUpdates() -> Bool {
        guard let updates, updates.unavailableReason == nil, updates.canCheckForUpdates else { return false }
        updates.checkForUpdates()
        return true
    }

    /// The tray's Install Updates Automatically row. Returns false when the
    /// updater is unbound or unavailable.
    func setAutomaticUpdates(_ on: Bool) -> Bool {
        guard let updates, updates.unavailableReason == nil else { return false }
        updates.setAutomaticallyInstallsUpdates(on)
        return true
    }

    private static func stateName(_ state: ChatNotificationState) -> String {
        switch state {
        case .off: return "off"
        case .on: return "on"
        case .denied: return "denied"
        case .deliveryOff: return "deliveryOff"
        case .unavailable: return "unavailable"
        }
    }
}
