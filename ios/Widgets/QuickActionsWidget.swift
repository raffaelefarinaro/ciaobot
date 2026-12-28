import AppIntents
import SwiftUI
import WidgetKit

struct QuickActionsConfiguration: WidgetConfigurationIntent {
    static var title: LocalizedStringResource = "Quick Actions"
    @Parameter(title: "Server") var server: ServerEntity?
}

struct QuickActionsEntry: TimelineEntry {
    let date = Date()
    let server: Server?
}

struct QuickActionsProvider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> QuickActionsEntry {
        .init(server: Server(origin: ServerOrigin("https://studio.local")!, label: "Studio"))
    }

    func snapshot(for configuration: QuickActionsConfiguration, in context: Context) async -> QuickActionsEntry {
        context.isPreview ? placeholder(in: context) : .init(server: ServerEntity.resolve(configuration.server))
    }

    func timeline(for configuration: QuickActionsConfiguration, in context: Context) async -> Timeline<QuickActionsEntry> {
        Timeline(entries: [.init(server: ServerEntity.resolve(configuration.server))], policy: .never)
    }
}

struct QuickActionsWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: QuickAction.widgetKind, intent: QuickActionsConfiguration.self,
                               provider: QuickActionsProvider()) { entry in
            Group {
                if let server = entry.server {
                    QuickActionsView(server: server)
                } else {
                    Label(tr("Choose a server"), systemImage: "server.rack")
                        .padding()
                        .widgetURL(DeepLink.open.url)
                }
            }
            .containerBackground(for: .widget) { Color("CanvasColor") }
        }
        .configurationDisplayName("Quick Actions")
        .description("Start a chat, talk hands-free or dictate a draft.")
        .supportedFamilies([.systemSmall])
        .disfavoredLocations([.iPhoneWidgetsOnMac], for: [.systemSmall])
        .contentMarginsDisabled()
    }
}
