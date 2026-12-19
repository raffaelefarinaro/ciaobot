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
                            .accessibilityLabel("Servers, current server: \(server.label)")
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 16)
                        .background(Color("CanvasColor"))
                    }
                }
                .animation(.easeOut(duration: 0.35), value: model.pageState[server.id])
                .background(Color("CanvasColor").ignoresSafeArea())
            } else {
                WelcomeView()
            }
        }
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
        case .live: return "Connected"
        case .connecting, .none: return "Connecting"
        case .offline: return "Offline"
        case .signedOut: return "Not signed in"
        }
    }
}
