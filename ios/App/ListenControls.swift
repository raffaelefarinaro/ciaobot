import MediaPlayer

/// The system command center is shared by every server and outlives each reading.
@MainActor
final class ListenControls {
    enum Action: Sendable { case play, pause, toggle, stop }
    static let shared = ListenControls()
    private var targets: [(MPRemoteCommand, Any)] = []
    private var owner: UUID?
    private weak var bridge: VoiceBridge?

    func start(_ reading: UUID, bridge: VoiceBridge) {
        if let owner { clear(owner) }
        owner = reading
        self.bridge = bridge
        let center = MPRemoteCommandCenter.shared()
        register(center.playCommand, .play, reading)
        register(center.pauseCommand, .pause, reading)
        register(center.togglePlayPauseCommand, .toggle, reading)
        register(center.stopCommand, .stop, reading)
        update(reading, paused: false)
    }

    private func register(_ command: MPRemoteCommand, _ action: Action, _ reading: UUID) {
        command.isEnabled = true
        targets.append((command, command.addTarget(handler: Self.handler(action, reading))))
    }

    private nonisolated static func handler(_ action: Action, _ reading: UUID)
        -> @Sendable (MPRemoteCommandEvent) -> MPRemoteCommandHandlerStatus {
        { _ in
            Task { @MainActor in shared.send(action, reading: reading) }
            return .success
        }
    }

    func send(_ action: Action, reading: UUID) {
        guard owner == reading else { return }
        bridge?.remoteControl(action)
    }

    func update(_ reading: UUID, paused: Bool) {
        guard owner == reading else { return }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = [
            MPMediaItemPropertyTitle: "Ciaobot",
            MPNowPlayingInfoPropertyPlaybackRate: paused ? 0.0 : 1.0
        ]
    }

    func clear(_ reading: UUID) {
        guard owner == reading else { return }
        owner = nil
        bridge = nil
        for (command, target) in targets { command.removeTarget(target) }
        targets.removeAll()
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    }
}
