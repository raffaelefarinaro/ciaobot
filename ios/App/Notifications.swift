import UIKit
import UserNotifications

enum NotificationAction: String {
    case status, enable, disable, openSettings

    init?(_ body: Any, active: Bool) {
        guard let value = body as? String, let action = Self(rawValue: value),
              action == .status || active else { return nil }
        self = action
    }
}

protocol NotificationCleanup {
    func removeAllPendingNotificationRequests()
    func removeAllDeliveredNotifications()
    func setBadgeCount(_ count: Int, withCompletionHandler completionHandler: (@Sendable (Error?) -> Void)?)
}

extension UNUserNotificationCenter: NotificationCleanup {}

struct NotificationPreference {
    let defaults: UserDefaults
    private let key = "CiaobotNotificationsDisabled"

    var enabled: Bool {
        get { !defaults.bool(forKey: key) }
        nonmutating set { defaults.set(!newValue, forKey: key) }
    }

    func disable(in center: NotificationCleanup) {
        enabled = false
        center.removeAllPendingNotificationRequests()
        center.removeAllDeliveredNotifications()
        center.setBadgeCount(0, withCompletionHandler: nil)
    }

    func status(_ permission: UNAuthorizationStatus) -> String {
        guard enabled else { return "off" }
        switch permission {
        case .authorized, .provisional, .ephemeral: return "on"
        case .denied: return "denied"
        case .notDetermined: return "notDetermined"
        @unknown default: return "unavailable"
        }
    }
}

@MainActor
enum Notifications {
    private static let preference = NotificationPreference(defaults: .standard)
    static var enabled: Bool { preference.enabled }
    static let resultCategory = "CIAOBOT_RESULT"
    static let needsYouCategory = "CIAOBOT_NEEDS_YOU"
    static let serverHealthCategory = "CIAOBOT_SERVER_HEALTH"
    static let replyAction = "CIAOBOT_REPLY"
    static let openAction = "CIAOBOT_OPEN"

    static func perform(_ action: NotificationAction, active: () -> Bool,
                        session: () -> SessionVault.Session?, confirm: () async -> Bool) async -> String {
        let center = UNUserNotificationCenter.current()
        func status() async -> String {
            preference.status(await center.notificationSettings().authorizationStatus)
        }
        guard action != .status else { return await status() }
        guard active(), let original = session(), !original.isExpired, !original.value.isEmpty else {
            return "unavailable"
        }
        func stillAuthorized() -> Bool {
            active() && !original.isExpired && session() == original
        }
        let confirmed = await confirm()
        guard stillAuthorized() else { return "unavailable" }
        guard confirmed else { return await status() }
        switch action {
        case .disable:
            preference.disable(in: center)
            return "off"
        case .enable:
            preference.enabled = true
            do { try await promptIfNeeded(active: stillAuthorized) }
            catch { return "unavailable" }
        case .openSettings:
            guard let url = URL(string: UIApplication.openNotificationSettingsURLString),
                  await UIApplication.shared.open(url) else { return "unavailable" }
        case .status: break
        }
        let result = await status()
        if action == .enable, result == "on", let id = AppModel.shared.selected?.id,
           let feed = AppModel.shared.feeds[id] { setBadge(feed.attentionCount) }
        return result
    }

    static func requestAuthorizationIfNeeded() {
        #if DEBUG
        if UserDefaults.standard.bool(forKey: "CiaobotDebugSkipNotificationPrompt") { return }
        #endif
        Task { try? await promptIfNeeded { true } }
    }

    private static func promptIfNeeded(active: () -> Bool) async throws {
        let center = UNUserNotificationCenter.current()
        guard await center.notificationSettings().authorizationStatus == .notDetermined,
              enabled, active() else { return }
        _ = try await center.requestAuthorization(options: [.alert, .sound, .badge])
    }

    static func postResult(server: Server, chatID: String, title: String, snippet: String, workspace: String, needsYou: Bool, eventID: String? = nil) {
        let content = UNMutableNotificationContent()
        content.title = title.isEmpty ? "Ciaobot" : title
        content.subtitle = needsYou ? tr("Needs your answer") : [server.label, workspace].filter { !$0.isEmpty }.joined(separator: " · ")
        content.body = snippet
        content.sound = .default
        content.categoryIdentifier = needsYou ? needsYouCategory : resultCategory
        content.threadIdentifier = "\(server.id.uuidString)/\(chatID)"
        content.userInfo = ["server": server.id.uuidString, "chat": chatID]
        if let eventID { content.userInfo["event_id"] = eventID }
        guard enabled else {
            // Without a system request, willPresent can't hand this event to the page.
            if !needsYou, eventID != nil {
                Task { _ = await NotificationCenterDelegate.shared.presentationOptions(content) }
            }
            return
        }
        let request = UNNotificationRequest(identifier: "\(server.id.uuidString)/\(chatID)", content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request)
    }

    @discardableResult
    static func postHealthAlert(server: Server, eventID: String, title: String, body: String,
                                preference: NotificationPreference = NotificationPreference(defaults: .standard),
                                dedup: ServerHealthAlertDedup = .shared,
                                deliver: ((UNNotificationRequest) -> Void)? = nil) -> Bool {
        guard preference.enabled,
              let clean = ServerHealthAlertRules.payload(eventID: eventID, title: title, body: body) else { return false }
        guard dedup.claim(serverID: server.id, eventID: clean.eventID) else { return false }
        let content = UNMutableNotificationContent()
        content.title = clean.title
        content.subtitle = server.label
        content.body = clean.body
        content.sound = .default
        content.categoryIdentifier = serverHealthCategory
        content.threadIdentifier = "\(server.id.uuidString)/server-health"
        content.userInfo = ["server": server.id.uuidString, "event_id": clean.eventID]
        let request = UNNotificationRequest(identifier: "\(server.id.uuidString)/server-health/\(clean.eventID)",
                                            content: content, trigger: nil)
        if let deliver { deliver(request) } else { UNUserNotificationCenter.current().add(request) }
        return true
    }

    @discardableResult
    static func postHealthAlert(_ response: ServerAlerts, server: Server,
                                preference: NotificationPreference = NotificationPreference(defaults: .standard),
                                dedup: ServerHealthAlertDedup = .shared,
                                deliver: ((UNNotificationRequest) -> Void)? = nil) -> Bool {
        guard response.enabled, response.available, let latest = response.latest else { return false }
        return postHealthAlert(server: server, eventID: latest.eventID, title: latest.title, body: latest.body,
                               preference: preference, dedup: dedup, deliver: deliver)
    }

    static func clear(server: UUID, chatID: String) {
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: ["\(server.uuidString)/\(chatID)"])
    }

    static func setBadge(_ count: Int) {
        guard enabled else { return }
        UNUserNotificationCenter.current().setBadgeCount(count)
    }
}

/// What the presentation decision needs to know about the app at the moment a
/// notification is about to be shown.
struct ForegroundSnapshot: Equatable {
    /// The scene is `active`: on screen and taking touches. Not `inactive`
    /// (app switcher, Notification Centre or Control Centre pulled over it).
    var sceneIsActive: Bool
    /// The server whose page the web view shows.
    var selectedServer: UUID?
    /// That page has loaded; until then the connecting screen covers it.
    var pageIsReady: Bool
    /// A native screen (server list, add server) covers the page.
    var pageIsCovered: Bool
}

/// The selected, ready and uncovered page is eligible to answer; only an
/// affirmative receipt from that page can suppress system presentation.
enum ForegroundPresentationPolicy {
    static let shown: UNNotificationPresentationOptions = [.banner, .list, .sound]

    static func isShowingInApp(notificationServer: UUID?, _ snapshot: ForegroundSnapshot) -> Bool {
        guard let notificationServer else { return false }
        return snapshot.sceneIsActive
            && snapshot.selectedServer == notificationServer
            && snapshot.pageIsReady
            && !snapshot.pageIsCovered
    }

    static func options(notificationServer: UUID?, _ snapshot: ForegroundSnapshot, acknowledged: Bool) -> UNNotificationPresentationOptions {
        acknowledged && isShowingInApp(notificationServer: notificationServer, snapshot) ? [] : shown
    }

    /// The server a posted notification belongs to, from its payload.
    static func server(in userInfo: [AnyHashable: Any]) -> UUID? {
        (userInfo["server"] as? String).flatMap(UUID.init(uuidString:))
    }
}

final class NotificationCenterDelegate: NSObject, UNUserNotificationCenterDelegate {
    static let shared = NotificationCenterDelegate()

    /// At launch, and again when the language changes: iOS keeps the titles.
    @MainActor static func registerCategories() {
        let reply = UNTextInputNotificationAction(identifier: Notifications.replyAction, title: tr("Reply"),
                                                  options: [], textInputButtonTitle: tr("Send"), textInputPlaceholder: tr("Message"))
        let open = UNNotificationAction(identifier: Notifications.openAction, title: tr("Answer"), options: [.foreground])
        UNUserNotificationCenter.current().setNotificationCategories([
            UNNotificationCategory(identifier: Notifications.resultCategory, actions: [reply], intentIdentifiers: []),
            // A pending question has its own form in the chat, so the banner
            // opens it rather than sending a prompt that would not answer it.
            UNNotificationCategory(identifier: Notifications.needsYouCategory, actions: [open], intentIdentifiers: []),
            UNNotificationCategory(identifier: Notifications.serverHealthCategory, actions: [], intentIdentifiers: []),
        ])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        await presentationOptions(notification.request.content)
    }

    @MainActor
    fileprivate func presentationOptions(_ content: UNNotificationContent) async -> UNNotificationPresentationOptions {
        let model = AppModel.shared
        guard content.categoryIdentifier == Notifications.resultCategory,
              let id = ForegroundPresentationPolicy.server(in: content.userInfo),
              let chat = content.userInfo["chat"] as? String,
              let eventID = content.userInfo["event_id"] as? String,
              let server = model.selected, server.id == id else {
            return Notifications.enabled ? ForegroundPresentationPolicy.shown : []
        }
        let acknowledged = await ForegroundPageReceipt.confirmed(eventID: eventID, chatID: chat, title: content.title, body: content.body, origin: server.origin.url) {
            guard ForegroundPresentationPolicy.isShowingInApp(notificationServer: id, model.foregroundSnapshot),
                  let view = model.webViews.loadedView(for: id), let url = view.url, server.origin.matches(url),
                  view.window?.isKeyWindow == true else { return nil }
            return view
        }
        guard Notifications.enabled else { return [] }
        return ForegroundPresentationPolicy.options(notificationServer: id, model.foregroundSnapshot, acknowledged: acknowledged)
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        // UIKit updates its scene snapshot from this callback. The async delegate
        // bridge can invoke it off-main even when navigation ran on MainActor.
        Task { @MainActor in
            await handle(response)
            completionHandler()
        }
    }

    @MainActor
    private func handle(_ response: UNNotificationResponse) async {
        let content = response.notification.request.content
        guard let route = NotificationRoute(category: content.categoryIdentifier, userInfo: content.userInfo) else { return }
        switch route {
        case .serverHealth(let serverID):
            guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
                  ServerStore.shared.server(id: serverID) != nil else { return }
            AppModel.shared.handle(DeepLink.advancedSettings(server: serverID).url)
            return
        case .chat(let serverID, let chatID):
            await handleChat(response, serverID: serverID, chatID: chatID)
        }
    }

    @MainActor
    private func handleChat(_ response: UNNotificationResponse, serverID: UUID, chatID: String) async {
        let info = response.notification.request.content.userInfo
        guard let server = ServerStore.shared.server(id: serverID) else { return }
        if response.actionIdentifier == Notifications.replyAction,
           let text = (response as? UNTextInputNotificationResponse)?.userText.trimmingCharacters(in: .whitespacesAndNewlines),
           !text.isEmpty {
            do {
                try await CiaoClient(server: server).sendPrompt(text, chatID: chatID)
                Haptic.send.play()
            } catch {
                guard Notifications.enabled else { return }
                let content = UNMutableNotificationContent()
                content.title = tr("Reply not sent")
                content.body = error.localizedDescription
                try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
            }
            return
        }
        AppModel.shared.handle(DeepLink.chat(server: serverID, chatID: chatID).url)
    }
}

enum NotificationRoute: Equatable {
    case chat(server: UUID, chatID: String)
    case serverHealth(server: UUID)

    init?(category: String?, userInfo: [AnyHashable: Any]) {
        guard let server = (userInfo["server"] as? String).flatMap(UUID.init(uuidString:)) else { return nil }
        if category == Notifications.serverHealthCategory {
            self = .serverHealth(server: server)
            return
        }
        guard let chatID = userInfo["chat"] as? String, ChatSummary.isValidID(chatID) else { return nil }
        self = .chat(server: server, chatID: chatID)
    }
}
