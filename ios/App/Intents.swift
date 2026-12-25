import AppIntents
import Foundation

/// "Ask Ciaobot …" from Siri, Shortcuts, Spotlight or the Action button:
/// starts a chat in the server's General project and sends the prompt.
struct AskCiaobotIntent: AppIntent {
    static var title: LocalizedStringResource = "Ask Ciaobot"
    static var description = IntentDescription("Start a new Ciaobot chat with a message. The agent runs on your computer.")

    @Parameter(title: "Message", inputOptions: String.IntentInputOptions(multiline: true))
    var message: String

    @Parameter(title: "Server")
    var server: ServerEntity?

    static var parameterSummary: some ParameterSummary {
        Summary("Ask Ciaobot \(\.$message)") { \.$server }
    }

    func perform() async throws -> some IntentResult & ProvidesDialog & OpensIntent {
        guard let target = server.flatMap({ ServerStore.shared.server(id: $0.id) }) ?? ServerStore.shared.selected else {
            throw $server.needsValueError("Add a Ciaobot server in the app first.")
        }
        let text = message.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { throw $message.needsValueError("What should Ciaobot do?") }
        let client = CiaoClient(server: target)
        guard let project = try await client.defaultProject() else {
            throw CiaoClientError.server(404, tr("{server} has no project to start a chat in.", ["server": target.label]))
        }
        let chatID = try await client.createChat(projectID: project.projectID, title: ShareTitle.make(from: text))
        try await client.sendPrompt(text, chatID: chatID)
        return .result(opensIntent: OpenChatIntent(serverID: target.id.uuidString, chatID: chatID),
                       dialog: "Sent to \(target.label).")
    }
}

struct OpenChatIntent: AppIntent {
    static var title: LocalizedStringResource = "Open Ciaobot Chat"
    static var openAppWhenRun = true
    static var isDiscoverable = false

    @Parameter(title: "Server") var serverID: String
    @Parameter(title: "Chat") var chatID: String

    init() {}
    init(serverID: String, chatID: String) {
        self.serverID = serverID
        self.chatID = chatID
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        if let id = UUID(uuidString: serverID) {
            AppModel.shared.handle(DeepLink.chat(server: id, chatID: chatID).url)
        }
        return .result()
    }
}

struct CiaobotShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: AskCiaobotIntent(), phrases: ["Ask \(.applicationName)", "Tell \(.applicationName)"],
                    shortTitle: "Ask Ciaobot", systemImageName: "bubble.left.and.text.bubble.right")
        AppShortcut(intent: NewChatIntent(), phrases: ["New \(.applicationName) chat"],
                    shortTitle: "New Chat", systemImageName: "square.and.pencil")
    }
}
