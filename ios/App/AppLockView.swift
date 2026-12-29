import SwiftUI

struct AppLockAnchor: UIViewRepresentable {
    final class Anchor: UIView {
        override func didMoveToWindow() {
            super.didMoveToWindow()
            if let scene = window?.windowScene { AppLockCover.shared.install(in: scene) }
        }
    }

    func makeUIView(context: Context) -> Anchor { Anchor() }
    func updateUIView(_ view: Anchor, context: Context) {}
}

/// The app has one scene. Keep the cover above UIKit presentations, including
/// the server switcher, and install it synchronously before the switcher snapshot.
@MainActor
final class AppLockCover: NSObject {
    static let shared = AppLockCover()
    private let lock = AppLock.shared
    private var cover: UIWindow?
    private weak var previousKey: UIWindow?

    func install(in scene: UIWindowScene) {
        guard cover?.windowScene !== scene else { return }
        NotificationCenter.default.removeObserver(self)
        let window = UIWindow(windowScene: scene)
        window.windowLevel = .alert + 1
        window.backgroundColor = .systemBackground
        window.rootViewController = UIHostingController(rootView: AppLockView(lock: lock))
        cover = window
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(resign), name: UIScene.willDeactivateNotification, object: scene)
        center.addObserver(self, selector: #selector(background), name: UIScene.didEnterBackgroundNotification, object: scene)
        center.addObserver(self, selector: #selector(activate), name: UIScene.didActivateNotification, object: scene)
        if scene.activationState == .foregroundActive { activate() }
        else { resign() }
    }

    @objc private func resign() {
        lock.resignActive()
        refresh()
    }

    @objc private func background() {
        lock.enterBackground()
        refresh()
    }

    @objc private func activate() {
        let prompt = lock.activate()
        refresh()
        if prompt { Task { await unlock() } }
    }

    func unlock() async {
        guard lock.active else { return }
        await lock.unlock()
        refresh()
    }

    private func refresh() {
        guard let cover else { return }
        if !lock.allowsActions {
            if cover.isHidden {
                previousKey = cover.windowScene?.keyWindow
                previousKey?.endEditing(true)
                previousKey?.accessibilityElementsHidden = true
                cover.makeKeyAndVisible()
            }
        } else if !cover.isHidden {
            cover.isHidden = true
            previousKey?.accessibilityElementsHidden = false
            previousKey?.makeKey()
            previousKey = nil
        }
    }
}

private struct AppLockView: View {
    @ObservedObject var lock: AppLock

    var body: some View {
        VStack(spacing: 20) {
            Image(systemName: "lock.fill").font(.largeTitle).accessibilityHidden(true)
            Text("Ciaobot").font(.title.bold())
            if lock.locked {
                Button(tr("Unlock Ciaobot")) { Task { await AppLockCover.shared.unlock() } }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.large)
                    .disabled(lock.authenticating)
                if let failure = lock.failure {
                    Text(failure).multilineTextAlignment(.center)
                }
            }
        }
        .padding()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color("CanvasColor").ignoresSafeArea())
    }
}

struct AppLockSettings: View {
    @EnvironmentObject private var lock: AppLock
    @EnvironmentObject private var model: AppModel
    @State private var biometricServers: [Server] = []

    var body: some View {
        Form {
            Section {
                Toggle(tr("App lock"), isOn: Binding(get: { lock.enabled }, set: { value in
                    Task { await lock.setEnabled(value) }
                }))
                .disabled(lock.authenticating)
                if lock.enabled {
                    Picker(tr("Lock after"), selection: Binding(get: { lock.timeout }, set: lock.setTimeout)) {
                        ForEach(AppLock.Timeout.allCases, id: \.self) { timeout in
                            Text(timeout == .immediately ? tr("Immediately") :
                                Duration.seconds(timeout.rawValue).formatted(.units(allowed: [.minutes])))
                                .tag(timeout)
                        }
                    }
                }
                if !lock.locked, let failure = lock.failure { Text(failure).foregroundStyle(.secondary) }
            } footer: {
                Text(tr("Unlock Ciaobot with biometrics or your device passcode. The timer starts when you leave the app."))
            }
            if !biometricServers.isEmpty {
                Section(tr("Biometric sign-in")) {
                    ForEach(biometricServers) { server in
                        LabeledContent {
                            Button(tr("Disable"), role: .destructive) {
                                BiometricLogin.disable(server)
                                reload()
                            }
                            .buttonStyle(.borderless)
                        } label: {
                            Text(server.label)
                            Text(server.origin.description)
                        }
                    }
                }
            }
        }
        .navigationTitle(tr("App security"))
        .onAppear { reload() }
    }

    private func reload() {
        biometricServers = model.servers.filter { BiometricLogin.enabled($0) }
    }
}
