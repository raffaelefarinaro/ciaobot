import SwiftUI

/// Native server home remains reachable even when a web page is offline.
struct ServerSwitcherView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var adding = false
    @State private var forgetting: Server?
    @State private var renaming: Server?
    @State private var name = ""

    var body: some View {
        NavigationStack {
            List {
                if let current = model.selected {
                    Section("Current server") { row(current, current: true) }
                }
                let others = model.servers.filter { $0.id != model.selected?.id }
                if !others.isEmpty {
                    Section("Other servers") {
                        ForEach(others) { row($0, current: false) }
                    }
                }
                if model.servers.count > 1 {
                    NavigationLink("Manage server order") { ServersView() }
                }
            }
            .navigationTitle("Servers")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Button("Add Server", systemImage: "plus") { adding = true }
                }
            }
            .sheet(isPresented: $adding) { AddServerView(start: .scan) }
            .alert("Rename Server", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
                TextField("Name", text: $name)
                Button("Cancel", role: .cancel) {}
                Button("Save") { if let renaming { model.rename(renaming.id, to: name) } }
            }
            .alert("Forget \(forgetting?.label ?? "server")?", isPresented: Binding(get: { forgetting != nil }, set: { if !$0 { forgetting = nil } }), presenting: forgetting) { server in
                Button("Cancel", role: .cancel) {}
                Button("Forget Server", role: .destructive) {
                    model.remove(server.id)
                    if model.servers.isEmpty { dismiss() }
                }
            } message: { _ in Text("This signs you out on this iPhone. The server and its chats are unchanged.") }
        }
    }

    private func row(_ server: Server, current: Bool) -> some View {
        HStack {
            Button {
                model.select(server.id)
                dismiss()
            } label: { SwitcherRow(server: server, current: current) }
            .buttonStyle(.plain)
            Menu {
                Button("Rename", systemImage: "pencil") { name = server.label; renaming = server }
                Button("Forget Server…", systemImage: "trash", role: .destructive) { forgetting = server }
            } label: { Image(systemName: "ellipsis").frame(width: 44, height: 44) }
            .accessibilityLabel("Options for \(server.label)")
        }
        .listRowInsets(EdgeInsets(top: 4, leading: 4, bottom: 4, trailing: 4))
    }
}

private struct SwitcherRow: View {
    @EnvironmentObject private var model: AppModel
    let server: Server
    let current: Bool

    var body: some View {
        HStack(spacing: 12) {
            ServerTile(server: server, size: 38)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(server.label)
                        .font(.body.weight(.semibold))
                        .foregroundStyle(Color("InkColor"))
                        .lineLimit(1)
                    StatusDot(status: status)
                }
                Text(server.label == server.origin.hostAndPort ? server.origin.scheme.uppercased() : server.origin.hostAndPort)
                    .font(.caption.monospaced())
                    .foregroundStyle(Color("MutedInkColor"))
                    .lineLimit(1)
                    .truncationMode(.middle)
                if case .live = status, let chat = model.feeds[server.id]?.chats.first {
                    Text(chat.title).font(.subheadline).lineLimit(2)
                }
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 2) { counts }
                .font(.caption)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(minHeight: 60)
        .background {
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(current ? Color.accentColor.opacity(0.1) : Color.clear)
                .strokeBorder(current ? Color.accentColor.opacity(0.4) : Color.clear, lineWidth: 1)
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(current ? .isSelected : [])
        .accessibilityHint(current ? "Current server" : "Switch to this server")
    }

    private var status: EventStream.Status? {
        SessionVault.session(serverID: server.id) == nil ? .signedOut : model.streamStatus[server.id]
    }

    @ViewBuilder private var counts: some View {
        let needs = model.feeds[server.id]?.attentionCount ?? 0
        let working = model.working[server.id]?.count ?? 0
        switch status {
        case .signedOut:
            Text("Not signed in").foregroundStyle(Color("MutedInkColor"))
        case .offline:
            Text("Offline").foregroundStyle(Color("MutedInkColor"))
        case .connecting, .none:
            Text("Connecting…").foregroundStyle(Color("MutedInkColor"))
        case .live:
            if needs > 0 {
                Text("\(needs) need\(needs == 1 ? "s" : "") you").fontWeight(.semibold).foregroundStyle(Color.accentColor)
            }
            if working > 0 {
                Text("\(working) working").foregroundStyle(Color("IndigoColor"))
            }
            if needs == 0, working == 0 {
                Text(model.feeds[server.id] == nil ? "Loading activity…" : "Connected").foregroundStyle(Color("MutedInkColor"))
            }
        }
    }
}
