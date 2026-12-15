import CiaobotWidgetData
import Combine
import SwiftUI

extension ServerSwitchChoices.Row: Identifiable {
    var id: String {
        switch self {
        case .thisMac: return "local-engine"
        case .host(let origin, _, _): return origin.canonicalKey
        }
    }

    var label: String {
        switch self {
        case .thisMac: return ServerSwitchChoices.thisMacLabel
        case .host(_, let label, _): return label
        }
    }

    var current: Bool {
        switch self {
        case .thisMac(let checked), .host(_, _, let checked): return checked
        }
    }
}

/// The window owns navigation; this sheet owns only presentation and input.
struct ServerOverview: View {
    let loadRows: () -> [ServerSwitchChoices.Row]
    let connected: String?
    let feed: ChatListProviding?
    let refresh: () -> Void
    let select: (ServerSwitchRequest) -> Void
    let rename: (Origin, String) -> Void
    let forget: (Origin) -> Void
    /// This Mac's engine: its live state and the row's Stop and Start. Nil
    /// when the app has no supervisor (tests, a build without the engine).
    var thisMacEngine: ThisMacEngineControls? = nil
    @Environment(\.dismiss) private var dismiss
    @State private var rows: [ServerSwitchChoices.Row] = []
    @State private var shelf = WidgetServerShelf()
    @State private var adding = false
    @State private var address = ""
    @State private var renameTarget: Origin?
    @State private var name = ""
    @State private var forgetTarget: Origin?
    @State private var feedState: ChatListState = .loading
    @State private var engineState: EngineState?

    /// What the This Mac row needs from the engine. The window wires it to
    /// `ThisMacEngine`; the sheet only presents the state and forwards the
    /// choice.
    struct ThisMacEngineControls {
        let state: EngineState
        let states: AnyPublisher<EngineState, Never>
        let start: () -> Void
        let stop: () -> Void
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("Servers").font(.largeTitle.bold())
                Spacer()
                Button("Add Server", systemImage: "plus") { adding.toggle() }
            }
            if adding {
                HStack {
                    TextField("https://server.example", text: $address)
                        .accessibilityLabel("Server address")
                    Button("Connect") { if let target = Origin(address) { open(.host(target)) } }
                        .disabled(Origin(address) == nil)
                }
            }
            List {
                if let current = rows.first(where: \.current) {
                    Section("Current server") {
                        row(current)
                        activity
                    }
                }
                let others = rows.filter { !$0.current }
                if !others.isEmpty {
                    Section("Other servers") { ForEach(others) { row($0) } }
                }
                if rows.isEmpty { Text("No saved servers").foregroundStyle(.secondary) }
            }
            HStack { Spacer(); Button("Done") { dismiss() }.keyboardShortcut(.cancelAction) }
        }
        .padding(20)
        .frame(minWidth: 400, idealWidth: 470, minHeight: 320, idealHeight: 440)
        .onReceive(feed?.statePublisher ?? Just(ChatListState.disconnected).eraseToAnyPublisher()) { feedState = $0 }
        .onReceive(thisMacEngine?.states ?? Empty<EngineState, Never>().eraseToAnyPublisher()) { engineState = $0 }
        .onAppear { rows = loadRows(); engineState = thisMacEngine?.state; shelf = WidgetServerShelf.read(); feed?.refreshIfNeeded(); refresh() }
        .onReceive(NotificationCenter.default.publisher(for: WidgetFeed.overviewUpdated)) { _ in shelf = WidgetServerShelf.read() }
        .onReceive(NotificationCenter.default.publisher(for: UserDefaultsHostListStore.changed)) { _ in rows = loadRows() }
        .alert("Rename Server", isPresented: Binding(get: { renameTarget != nil }, set: { if !$0 { renameTarget = nil } }), presenting: renameTarget) { target in
            TextField("Name", text: $name)
            Button("Cancel", role: .cancel) {}
            Button("Save") { rename(target, name); rows = loadRows() }
        }
        .alert("Forget server?", isPresented: Binding(get: { forgetTarget != nil }, set: { if !$0 { forgetTarget = nil } }), presenting: forgetTarget) { target in
            Button("Cancel", role: .cancel) {}
            Button("Forget Server", role: .destructive) { forget(target); dismiss() }
        } message: { target in
            Text("Remove \(HostRecord.defaultLabel(for: target.canonicalKey)) and its saved sign-in from this Mac? The server and its chats are unchanged.")
        }
    }

    private func open(_ request: ServerSwitchRequest) {
        dismiss()
        DispatchQueue.main.async { select(request) }
    }

    private func row(_ item: ServerSwitchChoices.Row) -> some View {
        HStack {
            Button {
                if item.current { dismiss() }
                else if case .host(let target, _, _) = item { open(.host(target)) }
                else { open(.thisMac) }
            } label: {
                HStack {
                    Image(systemName: "server.rack").foregroundStyle(.secondary)
                    VStack(alignment: .leading) {
                        Text(item.label).font(.headline)
                        if case .host(let target, _, _) = item { Text(target.url.absoluteString).font(.caption).foregroundStyle(.secondary) }
                        if case .thisMac = item, !item.current, let engineState {
                            // A background This Mac says what its engine is
                            // doing; the activity line follows while it runs.
                            Text(ThisMacEngineRow.subtitle(state: engineState)).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                            if case .running = engineState {
                                Text(otherActivity(item)).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                            }
                        } else if !item.current {
                            Text(otherActivity(item)).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                    Spacer()
                    if item.current { Image(systemName: "checkmark").accessibilityLabel("Current server") }
                }.contentShape(Rectangle())
            }.buttonStyle(.plain)
            if case .host(let target, _, _) = item {
                Menu {
                    Button("Rename") { name = item.label; renameTarget = target }
                    Button("Forget Server…", role: .destructive) { forgetTarget = target }
                } label: { Image(systemName: "ellipsis") }
                .menuIndicator(.hidden).fixedSize().accessibilityLabel("Options for \(item.label)")
            }
            if case .thisMac = item, let controls = thisMacEngine, let engineState {
                let actions = ThisMacEngineRow.actions(state: engineState, current: item.current)
                if !actions.isEmpty {
                    Menu {
                        ForEach(actions, id: \.self) { action in
                            switch action {
                            case .stop:
                                // The confirmation is an app-modal alert; it
                                // runs outside this menu's action.
                                Button(ThisMacEngineRow.stopTitle, role: .destructive) {
                                    DispatchQueue.main.async { controls.stop() }
                                }
                            case .start:
                                Button(ThisMacEngineRow.startTitle) { controls.start() }
                            }
                        }
                    } label: { Image(systemName: "ellipsis") }
                    .menuIndicator(.hidden).fixedSize().accessibilityLabel("Options for \(item.label)")
                }
            }
        }.padding(.vertical, 3)
    }

    private func otherActivity(_ item: ServerSwitchChoices.Row) -> String {
        let id: String
        switch item {
        case .thisMac: id = WidgetServerChoice.thisMac.id
        case .host(let origin, _, _): id = WidgetServerChoice(origin: origin.canonicalKey, label: "").id
        }
        guard let content = shelf.snapshots[id]?.visibleContent(at: .now) else { return "Activity unavailable" }
        if content.status == .signedOut { return "Sign in to see activity" }
        guard content.status == .ready else { return "Activity unavailable" }
        return content.rows.first?.title ?? "No recent chats"
    }

    @ViewBuilder private var activity: some View {
        switch feedState {
        case .loaded(let snapshot) where snapshot.origin == connected:
            if let count = snapshot.attentionCount, count > 0 { Text("\(count) need your attention").font(.subheadline.bold()) }
            if snapshot.chats.isEmpty { Text("No recent chats").foregroundStyle(.secondary) }
            ForEach(snapshot.chats.prefix(2), id: \.chatID) { chat in
                Label(MenuTextSanitizer.sanitize(chat.title, limit: 96, fallback: "Untitled chat"), systemImage: chat.needsInput ? "bubble.left.and.exclamationmark.bubble.right" : "bubble.left")
                    .font(.subheadline).lineLimit(2)
            }
        case .unavailable(.notSignedIn): Text("Sign in to see activity").foregroundStyle(.secondary)
        case .unavailable, .disconnected: Text("Activity unavailable").foregroundStyle(.secondary)
        default: Text("Loading activity…").foregroundStyle(.secondary)
        }
    }
}
