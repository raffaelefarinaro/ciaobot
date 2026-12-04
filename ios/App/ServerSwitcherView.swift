import SwiftUI

/// Opened from the server chip in the page header: every server with its live
/// state and what is waiting there, the way to add one, and the way to manage
/// them.
struct ServerSwitcherView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 6) {
                    ForEach(model.servers) { server in
                        Button {
                            model.select(server.id)
                            dismiss()
                        } label: {
                            SwitcherRow(server: server, current: server.id == model.selected?.id)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 4)
            }
            .safeAreaInset(edge: .bottom) {
                HStack(spacing: 10) {
                    Button {
                        dismiss()
                        Task { @MainActor in
                            try? await Task.sleep(for: .milliseconds(350))
                            model.addServer(.scan)
                        }
                    } label: {
                        Label("Add Server", systemImage: "qrcode.viewfinder")
                        .foregroundStyle(Color("OnAccentColor"))
                            .frame(maxWidth: .infinity, minHeight: 30)
                    }
                    .buttonStyle(.borderedProminent)

                    NavigationLink {
                        ServersView()
                    } label: {
                        Label("Manage", systemImage: "slider.horizontal.3")
                            .frame(maxWidth: .infinity, minHeight: 30)
                    }
                    .buttonStyle(.bordered)
                    .tint(Color("InkColor"))
                }
                .controlSize(.large)
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .background(Color("SurfaceColor"))
            }
            .background(Color("SurfaceColor"))
            .navigationTitle("Servers")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(Color("SurfaceColor"))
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
        default:
            if needs > 0 {
                Text("\(needs) need\(needs == 1 ? "s" : "") you").fontWeight(.semibold).foregroundStyle(Color.accentColor)
            }
            if working > 0 {
                Text("\(working) working").foregroundStyle(Color("IndigoColor"))
            }
            if needs == 0, working == 0 {
                Text("All clear").foregroundStyle(Color("MutedInkColor"))
            }
        }
    }
}
