import AVFoundation

@MainActor
final class NativeVoice {
    enum Recognition {
        case partial(String), final(String), error(String), level(Float, Double), limit
    }
    typealias RecognitionCallback = @MainActor (Recognition) -> Void
    typealias Listen = @MainActor (String, @escaping RecognitionCallback) -> VoiceRecording

    private let emit: ([String: String]) -> Void
    private let listen: Listen
    private var recording: VoiceRecording?
    private var finishing = false
    private var id: String?
    private var generation = 0
    private let makePlayback: @MainActor () -> VoicePlayback
    private var playback: VoicePlayback?
    private var conversation: (language: String, reply: String)?
    private var gate: BargeIn?
    private var promoted = false
    private var monitorGeneration = 0
    private var silence: Task<Void, Never>?

    init(emit: @escaping ([String: String]) -> Void,
         listen: @escaping Listen = { AppleRecording(language: $0, result: $1) },
         playback: @escaping @MainActor () -> VoicePlayback = { ApplePlayback() }) {
        self.emit = emit
        self.listen = listen
        makePlayback = playback
    }

    func reset() {
        generation += 1
        id = nil
        silence?.cancel()
        silence = nil
        recording?.cancel()
        recording = nil
        finishing = false
        promoted = false
        stopPlayback()
    }

    private func stopPlayback() {
        conversation = nil
        gate = nil
        let current = playback
        playback = nil
        current?.stop()
    }

    private static func boolean(_ value: Any?) -> Bool? {
        guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
        return number.boolValue
    }

    func receive(_ body: Any, activated: Bool) {
        guard let payload = body as? [String: Any],
              let op = payload["op"] as? String,
              let id = payload["id"] as? String, !id.isEmpty, id.utf8.count <= 128 else { return }
        switch op {
        case "monitor":
            guard self.id == id, payload.count == 3, let enabled = Self.boolean(payload["enabled"]),
                  !enabled || activated else { return }
            if promoted && !enabled {
                reset()
                emit(["id": id, "type": "end"])
            } else { monitor(enabled) }
        case "finish", "cancel", "stop":
            guard self.id == id, Set(payload.keys).isSubset(of: ["op", "id", "language"]) else { return }
            if op == "finish" {
                if playback == nil { finish() }
            } else if op == "cancel" ? recording != nil : (playback != nil || promoted) { reset() }
        case "listen", "speak":
            guard let language = payload["language"] as? String,
                  language.range(of: #"^(auto|[a-z]{2,3}(-[A-Za-z]{2,4}){0,2})$"#, options: .regularExpression) != nil else {
                emit(["id": id, "type": "error", "text": "Unsupported language."])
                return
            }
            if op == "listen" {
                guard payload.count == 3 else { return }
                guard activated else {
                    emit(["id": id, "type": "error", "text": "Select the microphone to start dictation."])
                    return
                }
                reset()
                self.id = id
                recording = listen(language) { [weak self, generation] result in
                    guard let self, self.generation == generation else { return }
                    self.receive(result)
                }
            } else {
                let monitored = Self.boolean(payload["monitor"])
                guard Set(payload.keys).isSubset(of: ["op", "id", "language", "text", "rate", "monitor"]),
                      payload["monitor"] == nil || monitored != nil,
                      let text = payload["text"] as? String, !text.isEmpty, text.utf8.count <= 32_768,
                      let rate = (payload["rate"] ?? 1) as? NSNumber,
                      CFGetTypeID(rate) != CFBooleanGetTypeID(), rate.floatValue.isFinite else {
                    emit(["id": id, "type": "error", "text": "Invalid speech request."])
                    return
                }
                reset()
                self.id = id
                if monitored != nil && activated { conversation = (language, text) }
                speak(text, language: language, rate: rate.floatValue, monitor: monitored == true)
            }
        default: break
        }
    }

    private func finish() {
        guard let recording, !finishing else { return }
        finishing = true
        silence?.cancel()
        recording.finish()
    }

    private func promote(_ text: String, id: String) {
        // Keep the very same request and tap, including the first words.
        stopPlayback()
        promoted = true
        emit(["id": id, "type": "interrupt", "text": text])
    }

    private func receive(_ result: Recognition) {
        guard let id else { return }
        if playback != nil {
            switch result {
            case .limit:
                // A long reply can outlast the recognition request.
                monitor(false)
                monitor(true)
                return
            case .level(let level, let seconds):
                if let text = gate?.sample(level: level, seconds: seconds) {
                    promote(text, id: id)
                    receive(.partial(text))
                }
            case .partial(let text), .final(let text):
                guard let confirmed = gate?.confirm(text) else {
                    if case .final = result { monitor(false) }
                    return
                }
                promote(confirmed, id: id)
            case .error:
                monitor(false)
                return
            }
        }
        switch result {
        case .limit:
            finish()
        case .level(let level, _):
            if !finishing { emit(["id": id, "type": "level", "mic": String(level)]) }
        case .partial(let text):
            emit(["id": id, "type": "partial", "text": text])
            guard !finishing, !text.isEmpty else { return }
            // The audio-buffer recognizer may wait for endAudio indefinitely.
            silence?.cancel()
            silence = Task { [weak self] in
                do { try await Task.sleep(for: .milliseconds(1600)) } catch { return }
                self?.finish()
            }
        case .final(let text):
            reset()
            emit(["id": id, "type": "final", "text": text])
        case .error(let text):
            reset()
            emit(["id": id, "type": "error", "text": text])
        }
    }

    private func monitor(_ enabled: Bool) {
        guard let playback, let conversation, enabled != (recording != nil) else { return }
        monitorGeneration += 1
        if enabled {
            gate = BargeIn(reply: conversation.reply)
            recording = playback.monitor(language: conversation.language) { [weak self, generation, monitorGeneration] result in
                guard let self, self.generation == generation, self.monitorGeneration == monitorGeneration else { return }
                self.receive(result)
            }
        } else {
            gate = nil
            recording?.cancel()
            recording = nil
            if let id { emit(["id": id, "type": "level", "mic": "0"]) }
        }
    }

    private func speak(_ text: String, language: String, rate: Float, monitor: Bool) {
        let player = makePlayback()
        playback = player
        if monitor { self.monitor(true) }
        player.start(text, language: language, rate: rate) { [weak self, generation] event in
            guard let self, self.generation == generation, self.playback != nil, let id = self.id else { return }
            switch event {
            case .level(let value):
                self.emit(["id": id, "type": "level", "output": String(value)])
            case .end:
                self.reset()
                self.emit(["id": id, "type": "end"])
            case .error(let message):
                self.reset()
                self.emit(["id": id, "type": "error", "text": message])
            }
        }
    }
}
