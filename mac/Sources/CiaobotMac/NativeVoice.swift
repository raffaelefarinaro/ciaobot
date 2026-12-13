import AVFoundation
import OSLog

@MainActor
final class NativeVoice {
    private static let log = Logger(subsystem: "app.ciaobot.voice", category: "overlap")
    enum Recognition {
        case partial(String, VoiceTranscript.Hypothesis? = nil), final(String, VoiceTranscript.Hypothesis? = nil)
        case error(String), level(Float, Double), limit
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
    private var pendingMonitor: Bool?
    private var conversation: (language: String, reply: String)?
    private var gate: BargeIn?
    private var promoted = false
    private var promotedEcho: VoiceEcho?
    private var monitorGeneration = 0
    private var retry: Task<Void, Never>?
    private var retries = 0
    private var silence: Task<Void, Never>?
    private var transcript = VoiceTranscript()
    private var monitoredPhrase: VoiceTranscript.Hypothesis?
    private var lastPartial: ContinuousClock.Instant?
    private var lastActivity: ContinuousClock.Instant?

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
        transcript = VoiceTranscript()
        monitoredPhrase = nil
        lastPartial = nil
        lastActivity = nil
        recording?.cancel()
        recording = nil
        finishing = false
        promoted = false
        promotedEcho = nil
        stopPlayback()
    }

    private func stopPlayback() {
        retry?.cancel()
        retry = nil
        retries = 0
        pendingMonitor = nil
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
            } else if pendingMonitor != nil {
                pendingMonitor = enabled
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
                    emit(["id": id, "type": "error", "reason": "activation",
                          "text": "Select the microphone to start dictation."])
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
                let output = payload["output"] as? String ?? "phonon"
                guard ["apple", "phonon"].contains(output),
                      Set(payload.keys).isSubset(of: ["op", "id", "language", "text", "rate", "monitor", "output"]),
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
                speak(text, language: language, rate: rate.floatValue, monitor: monitored == true, output: output)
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
        Self.log.notice("Confirmed voice interruption")
        promotedEcho = gate?.echo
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
                    receive(.partial(text, monitoredPhrase))
                }
            case .partial(let text, let phrase), .final(let text, let phrase):
                monitoredPhrase = phrase
                guard let confirmed = gate?.confirm(text) else {
                    if case .final = result { restartMonitor(afterError: false) }
                    return
                }
                promote(confirmed, id: id)
            case .error:
                restartMonitor(afterError: true)
                return
            }
        }
        switch result {
        case .limit:
            finish()
        case .level(let level, _):
            guard !finishing else { return }
            if level >= 0.24, lastPartial != nil { lastActivity = .now }
            emit(["id": id, "type": "level", "mic": String(level)])
        case .partial(let raw, let phrase):
            let text = accumulate(raw, phrase)
            emit(["id": id, "type": "partial", "text": text])
            guard !finishing, !text.isEmpty else { return }
            lastPartial = .now
            lastActivity = lastPartial
            if silence == nil { scheduleFinish() }
        case .final(let raw, let phrase):
            let text = accumulate(raw, phrase)
            reset()
            emit(["id": id, "type": "final", "text": text])
        case .error(let text):
            reset()
            emit(["id": id, "type": "error", "text": text])
        }
    }

    private func accumulate(_ raw: String, _ phrase: VoiceTranscript.Hypothesis?) -> String {
        let clean = promotedEcho?.transcript(raw) ?? raw
        guard let phrase else { return clean }
        return transcript.update(phrase, text: clean)
    }

    // Recognition can lag behind the speaker. Don't cut off live audio, but
    // don't let a noisy room hold the turn open indefinitely either.
    private func scheduleFinish() {
        guard let lastPartial, let lastActivity else { return }
        let deadline = min(lastActivity + .milliseconds(2500), lastPartial + .seconds(6))
        if deadline <= .now { finish(); return }
        silence = Task { [weak self] in
            do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
            guard !Task.isCancelled else { return }
            self?.scheduleFinish()
        }
    }

    // A recognizer can finish early on an echo or a short sound. Its task
    // is terminal, but the rest of the reply must still be interruptible.
    private func restartMonitor(afterError: Bool) {
        monitor(false)
        guard retries < 3 else {
            Self.log.error("Speech monitor retry limit reached")
            return
        }
        retries += 1
        Self.log.info("Rearming speech monitor, attempt \(self.retries), error: \(afterError)")
        if !afterError {
            monitor(true)
            return
        }
        let delay = 200 * retries
        retry = Task { [weak self, generation, monitorGeneration] in
            do { try await Task.sleep(for: .milliseconds(delay)) } catch { return }
            guard let self, self.generation == generation, self.monitorGeneration == monitorGeneration else { return }
            self.monitor(true)
        }
    }

    private func monitor(_ enabled: Bool) {
        retry?.cancel()
        retry = nil
        guard let playback, let conversation, enabled != (recording != nil) else { return }
        monitorGeneration += 1
        if enabled {
            gate = BargeIn(reply: conversation.reply)
            recording = playback.monitor(language: conversation.language) { [weak self, generation, monitorGeneration] result in
                guard let self, self.generation == generation, self.monitorGeneration == monitorGeneration else { return }
                self.receive(result)
            }
            if recording == nil { restartMonitor(afterError: true) }
            else { Self.log.info("Reply speech monitor started") }
        } else {
            gate = nil
            recording?.cancel()
            recording = nil
            if let id { emit(["id": id, "type": "level", "mic": "0"]) }
        }
    }

    private func speak(_ text: String, language: String, rate: Float, monitor: Bool, output: String) {
        let player = makePlayback()
        playback = player
        pendingMonitor = monitor
        player.start(text, language: language, rate: rate, output: output) { [weak self, generation] event in
            guard let self, self.generation == generation, self.playback != nil, let id = self.id else { return }
            switch event {
            case .loading:
                self.emit(["id": id, "type": "loading", "text": "Preparing Phonon · Toby…"])
            case .fallback:
                self.emit(["id": id, "type": "fallback", "text": "Phonon unavailable. Using Apple speech."])
            case .ready:
                // Start input only once we have audio, never during model download.
                let enabled = self.pendingMonitor == true
                self.pendingMonitor = nil
                if enabled { self.monitor(true) }
                self.emit(["id": id, "type": "ready"])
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
