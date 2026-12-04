import SwiftUI
import UIKit
import UniformTypeIdentifiers

final class ShareViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        let model = ShareModel(context: extensionContext)
        let host = UIHostingController(rootView: ShareView(model: model))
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

struct SharedItem: Identifiable {
    enum Kind { case text(String), link(URL), file(CiaoClient.Upload, preview: UIImage?) }
    let id = UUID()
    let kind: Kind

    var title: String {
        switch kind {
        case .text(let text): return text
        case .link(let url): return url.absoluteString
        case .file(let upload, _): return upload.filename
        }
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
    static let maxBytes = 50 * 1024 * 1024

    init(context: NSExtensionContext?) { self.context = context }

    var server: Server? { servers.first { $0.id == serverID } }
    var signedIn: Bool { server.map { CiaoClient(server: $0).isSignedIn } ?? false }

    func load() async {
        let providers = (context?.inputItems as? [NSExtensionItem] ?? []).flatMap { $0.attachments ?? [] }
        var loaded: [SharedItem] = []
        for provider in providers.prefix(10) {
            if let item = await Self.load(provider) { loaded.append(item) }
        }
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
        guard let server, let projectID else { return }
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
                }
            }
            let titleSource = lines.first ?? uploads.first?.filename ?? ""
            let chatID = try await client.createChat(projectID: projectID, title: ShareTitle.make(from: titleSource, fallback: "Shared from iPhone"))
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

    private static func load(_ provider: NSItemProvider) async -> SharedItem? {
        if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
           let url = try? await provider.loadItem(forTypeIdentifier: UTType.url.identifier) as? URL {
            if url.isFileURL { return file(at: url) }
            return SharedItem(kind: .link(url))
        }
        if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
            let item = try? await provider.loadItem(forTypeIdentifier: UTType.image.identifier)
            if let url = item as? URL { return file(at: url) }
            if let image = item as? UIImage, let data = image.jpegData(compressionQuality: 0.9) {
                return SharedItem(kind: .file(.init(filename: "image.jpg", mimeType: "image/jpeg", data: data), preview: image))
            }
            if let data = item as? Data {
                return SharedItem(kind: .file(.init(filename: "image.jpg", mimeType: "image/jpeg", data: data), preview: UIImage(data: data)))
            }
        }
        for type in [UTType.pdf, .data, .item] where provider.hasItemConformingToTypeIdentifier(type.identifier) {
            if let url = try? await provider.loadItem(forTypeIdentifier: type.identifier) as? URL, url.isFileURL {
                return file(at: url)
            }
        }
        if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier),
           let text = try? await provider.loadItem(forTypeIdentifier: UTType.plainText.identifier) as? String {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if let url = URL(string: trimmed), url.scheme?.hasPrefix("http") == true, !trimmed.contains(" ") {
                return SharedItem(kind: .link(url))
            }
            return trimmed.isEmpty ? nil : SharedItem(kind: .text(String(trimmed.prefix(100_000))))
        }
        return nil
    }

    private static func file(at url: URL) -> SharedItem? {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        guard let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= maxBytes,
              let data = try? Data(contentsOf: url) else { return nil }
        let type = UTType(filenameExtension: url.pathExtension)
        let mime = type?.preferredMIMEType ?? "application/octet-stream"
        let preview = type?.conforms(to: .image) == true ? UIImage(data: data) : nil
        return SharedItem(kind: .file(.init(filename: url.lastPathComponent, mimeType: mime, data: data), preview: preview))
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
                        Label("Open Ciaobot and add your server first.", systemImage: "qrcode.viewfinder")
                    }
                } else {
                    Section {
                        TextField("Add a message (optional)", text: $model.note, axis: .vertical)
                            .lineLimit(3...8)
                            .focused($noteFocused)
                        ForEach(model.items) { item in
                            ItemRow(item: item)
                        }
                    }

                    Section {
                        if model.servers.count > 1 {
                            Picker("Server", selection: $model.serverID) {
                                ForEach(model.servers) { Text($0.label).tag(Optional($0.id)) }
                            }
                        }
                        if !model.signedIn {
                            Label("Sign in to \(model.server?.label ?? "this server") in the Ciaobot app first.", systemImage: "person.crop.circle.badge.exclamationmark")
                                .foregroundStyle(Color("WarnColor"))
                        } else if let problem = model.projectsProblem {
                            Label(problem, systemImage: "wifi.exclamationmark").foregroundStyle(Color("WarnColor"))
                        } else if model.projects.isEmpty {
                            HStack { Text("Project"); Spacer(); ProgressView() }
                        } else {
                            Picker("Project", selection: $model.projectID) {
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
                        Text("Send to")
                    } footer: {
                        Text("Starts a new chat. The agent runs on your computer.")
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
                    Button("Cancel") { model.cancel() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    switch model.phase {
                    case .sending: ProgressView()
                    case .sent: Image(systemName: "checkmark.circle.fill").foregroundStyle(Color("LiveColor")).accessibilityLabel("Sent")
                    default:
                        Button("Send") { Task { await model.send() } }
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
        model.signedIn && model.projectID != nil && model.phase != .loading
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
            Text(item.title)
                .font(.subheadline)
                .lineLimit(2)
                .truncationMode(.middle)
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
        case .text:
            Image(systemName: "text.quote").font(.title3).frame(maxWidth: .infinity, maxHeight: .infinity).background(Color(.secondarySystemFill))
        }
    }
}
