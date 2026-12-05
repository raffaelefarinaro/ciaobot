import SwiftUI
import WidgetKit

@main
struct CiaobotWidgetBundle: WidgetBundle {
    var body: some Widget {
        ChatsWidget()
        TasksWidget()
        NewChatControl()
    }
}

struct NewChatControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "CiaobotNewChat") {
            ControlWidgetButton(action: NewChatIntent()) {
                Label("New Ciaobot Chat", systemImage: "square.and.pencil")
            }
        }
        .displayName("New Ciaobot Chat")
        .description("Open Ciaobot ready to start a chat.")
    }
}
