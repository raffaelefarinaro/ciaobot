import SwiftUI

struct ServersView: View {
    @EnvironmentObject private var model: AppModel
    @State private var renaming: Server?
    @State private var newName = ""
    @State private var forgetting: Server?

    var body: some View {
        List {
            Section {
                ForEach(model.servers) { server in
                    Button {
                        model.select(server.id)
                    } label: {
                        ServerRow(server: server, status: model.streamStatus[server.id], current: server.id == model.selected?.id)
                    }
                    .foregroundStyle(.primary)
                    .swipeActions {
                        Button("Forget", role: .destructive) { forgetting = server }
                        Button("Rename") {
                            newName = server.label
                            renaming = server
                        }
                        .tint(.indigo)
                    }
                    .contextMenu {
                        Button("Rename", systemImage: "pencil") {
                            newName = server.label
                            renaming = server
                        }
                        Button("Forget", systemImage: "trash", role: .destructive) { forgetting = server }
                    }
                }
                .onMove(perform: model.move)
            } footer: {
                Text("Each server keeps its own sign-in. Forgetting a server signs this phone out of it.")
            }
        }
        .navigationTitle("Manage Servers")
        .toolbar {
            ToolbarItem(placement: .primaryAction) { EditButton() }
        }
        .alert("Rename Server", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField("Name", text: $newName)
            Button("Cancel", role: .cancel) {}
            Button("Save") { if let renaming { model.rename(renaming.id, to: newName) } }
        }
        .confirmationDialog(
            forgetting.map { "Forget \($0.label)?" } ?? "",
            isPresented: Binding(get: { forgetting != nil }, set: { if !$0 { forgetting = nil } }),
            titleVisibility: .visible
        ) {
            Button("Forget Server", role: .destructive) { if let forgetting { model.remove(forgetting.id) } }
        } message: {
            Text("This phone signs out and stops getting its notifications. Nothing changes on the server.")
        }
    }
}

private struct ServerRow: View {
    let server: Server
    let status: EventStream.Status?
    let current: Bool

    var body: some View {
        HStack(spacing: 12) {
            ServerTile(server: server, size: 30)
            VStack(alignment: .leading, spacing: 2) {
                Text(server.label).font(.body)
                Text(server.origin.description)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Text(SessionVault.session(serverID: server.id) == nil ? "Not signed in" : StatusDot.describe(status))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            if current {
                Image(systemName: "checkmark")
                    .foregroundStyle(Color.accentColor)
                    .accessibilityLabel("Current server")
            }
        }
        .frame(minHeight: 44)
        .accessibilityElement(children: .combine)
    }
}
