import SwiftUI
import WidgetKit

@main
struct CiaobotWidgetBundle: WidgetBundle {
    var body: some Widget {
        ChatsWidget()
        TasksWidget()
        UsageWidget()
        UsageRemainingWidget()
        QuickActionsWidget()
        NewChatControl()
        VoiceControl()
        DictateControl()
    }
}

struct NewChatControl: ControlWidget {
    var body: some ControlWidgetConfiguration { QuickAction.chat.control("CiaobotNewChat") }
}

struct VoiceControl: ControlWidget {
    var body: some ControlWidgetConfiguration { QuickAction.voice.control("CiaobotVoice") }
}

struct DictateControl: ControlWidget {
    var body: some ControlWidgetConfiguration { QuickAction.dictate.control("CiaobotDictate") }
}

private extension QuickAction {
    func control(_ kind: String) -> some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: kind) {
            ControlWidgetButton(action: QuickActionIntent(self)) {
                Label(label, systemImage: symbol)
            }
        }
        .displayName("\(label)")
        .description("\(explanation)")
    }
}
