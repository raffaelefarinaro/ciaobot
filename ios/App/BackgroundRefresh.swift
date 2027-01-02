import BackgroundTasks
import UserNotifications

/// Best-effort catch-up while the app is suspended, until the engine can push:
/// iOS decides when this runs. It refreshes the widget feed and posts a
/// notification for each chat that started needing you since the last look.
enum BackgroundRefresh {
    static let identifier = "com.raffaelefarinaro.ciaobot.refresh"
    private static let seenKey = "CiaobotNotifiedAttention"

    static func register() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: identifier, using: nil) { task in
            let work = Task {
                await run()
                schedule()
                task.setTaskCompleted(success: true)
            }
            task.expirationHandler = { work.cancel() }
        }
    }

    static func schedule() {
        let request = BGAppRefreshTaskRequest(identifier: identifier)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        try? BGTaskScheduler.shared.submit(request)
    }

    static func run() async {
        let defaults = AppGroup.defaults
        var seen = Set(defaults.stringArray(forKey: seenKey) ?? [])
        var current = Set<String>()
        for server in ServerStore.shared.servers {
            let client = CiaoClient(server: server)
            guard let session = SessionVault.session(serverID: server.id) else { continue }
            let directory = WidgetCache.directory(server.id, session: session)
            let previous = WidgetSnapshot.load(serverID: server.id, directory: directory)
            if let feed = try? await client.chatFeed(),
               SessionVault.session(serverID: server.id) == session {
                WidgetSnapshot.applyFeedRefresh(
                    feed,
                    serverID: server.id,
                    expectedWorkingRevision: previous?.workingRevision,
                    now: Date(), directory: directory
                )
                for chat in feed.chats where chat.needsInput || chat.unread {
                    let key = "\(server.id.uuidString)/\(chat.chatID)/\(chat.lastActivityAt)"
                    current.insert(key)
                    if !seen.contains(key) {
                        await Notifications.postResult(server: server, chatID: chat.chatID, title: chat.title,
                                                 snippet: chat.needsInput ? tr("Ciaobot is waiting for your answer.") : tr("New result."),
                                                 workspace: chat.workspace, needsYou: chat.needsInput)
                    }
                }
            }
            if let alerts = try? await client.serverAlerts() {
                await Notifications.postHealthAlert(alerts, server: server)
            }
        }
        seen = current
        defaults.set(Array(seen), forKey: seenKey)
        await MainActor.run { WidgetReloads.reloadNow(WidgetSnapshot.kind, TaskGlance.kind, UsageGlance.kind, UsageLimits.kind) }
    }
}
