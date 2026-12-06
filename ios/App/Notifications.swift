import UIKit
import UserNotifications

enum Notifications {
    static let resultCategory = "CIAOBOT_RESULT"
    static let needsYouCategory = "CIAOBOT_NEEDS_YOU"
    static let replyAction = "CIAOBOT_REPLY"
    static let openAction = "CIAOBOT_OPEN"

    static func requestAuthorizationIfNeeded() {
        #if DEBUG
        if UserDefaults.standard.bool(forKey: "CiaobotDebugSkipNotificationPrompt") { return }
        #endif
        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { settings in
            guard settings.authorizationStatus == .notDetermined else { return }
            center.requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
        }
    }

    static func postResult(server: Server, chatID: String, title: String, snippet: String, workspace: String, needsYou: Bool) {
        let content = UNMutableNotificationContent()
        content.title = title.isEmpty ? "Ciaobot" : title
        content.subtitle = needsYou ? "Needs your answer" : [server.label, workspace].filter { !$0.isEmpty }.joined(separator: " · ")
        content.body = snippet
        content.sound = .default
        content.categoryIdentifier = needsYou ? needsYouCategory : resultCategory
        content.threadIdentifier = "\(server.id.uuidString)/\(chatID)"
        content.userInfo = ["server": server.id.uuidString, "chat": chatID]
        let request = UNNotificationRequest(identifier: "\(server.id.uuidString)/\(chatID)", content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request)
    }

    static func clear(server: UUID, chatID: String) {
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: ["\(server.uuidString)/\(chatID)"])
    }

    static func setBadge(_ count: Int) {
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

/// A result the app is already showing must not also become a banner, a
/// Notification Centre entry or a sound on this device: the page in the web
/// view raises its own toast and unread marker for it. That holds only while
/// the person can see that page, so a notification is silenced when the scene
/// is active and the loaded, uncovered page belongs to the server the
/// notification came from. Another saved server's result has no in-app
/// surface (the web view shows one server), so it is presented, as is anything
/// that is not a chat result, and everything while the app is inactive or in
/// the background.
///
/// The decision is taken when iOS asks how to present, so it reflects the
/// screen at delivery time and never affects another device. The app icon
/// badge is set from the chat feed, not from notifications, so it is unchanged.
enum ForegroundPresentationPolicy {
    static let shown: UNNotificationPresentationOptions = [.banner, .list, .sound]

    static func isShowingInApp(notificationServer: UUID?, _ snapshot: ForegroundSnapshot) -> Bool {
        guard let notificationServer else { return false }
        return snapshot.sceneIsActive
            && snapshot.selectedServer == notificationServer
            && snapshot.pageIsReady
            && !snapshot.pageIsCovered
    }

    static func options(notificationServer: UUID?, _ snapshot: ForegroundSnapshot) -> UNNotificationPresentationOptions {
        isShowingInApp(notificationServer: notificationServer, snapshot) ? [] : shown
    }

    /// The server a posted notification belongs to, from its payload.
    static func server(in userInfo: [AnyHashable: Any]) -> UUID? {
        (userInfo["server"] as? String).flatMap(UUID.init(uuidString:))
    }
}

final class NotificationCenterDelegate: NSObject, UNUserNotificationCenterDelegate {
    static let shared = NotificationCenterDelegate()

    static func registerCategories() {
        let reply = UNTextInputNotificationAction(identifier: Notifications.replyAction, title: "Reply",
                                                  options: [], textInputButtonTitle: "Send", textInputPlaceholder: "Message")
        let open = UNNotificationAction(identifier: Notifications.openAction, title: "Answer", options: [.foreground])
        UNUserNotificationCenter.current().setNotificationCategories([
            UNNotificationCategory(identifier: Notifications.resultCategory, actions: [reply], intentIdentifiers: []),
            // A pending question has its own form in the chat, so the banner
            // opens it rather than sending a prompt that would not answer it.
            UNNotificationCategory(identifier: Notifications.needsYouCategory, actions: [open], intentIdentifiers: []),
        ])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        let server = ForegroundPresentationPolicy.server(in: notification.request.content.userInfo)
        let snapshot = await MainActor.run { AppModel.shared.foregroundSnapshot }
        return ForegroundPresentationPolicy.options(notificationServer: server, snapshot)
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
        let info = response.notification.request.content.userInfo
        guard let serverID = (info["server"] as? String).flatMap(UUID.init(uuidString:)),
              let chatID = info["chat"] as? String, ChatSummary.isValidID(chatID),
              let server = ServerStore.shared.server(id: serverID) else { return }
        if response.actionIdentifier == Notifications.replyAction,
           let text = (response as? UNTextInputNotificationResponse)?.userText.trimmingCharacters(in: .whitespacesAndNewlines),
           !text.isEmpty {
            do {
                try await CiaoClient(server: server).sendPrompt(text, chatID: chatID)
                await Haptic.send.play()
            } catch {
                let content = UNMutableNotificationContent()
                content.title = "Reply not sent"
                content.body = error.localizedDescription
                try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
            }
            return
        }
        AppModel.shared.handle(DeepLink.chat(server: serverID, chatID: chatID).url)
    }
}
