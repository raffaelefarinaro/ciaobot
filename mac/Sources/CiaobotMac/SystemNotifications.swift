import AppKit
import CiaobotWidgetData
import Foundation
import UserNotifications

/// What a clicked notification asks the app to do. Only the default action is
/// accepted; dismiss, clear, and any custom action never navigate.
enum NotificationActivation: Equatable {
    case chat(ChatNotificationTarget)
    case serverHealth(ServerHealthAlertTarget)
}

/// Only the default click opens a chat or Advanced settings. Dismiss, clear,
/// and any custom action must never navigate.
enum NotificationResponsePolicy {
    static func target(actionIdentifier: String, userInfo: [AnyHashable: Any]) -> ChatNotificationTarget? {
        guard actionIdentifier == UNNotificationDefaultActionIdentifier,
              let chatID = userInfo["chat_id"] as? String,
              let origin = userInfo["origin"] as? String else { return nil }
        return ChatNotificationTarget(eventID: userInfo["event_id"] as? String, chatID: chatID, origin: origin)
    }

    static func activation(
        actionIdentifier: String,
        categoryIdentifier: String? = nil,
        userInfo: [AnyHashable: Any]
    ) -> NotificationActivation? {
        guard actionIdentifier == UNNotificationDefaultActionIdentifier else { return nil }
        let isHealth = categoryIdentifier == ServerHealthAlertNotification.categoryIdentifier
            || (userInfo["kind"] as? String) == "server_health"
        if isHealth {
            guard let origin = userInfo["origin"] as? String,
                  let eventID = userInfo["event_id"] as? String else { return nil }
            let target = ServerHealthAlertTarget(eventID: eventID, origin: origin)
            return target.isValid ? .serverHealth(target) : nil
        }
        return target(actionIdentifier: actionIdentifier, userInfo: userInfo).map(NotificationActivation.chat)
    }
}

/// The pure view of the OS notification settings the assessment needs. It
/// exists so the decision is testable without a bundle, a window, or a real
/// notification centre.
struct NotificationSettingsSnapshot: Equatable {
    var authorization: UNAuthorizationStatus
    var alertSetting: UNNotificationSetting
    var notificationCenterSetting: UNNotificationSetting
}

/// Maps a settings snapshot to what the app may claim. Authorization granted
/// while both visible delivery channels for this app are disabled is
/// `.deliveryOff`, not `.authorized`: macOS reports the permission, but no
/// banner or Notification Center entry will appear. Focus / Do Not Disturb has
/// no public API, so it is never inferred here.
enum NotificationAuthorizationAssessment {
    static func assess(_ snapshot: NotificationSettingsSnapshot) -> ChatNotificationAuthorization {
        switch snapshot.authorization {
        case .notDetermined:
            return .notDetermined
        case .denied:
            return .denied
        case .authorized, .provisional, .ephemeral:
            guard snapshot.alertSetting == .disabled,
                  snapshot.notificationCenterSetting == .disabled else {
                return .authorized
            }
            return .deliveryOff
        @unknown default:
            return .unknown(tr("macOS reported an unrecognized notification authorization status."))
        }
    }
}

/// What the presentation decision needs to know about the app at the moment a
/// notification is about to be shown. A value, so the rule is testable without
/// an application or a window.
struct ForegroundSnapshot: Equatable {
    /// Ciaobot is the frontmost application.
    var appIsActive: Bool
    /// The main window exists and is ordered in (not closed, not hidden).
    var windowIsVisible: Bool
    var windowIsMiniaturized: Bool
    /// Some part of the window is actually on screen: not on another Space
    /// and not fully covered.
    var windowIsOnScreen: Bool

    static let notShowing = ForegroundSnapshot(
        appIsActive: false,
        windowIsVisible: false,
        windowIsMiniaturized: false,
        windowIsOnScreen: false
    )

    @MainActor
    static func live(appIsActive: Bool, mainWindow: NSWindow?) -> ForegroundSnapshot {
        guard let mainWindow else {
            return ForegroundSnapshot(
                appIsActive: appIsActive,
                windowIsVisible: false,
                windowIsMiniaturized: false,
                windowIsOnScreen: false
            )
        }
        return ForegroundSnapshot(
            appIsActive: appIsActive,
            windowIsVisible: mainWindow.isVisible,
            windowIsMiniaturized: mainWindow.isMiniaturized,
            windowIsOnScreen: mainWindow.occlusionState.contains(.visible)
        )
    }
}

/// A visible foreground main window is eligible to answer the page query.
/// The delegate also requires an affirmative receipt for the notification.
enum ForegroundPresentationPolicy {
    /// A banner and a Notification Center entry; no sound, as authorized.
    static let shown: UNNotificationPresentationOptions = [.banner, .list]

    static func isShowingInApp(_ snapshot: ForegroundSnapshot) -> Bool {
        snapshot.appIsActive
            && snapshot.windowIsVisible
            && !snapshot.windowIsMiniaturized
            && snapshot.windowIsOnScreen
    }

    static func options(_ snapshot: ForegroundSnapshot) -> UNNotificationPresentationOptions {
        isShowingInApp(snapshot) ? [] : shown
    }
}

/// The real UserNotifications surface. `isAvailable` means only that this
/// process has a bundle identifier and a `.app` wrapper: the one condition
/// this client can establish before touching UserNotifications. It is not a
/// code-signature check. An unsigned or improperly provisioned bundle can
/// still be available here and then fail at the OS boundary; that failure is
/// preserved as a technical error, never folded into a user denial.
///
/// Nothing here requests permission except `requestAuthorization`, which the
/// controller calls only from the explicit menu action.
@MainActor
final class SystemNotificationPermissionClient: NSObject, NotificationPermissionClient, UNUserNotificationCenterDelegate {
    let isAvailable: Bool
    var onActivation: ((ChatNotificationTarget) -> Void)? {
        didSet {
            // A click that launched the app can be delivered before the
            // controller exists. Hold it until the handler is installed.
            guard let target = pendingActivation, let onActivation else { return }
            pendingActivation = nil
            DispatchQueue.main.async {
                onActivation(target)
            }
        }
    }
    var onServerHealthActivation: ((ServerHealthAlertTarget) -> Void)? {
        didSet {
            guard let target = pendingHealthActivation, let onServerHealthActivation else { return }
            pendingHealthActivation = nil
            DispatchQueue.main.async {
                onServerHealthActivation(target)
            }
        }
    }

    private var notificationCenter: UNUserNotificationCenter?
    private var pendingActivation: ChatNotificationTarget?
    private var pendingHealthActivation: ServerHealthAlertTarget?
    private let foreground: @MainActor () -> ForegroundSnapshot
    private let confirmPage: @MainActor (ChatNotificationTarget, String, String) async -> Bool

    init(
        bundle: Bundle = .main,
        foreground: @escaping @MainActor () -> ForegroundSnapshot = {
            ForegroundSnapshot.live(
                appIsActive: NSApp.isActive,
                mainWindow: MainWindowPresenter.mainWindow(in: NSApp.windows)
            )
        }, confirmPage: @escaping @MainActor (ChatNotificationTarget, String, String) async -> Bool = { _, _, _ in false }
    ) {
        // A debug executable run from `.build/debug` has no usable app bundle.
        // Treat it as unavailable rather than crashing in UserNotifications.
        self.isAvailable = bundle.bundleIdentifier != nil && bundle.bundleURL.pathExtension == "app"
        self.foreground = foreground
        self.confirmPage = confirmPage
        super.init()
    }

    /// How a notification arriving now would be presented.
    func presentationOptions(target: ChatNotificationTarget?, title: String, body: String) async -> UNNotificationPresentationOptions {
        guard let target, ForegroundPresentationPolicy.isShowingInApp(foreground()),
              await confirmPage(target, title, body) else { return ForegroundPresentationPolicy.shown }
        return ForegroundPresentationPolicy.options(foreground())
    }

    func prepare() {
        guard isAvailable else { return }
        _ = resolvedCenter()
    }

    func authorizationStatus(completion: @escaping (ChatNotificationAuthorization) -> Void) {
        guard isAvailable else {
            completion(.unavailable)
            return
        }
        resolvedCenter().getNotificationSettings { settings in
            let snapshot = NotificationSettingsSnapshot(
                authorization: settings.authorizationStatus,
                alertSetting: settings.alertSetting,
                notificationCenterSetting: settings.notificationCenterSetting
            )
            let status = NotificationAuthorizationAssessment.assess(snapshot)
            Task { @MainActor in completion(status) }
        }
    }

    func requestAuthorization(completion: @escaping (ChatNotificationAuthorizationRequest) -> Void) {
        guard isAvailable else {
            completion(.unavailable)
            return
        }
        // `.alert` and `.badge` only. No provisional request and no sound: the
        // user asked for a visible completion notice, not a quiet or audible
        // subscription.
        resolvedCenter().requestAuthorization(options: [.alert, .badge]) { granted, error in
            let result: ChatNotificationAuthorizationRequest
            if let error {
                // A missing identity, an unsigned bundle, or a provisioning
                // failure arrives here. Preserve the exact message; it is not
                // a user denial.
                result = .failed(error.localizedDescription)
            } else {
                result = granted ? .granted : .denied
            }
            Task { @MainActor in completion(result) }
        }
    }

    func deliver(_ message: ChatNotificationMessage) {
        guard isAvailable else { return }
        let content = UNMutableNotificationContent()
        content.title = message.title
        if !message.subtitle.isEmpty {
            // The workspace name, so a banner from a server with several
            // workspaces says which one it came from. An empty subtitle stays
            // unset rather than reserving a blank line.
            content.subtitle = message.subtitle
        }
        content.body = message.body
        content.threadIdentifier = "ciaobot.chat"
        content.userInfo = [
            "chat_id": message.target.chatID,
            "origin": message.target.origin,
        ]
        if let eventID = message.target.eventID { content.userInfo["event_id"] = eventID }
        if #available(macOS 12.0, *) {
            content.interruptionLevel = .active
        }
        let request = UNNotificationRequest(
            identifier: message.identifier,
            content: content,
            trigger: nil
        )
        resolvedCenter().add(request) { error in
            // The title and body are user data. Log only the failure, never
            // the notification content.
            if let error {
                NSLog("Ciaobot notification delivery failed: %@", error.localizedDescription)
            }
        }
    }

    func deliverServerHealth(_ message: ServerHealthNotificationMessage) {
        guard isAvailable, message.target.isValid else { return }
        let content = UNMutableNotificationContent()
        content.title = message.title
        content.body = message.body
        content.threadIdentifier = ServerHealthAlertNotification.threadIdentifier
        content.categoryIdentifier = ServerHealthAlertNotification.categoryIdentifier
        content.userInfo = [
            "kind": "server_health",
            "origin": message.target.origin,
            "event_id": message.target.eventID,
        ]
        if #available(macOS 12.0, *) {
            content.interruptionLevel = .active
        }
        let request = UNNotificationRequest(
            identifier: message.identifier,
            content: content,
            trigger: nil
        )
        resolvedCenter().add(request) { error in
            // The alert text is server-supplied data. Log only the failure,
            // never the notification content.
            if let error {
                NSLog("Ciaobot server health notification delivery failed: %@", error.localizedDescription)
            }
        }
    }

    func removeDelivered(identifier: String) {
        guard isAvailable else { return }
        resolvedCenter().removeDeliveredNotifications(withIdentifiers: [identifier])
    }

    private func resolvedCenter() -> UNUserNotificationCenter {
        if let notificationCenter { return notificationCenter }
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        notificationCenter = center
        return center
    }

    // MARK: UNUserNotificationCenterDelegate

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        // The window's state is read at delivery time, on the main actor. A
        // client that is already gone presents: a notification is never
        // dropped because the decision could not be made.
        Task { @MainActor [weak self] in
            let content = notification.request.content
            let target = NotificationResponsePolicy.target(actionIdentifier: UNNotificationDefaultActionIdentifier, userInfo: content.userInfo)
            let options = await self?.presentationOptions(target: target, title: content.title, body: content.body)
            completionHandler(options ?? ForegroundPresentationPolicy.shown)
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let content = response.notification.request.content
        guard let activation = NotificationResponsePolicy.activation(
            actionIdentifier: response.actionIdentifier,
            categoryIdentifier: content.categoryIdentifier,
            userInfo: content.userInfo
        ) else {
            completionHandler()
            return
        }
        Task { @MainActor [weak self] in
            defer { completionHandler() }
            guard let self else { return }
            switch activation {
            case .chat(let target):
                if let onActivation = self.onActivation {
                    onActivation(target)
                } else {
                    self.pendingActivation = target
                }
            case .serverHealth(let target):
                if let onServerHealthActivation = self.onServerHealthActivation {
                    onServerHealthActivation(target)
                } else {
                    self.pendingHealthActivation = target
                }
            }
        }
    }
}
