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

    static func postResult(server: Server, chatID: String, title: String, snippet: String, workspace: String, needsYou: Bool, eventID: String? = nil) {
        let content = UNMutableNotificationContent()
        content.title = title.isEmpty ? "Ciaobot" : title
        content.subtitle = needsYou ? "Needs your answer" : [server.label, workspace].filter { !$0.isEmpty }.joined(separator: " · ")
        content.body = snippet
        content.sound = .default
        content.categoryIdentifier = needsYou ? needsYouCategory : resultCategory
        content.threadIdentifier = "\(server.id.uuidString)/\(chatID)"
        content.userInfo = ["server": server.id.uuidString, "chat": chatID]
        if let eventID { content.userInfo["event_id"] = eventID }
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
        await presentationOptions(notification.request.content)
    }

    @MainActor
    private func presentationOptions(_ content: UNNotificationContent) async -> UNNotificationPresentationOptions {
        let model = AppModel.shared
        guard content.categoryIdentifier == Notifications.resultCategory,
              let id = ForegroundPresentationPolicy.server(in: content.userInfo),
              let chat = content.userInfo["chat"] as? String,
              let eventID = content.userInfo["event_id"] as? String,
              let server = model.selected, server.id == id else { return ForegroundPresentationPolicy.shown }
        let acknowledged = await ForegroundPageReceipt.confirmed(eventID: eventID, chatID: chat, title: content.title, body: content.body, origin: server.origin.url) {
            guard ForegroundPresentationPolicy.isShowingInApp(notificationServer: id, model.foregroundSnapshot),
                  let view = model.webViews.loadedView(for: id), let url = view.url, server.origin.matches(url),
                  view.window?.isKeyWindow == true else { return nil }
            return view
        }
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
