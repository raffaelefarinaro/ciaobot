import SwiftUI
import UIKit

final class ShareViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        let model = ShareModel(context: extensionContext)
        let host = UIHostingController(rootView: ShareView(model: model).environment(\.locale, NativeLanguage.locale))
        addChild(host)
        host.view.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            host.view.topAnchor.constraint(equalTo: view.topAnchor),
            host.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        host.didMove(toParent: self)
        Task { await model.load() }
    }
}

@MainActor
final class ShareModel: ObservableObject {
    enum Phase: Equatable { case loading, ready, sending, sent, failed(String) }

    @Published var phase: Phase = .loading
    @Published var items: [SharedItem] = []
    @Published var note = ""
    @Published var servers: [Server] = ServerStore.shared.servers
    @Published var serverID: UUID? = ServerStore.shared.selected?.id { didSet { Task { await loadProjects() } } }
    @Published var projects: [ProjectSummary] = []
    @Published var projectID: String?
    @Published var projectsProblem: String?

    private weak var context: NSExtensionContext?
    /// The chat a failed send already created, so Send again fills it
    /// instead of leaving an empty chat behind.
    private var createdChat: (serverID: UUID, projectID: String, chatID: String)?

    init(context: NSExtensionContext?) { self.context = context }

    var server: Server? { servers.first { $0.id == serverID } }
    var signedIn: Bool { server.map { CiaoClient(server: $0).isSignedIn } ?? false }
    var failedCount: Int { items.filter { $0.failure != nil }.count }

    func remove(at offsets: IndexSet) {
        items.remove(atOffsets: offsets)
        if case .failed = phase { phase = .ready }
    }

    func load() async {
        let providers = (context?.inputItems as? [NSExtensionItem] ?? []).flatMap { $0.attachments ?? [] }
        var loaded = await ShareItemLoader.load(providers)
        // A page shared from Safari arrives as its URL plus its title as text;
        // keep the link and put the title in the note.
        if loaded.contains(where: { if case .link = $0.kind { return true } else { return false } }) {
            for item in loaded {
                if case .text(let text) = item.kind, note.isEmpty { note = text }
            }
            loaded.removeAll { if case .text = $0.kind { return true } else { return false } }
        }
        items = loaded
        phase = .ready
        await loadProjects()
    }

    func loadProjects() async {
        guard let server, CiaoClient(server: server).isSignedIn else { projects = []; return }
        do {
            let list = try await CiaoClient(server: server).projects().filter { !$0.isSystem }
            projects = list
            projectsProblem = nil
            projectID = list.first { $0.isAuto && $0.name == "General" }?.projectID ?? list.first?.projectID
        } catch {
            projects = []
            projectsProblem = error.localizedDescription
        }
    }

    func send() async {
        guard let server, let projectID, failedCount == 0 else { return }
        phase = .sending
        Haptic.send.play()
        let client = CiaoClient(server: server)
        do {
            var lines: [String] = []
            let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { lines.append(trimmed) }
            var uploads: [CiaoClient.Upload] = []
            for item in items {
                switch item.kind {
                case .text(let text): lines.append(text)
                case .link(let url): lines.append(url.absoluteString)
                case .file(let upload, _): uploads.append(upload)
                case .failed: continue
                }
            }
            let titleSource = lines.first ?? uploads.first?.filename ?? ""
            let chatID: String
            if let createdChat, createdChat.serverID == server.id, createdChat.projectID == projectID {
                chatID = createdChat.chatID
            } else {
                chatID = try await client.createChat(projectID: projectID, title: ShareTitle.make(from: titleSource, fallback: "Shared from iPhone"))
                createdChat = (server.id, projectID, chatID)
            }
            var images: [String] = []
            if !uploads.isEmpty {
                let result = try await client.upload(uploads, chatID: chatID)
                images = result.images
                if !result.fileRefs.isEmpty {
                    lines.append("Attached files:\n" + result.fileRefs.map { "- \($0.name ?? "file"): ciao-drop:\($0.ref)" }.joined(separator: "\n"))
                }
            }
            if lines.isEmpty { lines.append(images.count == 1 ? "Here is an image." : "Here are some images.") }
            try await client.sendPrompt(lines.joined(separator: "\n\n"), chatID: chatID, images: images)
            phase = .sent
            Haptic.success.play()
            try? await Task.sleep(for: .milliseconds(700))
            context?.completeRequest(returningItems: nil)
        } catch {
            phase = .failed(error.localizedDescription)
            Haptic.error.play()
        }
    }

    func cancel() {
        context?.cancelRequest(withError: NSError(domain: "ciaobot.share", code: NSUserCancelledError))
    }
}

struct ShareView: View {
    @ObservedObject var model: ShareModel
    @FocusState private var noteFocused: Bool

    var body: some View {
        NavigationStack {
            Form {
                if model.servers.isEmpty {
                    Section {
                        Label(tr("Open Ciaobot and add your server first."), systemImage: "qrcode.viewfinder")
                    }
                } else {
                    Section {
                        TextField(tr("Add a message (optional)"), text: $model.note, axis: .vertical)
                            .lineLimit(3...8)
                            .focused($noteFocused)
                        ForEach(model.items) { item in
                            ItemRow(item: item)
                        }
                        .onDelete { model.remove(at: $0) }
                    } footer: {
                        if model.failedCount > 0 {
                            Text(model.failedCount == 1
                                 ? tr("One item couldn't be read. Swipe it away to send the rest.")
                                 : tr("{n} items couldn't be read. Swipe them away to send the rest.", ["n": model.failedCount]))
                                .foregroundStyle(Color("WarnColor"))
                        }
                    }

                    Section {
                        if model.servers.count > 1 {
                            Picker(tr("Server"), selection: $model.serverID) {
                                ForEach(model.servers) { Text($0.label).tag(Optional($0.id)) }
                            }
                        }
                        if !model.signedIn {
                            Label(model.server.map { tr("Sign in to {server} in the Ciaobot app first.", ["server": $0.label]) }
                                    ?? tr("Sign in to this server in the Ciaobot app first."), systemImage: "person.crop.circle.badge.exclamationmark")
                                .foregroundStyle(Color("WarnColor"))
                        } else if let problem = model.projectsProblem {
                            Label(problem, systemImage: "wifi.exclamationmark").foregroundStyle(Color("WarnColor"))
                        } else if model.projects.isEmpty {
                            HStack { Text(tr("Project")); Spacer(); ProgressView() }
                        } else {
                            Picker(tr("Project"), selection: $model.projectID) {
                                ForEach(groupedWorkspaces, id: \.self) { workspace in
                                    Section(workspace) {
                                        ForEach(model.projects.filter { $0.workspace == workspace }) {
                                            Text($0.name).tag(Optional($0.projectID))
                                        }
                                    }
                                }
                            }
                        }
                    } header: {
                        Text(tr("Send to"))
                    } footer: {
                        Text(tr("Starts a new chat. The agent runs on your computer."))
                    }

                    if case .failed(let message) = model.phase {
                        Section {
                            Label(message, systemImage: "exclamationmark.triangle.fill").foregroundStyle(Color("WarnColor"))
                        }
                    }
                }
            }
            .navigationTitle("Ciaobot")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(tr("Cancel")) { model.cancel() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    switch model.phase {
                    case .sending: ProgressView()
                    case .sent: Image(systemName: "checkmark.circle.fill").foregroundStyle(Color("LiveColor")).accessibilityLabel(tr("Sent"))
                    default:
                        Button(tr("Send")) { Task { await model.send() } }
                            .bold()
                            .disabled(!canSend)
                    }
                }
            }
        }
    }

    private var groupedWorkspaces: [String] {
        var seen = Set<String>()
        return model.projects.map(\.workspace).filter { seen.insert($0).inserted }
    }

    private var canSend: Bool {
        model.signedIn && model.projectID != nil && model.phase != .loading && model.failedCount == 0
            && (!model.items.isEmpty || !model.note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }
}

private struct ItemRow: View {
    let item: SharedItem

    var body: some View {
        HStack(spacing: 12) {
            thumbnail
                .frame(width: 44, height: 44)
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            VStack(alignment: .leading, spacing: 2) {
                Text(item.title)
                    .font(.subheadline)
                    .lineLimit(2)
                    .truncationMode(.middle)
                if let failure = item.failure {
                    Text(failure).font(.caption).foregroundStyle(Color("WarnColor"))
                }
            }
        }
    }

    @ViewBuilder private var thumbnail: some View {
        switch item.kind {
        case .file(_, let preview?):
            Image(uiImage: preview).resizable().scaledToFill()
        case .file:
            Image(systemName: "doc").font(.title3).frame(maxWidth: .infinity, maxHeight: .infinity).background(Color(.secondarySystemFill))
        case .link:
            Image(systemName: "link").font(.title3).frame(maxWidth: .infinity, maxHeight: .infinity).background(Color(.secondarySystemFill))
        case .failed:
            Image(systemName: "exclamationmark.triangle.fill").font(.title3).foregroundStyle(Color("WarnColor")).frame(maxWidth: .infinity, maxHeight: .infinity).background(Color(.secondarySystemFill))
        case .text:
            Image(systemName: "text.quote").font(.title3).frame(maxWidth: .infinity, maxHeight: .infinity).background(Color(.secondarySystemFill))
        }
    }
}
