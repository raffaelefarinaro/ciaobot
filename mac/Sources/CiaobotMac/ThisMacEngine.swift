import AppKit
import Combine

/// The bundled engine's lifetime on This Mac, apart from the server the window
/// shows. This Mac is one server among the others: the window can move to
/// another server while this engine keeps serving chats and schedules in the
/// background. Only an explicit Stop on the Servers page (or quitting the app)
/// stops it. The persisted choice is `EngineModeStoring.thisMacEnabled`.
@MainActor
final class ThisMacEngine {
    let supervisor: EngineSupervisor
    private let takeover: EngineTakeover?
    private let store: EngineModeStoring
    /// arm64 with a usable bundled engine: the predicate the connection screen
    /// and the tray use to offer This Mac at all.
    let canRun: Bool
    private let blockers: RestartBlockersFetching
    private let confirm: @MainActor (EngineQuitDialog) -> Bool
    private var settledSubscription: AnyCancellable?

    init(
        supervisor: EngineSupervisor,
        takeover: EngineTakeover?,
        store: EngineModeStoring,
        canRun: Bool,
        blockers: RestartBlockersFetching = RestartBlockersProbe(),
        confirm: (@MainActor (EngineQuitDialog) -> Bool)? = nil
    ) {
        self.supervisor = supervisor
        self.takeover = takeover
        self.store = store
        self.canRun = canRun
        self.blockers = blockers
        self.confirm = confirm ?? { dialog in
            EngineLifecycle.presentConfirmation(
                title: dialog.title, body: dialog.body,
                confirm: EngineLifecycle.stopConfirmButton, cancel: EngineLifecycle.stopCancelButton
            )
        }
        // A takeover that settles on a deliberate verdict about the old install
        // (or a rollback after the bundled engine failed) leaves the engine off
        // on purpose, wherever the window is: the next launch does not start it
        // again behind the user's back. Start or Use Ciaobot on This Mac turns
        // it back on.
        settledSubscription = takeover?.$settled.compactMap { $0 }.sink { [weak self] settled in
            guard EngineTakeover.savesExternalChoice(settled.outcome) else { return }
            self?.store.thisMacEnabled = false
        }
    }

    /// Whether the engine should run, for the window's current `mode`.
    func isEnabled(mode: EngineMode) -> Bool {
        EngineLifecycle.thisMacEnabled(saved: store.thisMacEnabled, mode: mode)
    }

    /// The launch's start: local mode always, another server only while This
    /// Mac is enabled and the engine can run here. It records nothing.
    func startAtLaunch(mode: EngineMode) {
        guard EngineLifecycle.startsEngineAtLaunch(mode: mode, enabled: isEnabled(mode: mode), canRun: canRun) else { return }
        launch()
    }

    /// **Start Ciaobot on This Mac**: enables This Mac and starts the engine.
    /// A stopped, failed or port-blocked engine only; anything else is already
    /// on its way.
    func start() {
        switch supervisor.state {
        case .stopped, .failed, .portInUse: break
        case .starting, .running, .stopping: return
        }
        store.thisMacEnabled = true
        launch()
    }

    /// The 1.x takeover (S7) runs first and starts the engine itself when it
    /// settles on "no takeover" or "done"; without one the supervisor starts.
    private func launch() {
        if let takeover {
            takeover.startLocal()
        } else {
            supervisor.start()
        }
    }

    /// **Stop Ciaobot on This Mac…**: asks first (with the quit dialog's
    /// blocker line), then stops. A starting engine has no origin yet, so it
    /// asks without a count.
    func requestStop() {
        guard ThisMacEngineRow.actions(state: supervisor.state, current: false).contains(.stop) else { return }
        let decide: (Int?) -> Void = { [weak self] count in
            MainActor.assumeIsolated {
                guard let self else { return }
                let message = EngineLifecycle.stopMessage(blockers: count)
                guard self.confirm(EngineQuitDialog(title: message.title, body: message.body)) else { return }
                self.stop()
            }
        }
        if case .running = supervisor.state, let identity = supervisor.runningTLSIdentity {
            blockers.activeChats(of: identity, completion: decide)
        } else {
            decide(nil)
        }
    }

    /// A confirmed Stop: This Mac stays off (across launches) until Start, a
    /// takeover still in flight is cancelled (one that applied rolls back), and
    /// the engine drains with the quit grace.
    func stop() {
        switch supervisor.state {
        case .starting, .running: break
        default: return
        }
        store.thisMacEnabled = false
        takeover?.cancel()
        supervisor.stop(grace: EngineLifecycle.quitGrace) {}
    }
}
