import SwiftUI

struct RootView: View {
    @EnvironmentObject private var model: AppModel

    var body: some View {
        Group {
            #if DEBUG
            if UserDefaults.standard.bool(forKey: "CiaobotDebugWidgets") {
                WidgetPreviewView()
            } else { content }
            #else
            content
            #endif
        }
        .sheet(isPresented: $model.showingAddServer) { AddServerView(start: model.addServerStart) }
        .fullScreenCover(isPresented: $model.showingServers) { ServerSwitcherView() }
        // Casing and formats follow the text's language; `model.language` redraws this.
        .environment(\.locale, NativeLanguage.locale)
        .background(AppLockAnchor())
        .environmentObject(AppLock.shared)
    }

    @ViewBuilder private var content: some View {
        Group {
            if let server = model.selected {
                ZStack {
                    ServerWebView(server: server, pool: model.webViews)
                        .id(server.id)
                        .ignoresSafeArea(edges: .bottom)
                    if model.pageState[server.id] != .ready {
                        ConnectingView(server: server, state: model.pageState[server.id] ?? .loading)
                            .transition(.opacity)
                    }
                }
                .safeAreaInset(edge: .top, spacing: 0) {
                    if model.pageState[server.id] == .ready && !model.serversWithHomeSwitcher.contains(server.id) {
                        HStack {
                            Spacer(minLength: 0)
                            Button { model.showingServers = true } label: {
                                HStack(spacing: 5) {
                                    Image(systemName: "square.stack.3d.up")
                                    Text(server.label).lineLimit(1)
                                    Image(systemName: "chevron.down").font(.caption2)
                                }
                                .font(.caption.weight(.semibold))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(.quaternary, in: Capsule())
                                .frame(minHeight: 44)
                                .contentShape(Rectangle())
                            }
                            .accessibilityLabel(tr("Servers, current server: {server}", ["server": server.label]))
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 16)
                        .background(canvas(of: server))
                    }
                }
                .animation(.easeOut(duration: 0.35), value: model.pageState[server.id])
                .background(canvas(of: server).ignoresSafeArea())
                // Status-bar text follows a page fixed to light or dark; nil
                // keeps the device setting, which a System page follows itself.
                .preferredColorScheme(model.pageAppearance[server.id]?.scheme)
            } else {
                WelcomeView()
            }
        }
    }

    private func canvas(of server: Server) -> Color {
        model.pageAppearance[server.id].map { Color(uiColor: $0.canvas) } ?? Color("CanvasColor")
    }
}

/// A server's live connection, as a dot and as words for VoiceOver.
struct StatusDot: View {
    let status: EventStream.Status?

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 8, height: 8)
            .accessibilityHidden(true)
    }

    private var color: Color {
        switch status {
        case .live: return Color("LiveColor")
        case .connecting, .none: return Color.secondary.opacity(0.5)
        case .offline: return Color("WarnColor")
        case .signedOut: return Color.secondary.opacity(0.5)
        }
    }

    static func describe(_ status: EventStream.Status?) -> String {
        switch status {
        case .live: return tr("Connected")
        case .connecting, .none: return tr("Connecting")
        case .offline: return tr("Offline")
        case .signedOut: return tr("Not signed in")
        }
    }
}
