import AppKit
import CiaobotWidgetData
import SwiftUI

/// The principal class named by the extension's Info.plist
/// (`NSExtensionPrincipalClass`). The Objective-C name is fixed so the plist
/// does not depend on the SwiftPM module name.
@objc(CiaobotShareViewController)
final class ShareViewController: NSViewController {
    private var model: ShareModel?

    override func loadView() {
        let model = ShareModel(context: extensionContext, mailbox: ShareHandoff.directory().map(ShareMailbox.init(root:)))
        self.model = model
        let host = NSHostingView(rootView: ShareView(model: model))
        host.frame = NSRect(x: 0, y: 0, width: 460, height: 420)
        view = host
        preferredContentSize = host.fittingSize
        Task { await model.load() }
    }
}

@MainActor
final class ShareModel: ObservableObject {
    enum Phase: Equatable {
        case loading, connecting, ready, sending
        case sent(notices: [String])
        case failed(String)
    }

    @Published var phase: Phase = .loading
    @Published var items: [ShareDraftItem] = []
    @Published var note = ""
    @Published var servers: [ShareServer] = []
    @Published var serverID: String?
    @Published var projects: [ShareProject] = []
    @Published var projectID: String?
    @Published var problem: String?
    @Published var failures: [ShareFailure] = []

    private weak var context: NSExtensionContext?
    private let mailbox: ShareMailbox?
    private let draftID = UUID()
    private var catalogGeneration = 0

    init(context: NSExtensionContext?, mailbox: ShareMailbox?) {
        self.context = context
        self.mailbox = mailbox
    }

    var canSend: Bool {
        phase == .ready && projectID != nil && problem == nil && ShareDraft.canSend(items: items, note: note)
    }

    func load() async {
        guard let mailbox else {
            phase = .failed(tr("This copy of Ciaobot can't receive shares. Install the signed Ciaobot release."))
            return
        }
        do { _ = try mailbox.makeFolder(draftID) } catch {
            phase = .failed(tr("Ciaobot could not prepare the share."))
            return
        }
        let providers = (context?.inputItems as? [NSExtensionItem] ?? []).flatMap { $0.attachments ?? [] }
        let loaded = await ShareItemLoader(filesFolder: mailbox.filesFolder(draftID)).load(providers)
        items = ShareDraft.normalize(loaded, note: &note)
        await loadCatalog(serverID: nil)
    }

    func selectServer(_ id: String?) {
        guard id != serverID else { return }
        serverID = id
        Task { await loadCatalog(serverID: id) }
    }

    func loadCatalog(serverID requested: String?) async {
        guard let mailbox else { return }
        catalogGeneration += 1
        let generation = catalogGeneration
        phase = .connecting
        projects = []
        projectID = nil
        problem = nil
        let request = ShareRequest.catalog(serverID: requested)
        let response = await ShareExchange(mailbox: mailbox).run(request, finalStates: [.catalog, .failed], timeout: 45)
        mailbox.remove(request.id)
        guard generation == catalogGeneration else { return }
        guard let response else {
            phase = .failed(tr("Ciaobot did not answer. Open Ciaobot, then share again."))
            return
        }
        if response.state == .failed {
            phase = .failed(response.message ?? tr("Ciaobot could not list your servers."))
            return
        }
        servers = response.servers ?? []
        serverID = response.serverID
        projects = response.projects ?? []
        projectID = response.defaultProjectID ?? projects.first?.id
        problem = response.problem
        phase = .ready
    }

    func remove(_ item: ShareDraftItem) {
        if case .file(let file) = item.kind, let mailbox {
            try? FileManager.default.removeItem(at: mailbox.filesFolder(draftID).appendingPathComponent(file.staged))
        }
        items.removeAll { $0.id == item.id }
    }

    func send() async {
        guard canSend, let mailbox, let serverID, let projectID else { return }
        phase = .sending
        failures = []
        problemAfterFailure = nil
        let request = ShareRequest.send(id: draftID, serverID: serverID, projectID: projectID, note: note,
                                        items: ShareDraft.requestItems(items))
        // Uploads of up to ten 50 MB files can take a while on a slow link.
        let exchange = await ShareExchange(mailbox: mailbox).exchange(request, finalStates: [.sent, .failed], timeout: 20 * 60)
        let response = exchange.response
        switch response?.state {
        case .sent?:
            let notices = response?.notices ?? []
            mailbox.remove(draftID)
            phase = .sent(notices: notices)
            if notices.isEmpty {
                try? await Task.sleep(nanoseconds: 700_000_000)
                context?.completeRequest(returningItems: nil)
            }
        case .failed? where response?.chatID != nil:
            // The chat exists and the message may have gone out: no retry
            // from here, or it could arrive twice.
            mailbox.remove(draftID)
            phase = .failed(response?.message ?? tr("Ciaobot could not send this."))
        case .failed?:
            // Nothing was sent. Keep the sheet and the staged files so the
            // person sees what failed and can retry.
            mailbox.resetForRetry(draftID)
            failures = response?.failures ?? []
            problemAfterFailure = response?.message ?? tr("Ciaobot could not send this.")
            phase = .ready
        default:
            if exchange.accepted {
                phase = .failed(tr("Ciaobot is still sending this. Check the chat in Ciaobot before sharing again."))
            } else {
                // Never picked up: withdraw it so a later launch cannot send it.
                mailbox.remove(draftID)
                phase = .failed(tr("Ciaobot did not answer. Open Ciaobot, then share again."))
            }
        }
    }

    /// The last send's failure, shown above the buttons while the form stays editable.
    @Published var problemAfterFailure: String?

    func finish() {
        mailbox?.remove(draftID)
        context?.completeRequest(returningItems: nil)
    }

    func cancel() {
        // A share already handed to the app keeps going; only the sheet closes.
        if phase != .sending { mailbox?.remove(draftID) }
        context?.cancelRequest(withError: NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError))
    }
}

/// Writes one request, wakes the app and waits for its answer.
struct ShareExchange {
    let mailbox: ShareMailbox

    func run(_ request: ShareRequest, finalStates: Set<ShareResponse.State>, timeout: TimeInterval) async -> ShareResponse? {
        await exchange(request, finalStates: finalStates, timeout: timeout).response
    }

    func exchange(_ request: ShareRequest, finalStates: Set<ShareResponse.State>,
                  timeout: TimeInterval) async -> (response: ShareResponse?, accepted: Bool) {
        do { try mailbox.write(request) } catch { return (nil, false) }
        CFNotificationCenterPostNotification(CFNotificationCenterGetDarwinNotifyCenter(),
                                             CFNotificationName(ShareHandoff.requestNotification as CFString), nil, nil, true)
        let start = Date()
        var accepted = false
        var woke = false
        while Date().timeIntervalSince(start) < timeout {
            if let response = mailbox.response(for: request.id) {
                if finalStates.contains(response.state) { return (response, true) }
                accepted = true
            }
            let waited = Date().timeIntervalSince(start)
            if !accepted && !woke && waited > 1.5 {
                // Not running (or not listening yet): launch it without taking focus.
                woke = true
                let configuration = NSWorkspace.OpenConfiguration()
                configuration.activates = false
                NSWorkspace.shared.open(ShareHandoff.wakeURL, configuration: configuration) { _, _ in }
            }
            if !accepted && waited > 30 {
                // Withdraw the request so the app cannot pick it up later.
                try? FileManager.default.removeItem(at: mailbox.folder(request.id).appendingPathComponent(ShareHandoff.requestFile))
                return (nil, false)
            }
            try? await Task.sleep(nanoseconds: 200_000_000)
        }
        return (nil, accepted)
    }
}

struct ShareView: View {
    @ObservedObject var model: ShareModel

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Ciaobot").font(.headline)
                Spacer()
                if model.phase == .loading || model.phase == .connecting || model.phase == .sending {
                    ProgressView().controlSize(.small)
                }
            }
            content
            Divider()
            buttons
        }
        .padding(16)
        .frame(width: 460)
    }

    @ViewBuilder private var content: some View {
        switch model.phase {
        case .failed(let message):
            Label(message, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange)
        case .sent(let notices):
            Label(tr("Sent to Ciaobot."), systemImage: "checkmark.circle.fill").foregroundStyle(.green)
            ForEach(notices, id: \.self) { Text($0).font(.callout).foregroundStyle(.secondary) }
        default:
            form
        }
    }

    private var form: some View {
        VStack(alignment: .leading, spacing: 10) {
            TextField(tr("Add a message (optional)"), text: $model.note, axis: .vertical)
                .lineLimit(3...8)
                .textFieldStyle(.roundedBorder)
            if !model.items.isEmpty {
                ScrollView {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(model.items) { item in
                            ItemRow(item: item, remove: { model.remove(item) }).disabled(model.phase == .sending)
                        }
                    }
                }
                .frame(maxHeight: 180)
            }
            if ShareDraft.promptCharacters(items: model.items, note: model.note) > ShareLimits.maxPromptCharacters {
                Text(tr("The text is too long to send in one message. Shorten it or remove some items."))
                    .font(.callout).foregroundStyle(.orange)
            }
            if model.items.contains(where: \.isFailed) {
                Text(tr("Remove the items Ciaobot could not read to send the rest."))
                    .font(.callout).foregroundStyle(.orange)
            }
            if model.servers.count > 1 {
                Picker(tr("Server"), selection: Binding(get: { model.serverID }, set: { model.selectServer($0) })) {
                    ForEach(model.servers) { Text($0.label).tag(Optional($0.id)) }
                }
                .disabled(model.phase != .ready)
            }
            if let problem = model.problem {
                Label(problem, systemImage: "person.crop.circle.badge.exclamationmark").foregroundStyle(.orange)
            } else if model.phase == .connecting || model.phase == .loading {
                Text(tr("Asking Ciaobot for your projects…")).font(.callout).foregroundStyle(.secondary)
            } else {
                Picker(tr("Project"), selection: $model.projectID) {
                    ForEach(workspaces, id: \.self) { workspace in
                        Section(workspace) {
                            ForEach(model.projects.filter { $0.workspace == workspace }) {
                                Text($0.name).tag(Optional($0.id))
                            }
                        }
                    }
                }
                .disabled(model.phase != .ready)
            }
            if let message = model.problemAfterFailure, model.phase == .ready {
                Label(message, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                ForEach(model.failures, id: \.self) { failure in
                    Text("\(failure.name): \(failure.reason)").font(.callout).foregroundStyle(.secondary)
                }
            }
            Text(tr("Starts a new chat. The agent runs on the server you choose."))
                .font(.footnote).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder private var buttons: some View {
        HStack {
            Spacer()
            switch model.phase {
            case .sent(let notices) where !notices.isEmpty:
                Button(tr("Done")) { model.finish() }.keyboardShortcut(.defaultAction)
            case .sent:
                EmptyView()
            default:
                Button(model.phase == .sending ? tr("Close") : tr("Cancel")) { model.cancel() }
                    .keyboardShortcut(.cancelAction)
                Button(model.phase == .sending ? tr("Sending…") : tr("Send")) { Task { await model.send() } }
                    .keyboardShortcut(.defaultAction)
                    .disabled(!model.canSend)
            }
        }
    }

    private var workspaces: [String] {
        var seen = Set<String>()
        return model.projects.map(\.workspace).filter { seen.insert($0).inserted }
    }
}

private struct ItemRow: View {
    let item: ShareDraftItem
    let remove: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: symbol)
                .frame(width: 28, height: 28)
                .foregroundStyle(item.isFailed ? .orange : .secondary)
            VStack(alignment: .leading, spacing: 2) {
                Text(item.title).lineLimit(2).truncationMode(.middle)
                if case .failed(_, let reason) = item.kind {
                    Text(reason).font(.caption).foregroundStyle(.orange)
                }
            }
            Spacer()
            Button(action: remove) { Image(systemName: "xmark.circle.fill") }
                .buttonStyle(.borderless)
                .help(tr("Remove"))
                .accessibilityLabel(tr("Remove {name}", ["name": item.title]))
        }
    }

    private var symbol: String {
        switch item.kind {
        case .text: return "text.quote"
        case .link: return "link"
        case .file(let file): return file.isImage ? "photo" : "doc"
        case .failed: return "exclamationmark.triangle"
        }
    }
}
