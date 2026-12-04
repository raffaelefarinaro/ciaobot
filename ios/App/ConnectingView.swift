import SwiftUI

/// Covers a server's page until it has loaded once: the mark breathing while
/// it connects, then a plain reason and a way out if it can't.
struct ConnectingView: View {
    @EnvironmentObject private var model: AppModel
    let server: Server
    let state: AppModel.PageState
    @State private var slow = false

    var body: some View {
        VStack(spacing: 0) {
            Spacer(minLength: 24)
            VStack(spacing: 8) {
                BrandMark(size: 96, pulsing: !failed)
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
                    Text(reason)
                        .font(.subheadline)
                        .foregroundStyle(Color("MutedInkColor"))
                        .multilineTextAlignment(.center)
                    Button {
                        model.retryPage(server.id)
                    } label: {
                        Text("Try Again").font(.headline)
                        .foregroundStyle(Color("OnAccentColor")).frame(maxWidth: .infinity, minHeight: 36)
                    }
                    .buttonStyle(.borderedProminent)
                    Button {
                        model.showingServers = true
                    } label: {
                        Text(model.servers.count > 1 ? "Switch Server" : "Servers").font(.headline).frame(maxWidth: .infinity, minHeight: 36)
                    }
                    .buttonStyle(.bordered)
                    .tint(Color("InkColor"))
                } else {
                    ProgressLine()
                        .frame(width: 180)
                        .padding(.bottom, 4)
                    Text(slow ? hint : " ")
                        .font(.footnote)
                        .foregroundStyle(Color("MutedInkColor"))
                        .multilineTextAlignment(.center)
                        .animation(.easeOut, value: slow)
                }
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

    private var title: String { failed ? "Can't reach \(server.label)" : "Saying ciao to \(server.label)…" }

    private var hint: String {
        server.origin.isSecure ? "Taking a while? Check that Tailscale is on and the computer is awake."
            : "Taking a while? Check that this phone is on the same network as the computer."
    }
}

/// An indeterminate progress line: a short amber segment gliding along a track.
private struct ProgressLine: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var phase = false

    var body: some View {
        GeometryReader { geo in
            Capsule().fill(Color("InkColor").opacity(0.08))
                .overlay(alignment: .leading) {
                    Capsule().fill(Color.accentColor)
                        .frame(width: geo.size.width * 0.4)
                        .offset(x: reduceMotion ? geo.size.width * 0.3 : (phase ? geo.size.width * 0.6 : 0))
                }
                .clipShape(Capsule())
        }
        .frame(height: 4)
        .accessibilityLabel("Connecting")
        .onAppear {
            guard !reduceMotion else { return }
            withAnimation(.easeInOut(duration: 1.1).repeatForever(autoreverses: true)) { phase = true }
        }
    }
}
