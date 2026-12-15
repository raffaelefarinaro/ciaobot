import BackgroundTasks
import SwiftUI
import UserNotifications

@main
struct CiaobotApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @StateObject private var model = AppModel.shared
    @Environment(\.scenePhase) private var scenePhase

    init() {
        QuickActionDispatcher.shared.install(AppModel.shared.start)
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(model)
                .tint(Color.accentColor)
                .onOpenURL { model.handle($0) }
        }
        .onChange(of: scenePhase) { _, phase in model.scenePhaseChanged(phase) }
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = NotificationCenterDelegate.shared
        NotificationCenterDelegate.registerCategories()
        BackgroundRefresh.register()
        return true
    }
}
