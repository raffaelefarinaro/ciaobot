import SwiftUI

/// Covers a server's page until it has loaded once: the mark closing into a
/// ring and opening again while it connects, then a plain reason and a way out
/// if it can't.
struct ConnectingView: View {
    @EnvironmentObject private var model: AppModel
    let server: Server
    let state: AppModel.PageState
    @State private var slow = false

    var body: some View {
        VStack(spacing: 0) {
            Spacer(minLength: 24)
            VStack(spacing: 8) {
                RingMark(size: 112, animating: !failed)
                    .accessibilityLabel(failed ? "" : tr("Connecting"))
                Text(title)
                    .font(.title2.weight(.semibold))
                    .foregroundStyle(Color("InkColor"))
                    .multilineTextAlignment(.center)
                    .padding(.top, 26)
                Text(server.label == server.origin.hostAndPort ? " " : server.origin.hostAndPort)
                    .font(.footnote.monospaced())
                    .foregroundStyle(Color("MutedInkColor"))
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .accessibilityElement(children: .combine)
            Spacer(minLength: 24)
            VStack(spacing: 12) {
                if case .failed(let reason) = state {
                    Text(reason.message)
                        .font(.subheadline)
                        .foregroundStyle(Color("MutedInkColor"))
                        .multilineTextAlignment(.center)
                    Button {
                        model.retryPage(server.id)
                    } label: {
                        Text(tr("Try Again")).font(.headline)
                        .foregroundStyle(Color("OnAccentColor")).frame(maxWidth: .infinity, minHeight: 36)
                    }
                    .buttonStyle(.borderedProminent)
                } else {
                    Text(slow ? hint : " ")
                        .font(.footnote)
                        .foregroundStyle(Color("MutedInkColor"))
                        .multilineTextAlignment(.center)
                        .animation(.easeOut, value: slow)
                }
                Button {
                    model.showingServers = true
                } label: {
                    Label(model.servers.count > 1 ? tr("Switch Server") : tr("Servers"), systemImage: "square.stack.3d.up")
                        .font(.headline)
                        .frame(maxWidth: .infinity, minHeight: 36)
                }
                .buttonStyle(.bordered)
                .tint(Color("InkColor"))
            }
            .controlSize(.large)
            .frame(minHeight: 150, alignment: .bottom)
        }
        .padding(.horizontal, 24)
        .padding(.bottom, 12)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color("CanvasColor").ignoresSafeArea())
        .task(id: state) {
            slow = false
            guard state == .loading else { return }
            try? await Task.sleep(for: .seconds(6))
            slow = true
        }
    }

    private var failed: Bool { if case .failed = state { return true } else { return false } }

    private var title: String { failed ? tr("Can't reach {server}", ["server": server.label]) : tr("Saying ciao to {server}…", ["server": server.label]) }

    private var hint: String {
        server.origin.isSecure ? tr("Taking a while? Check that Tailscale is on and the computer is awake.")
            : tr("Taking a while? Check that this phone is on the same network as the computer.")
    }
}
