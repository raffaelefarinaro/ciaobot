import SwiftUI

struct ServersView: View {
    @EnvironmentObject private var model: AppModel
    @State private var renaming: Server?
    @State private var newName = ""
    @State private var forgetting: Server?
    @State private var editMode = EditMode.inactive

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
                        Button(tr("Forget"), role: .destructive) { forgetting = server }
                        Button(tr("Rename")) {
                            newName = server.label
                            renaming = server
                        }
                        .tint(.indigo)
                    }
                    .contextMenu {
                        Button(tr("Rename"), systemImage: "pencil") {
                            newName = server.label
                            renaming = server
                        }
                        Button(tr("Forget"), systemImage: "trash", role: .destructive) { forgetting = server }
                    }
                }
                .onMove(perform: model.move)
            } footer: {
                Text(tr("Each server keeps its own sign-in. Forgetting a server signs this phone out of it."))
            }
        }
        .navigationTitle(tr("Manage Servers"))
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                // `EditButton` names itself in the system's language.
                Button(editMode.isEditing ? tr("Done") : tr("Edit")) {
                    withAnimation { editMode = editMode.isEditing ? .inactive : .active }
                }
            }
        }
        .environment(\.editMode, $editMode)
        .alert(tr("Rename Server"), isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField(tr("Name"), text: $newName)
            Button(tr("Cancel"), role: .cancel) {}
            Button(tr("Save")) { if let renaming { model.rename(renaming.id, to: newName) } }
        }
        .confirmationDialog(
            forgetting.map { tr("Forget {server}?", ["server": $0.label]) } ?? "",
            isPresented: Binding(get: { forgetting != nil }, set: { if !$0 { forgetting = nil } }),
            titleVisibility: .visible
        ) {
            Button(tr("Forget Server"), role: .destructive) { if let forgetting { model.remove(forgetting.id) } }
        } message: {
            Text(tr("This phone signs out and stops getting its notifications. Nothing changes on the server."))
        }
    }
}

private struct ServerRow: View {
    /// Observed so the row redraws when the language changes.
    @EnvironmentObject private var model: AppModel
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
                Text(SessionVault.session(serverID: server.id) == nil ? tr("Not signed in") : StatusDot.describe(status))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            if current {
                Image(systemName: "checkmark")
                    .foregroundStyle(Color.accentColor)
                    .accessibilityLabel(tr("Current server"))
            }
        }
        .frame(minHeight: 44)
        .accessibilityElement(children: .combine)
    }
}
