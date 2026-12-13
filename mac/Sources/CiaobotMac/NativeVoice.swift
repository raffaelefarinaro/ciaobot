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
    private let fluidAvailable: () -> Bool
    private let transcribe: (VoiceSamples, [String]) async throws -> String
    private var useFluid = false
    private var aliases: [String: String] = [:]
    private var vocabulary: [String] = []
    private var decoding: Task<Void, Never>?
    private var decodeTimeout: Task<Void, Never>?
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
    private var completedText = ""
    private var currentText = ""
    private var monitoredPhrase: VoiceTranscript.Hypothesis?
    private var idleLimit: ContinuousClock.Instant?
    private var silenceDeadline: ContinuousClock.Instant?
    private var pendingProgress: Task<Void, Never>?

    init(emit: @escaping ([String: String]) -> Void,
         listen: @escaping Listen = { AppleRecording(language: $0, result: $1) },
         playback: @escaping @MainActor () -> VoicePlayback = { ApplePlayback() },
         fluidAvailable: @escaping () -> Bool = FluidSpeech.available,
         transcribe: @escaping (VoiceSamples, [String]) async throws -> String = {
             try await FluidSpeech.shared.transcribe($0, vocabulary: $1)
         }) {
        self.emit = emit
        self.listen = listen
        makePlayback = playback
        self.fluidAvailable = fluidAvailable
        self.transcribe = transcribe
    }

    func reset() {
        generation += 1
        id = nil
        clearSilence()
        transcript = VoiceTranscript()
        completedText = ""
        currentText = ""
        monitoredPhrase = nil
        recording?.cancel()
        recording = nil
        useFluid = false
        aliases = [:]
        vocabulary = []
        decoding?.cancel()
        decoding = nil
        decodeTimeout?.cancel()
        decodeTimeout = nil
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
        case "extend":
            guard payload.count == 2, self.id == id, recording != nil, playback == nil,
                  !finishing, silenceDeadline != nil else { return }
            renewSilence(resetIdle: true, immediate: true)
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
                guard Set(payload.keys).isSubset(of: ["op", "id", "language", "recognizer", "aliases", "vocabulary"]),
                      let recognizer = (payload["recognizer"] ?? "apple") as? String,
                      payload["vocabulary"] == nil || recognizer == "fluid",
                      let vocabulary = (payload["vocabulary"] ?? []) as? [String],
                      vocabulary.count <= 128, vocabulary.allSatisfy({ !$0.isEmpty && $0.count <= 100 }),
                      payload["aliases"] == nil || recognizer == "fluid",
                      let aliases = (payload["aliases"] ?? [:]) as? [String: String],
                      aliases.count <= 64, aliases.allSatisfy({ key, value in
                          !key.isEmpty && !value.isEmpty && key.count <= 100 && value.count <= 100
                      }),
                      ["apple", "fluid"].contains(recognizer) else { return }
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
                if recognizer == "fluid" {
                    if !FluidSpeech.supports(language) {
                        emit(["id": id, "type": "fallback",
                              "text": "Fluid Speech Pro doesn’t support this language. Using Apple dictation."])
                    } else if fluidAvailable() {
                        useFluid = true
                        self.aliases = aliases
                        // The auxiliary 110M keyword spotter is English-only.
                        if language == "auto" || language == "en" || language.hasPrefix("en-") {
                            self.vocabulary = vocabulary
                        }
                        recording?.audio.startCapture()
                    } else {
                        emit(["id": id, "type": "fallback",
                              "text": "Fluid Speech Pro model unavailable. Using Apple dictation."])
                    }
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
        clearSilence()
        recording.finish()
    }

    private func clearSilence() {
        silence?.cancel()
        silence = nil
        pendingProgress?.cancel()
        pendingProgress = nil
        if let id, silenceDeadline != nil {
            emit(["id": id, "type": "silence", "text": "0"])
        }
        silenceDeadline = nil
        idleLimit = nil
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
        guard let id, decoding == nil else { return }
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
                    emit(["id": id, "type": "level", "mic": String(level)])
                    return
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
            if level >= VoiceMeter.speechLevel { renewSilence(resetIdle: false) }
            emit(["id": id, "type": "level", "mic": String(level)])
        case .partial(let raw, let phrase):
            let text = accumulate(raw, phrase)
            emit(["id": id, "type": "partial", "text": text])
            guard !finishing, !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  !currentText.isEmpty else { return }
            renewSilence(resetIdle: true)
        case .final(let raw, let phrase):
            let previous = currentText
            let text = accumulate(raw, phrase)
            // Apple ended its task, not our turn. A new task's timestamps
            // start at zero and must never revise the preceding task.
            if !finishing, !text.isEmpty, let recording {
                let changed = currentText != previous
                completedText = text
                currentText = ""
                transcript = VoiceTranscript()
                promotedEcho = nil
                recording.rearm(after: phrase?.end)
                if changed {
                    emit(["id": id, "type": "partial", "text": text])
                    renewSilence(resetIdle: true)
                }
                return
            }
            complete(id: id, fallback: ["id": id, "type": "final", "text": text])
        case .error(let text):
            // Ending a replacement request in silence can yield no speech
            // instead of a final. Keep the last usable transcription.
            if finishing, !completedText.isEmpty {
                receive(.final(""))
                return
            }
            // An unconfirmed partial is a recoverable draft, not permission to
            // send it if the second recognizer also fails.
            complete(id: id, fallback: ["id": id, "type": "error", "text": text])
        }
    }

    private func complete(id: String, fallback: [String: String]) {
        guard useFluid, let recording else {
            reset()
            emit(fallback)
            return
        }
        // Apple may have failed before finish. Stop the tap and drain it before
        // taking the snapshot. Keep the operation cancellable during inference.
        finishing = true
        clearSilence()
        recording.cancel()
        guard let audio = recording.audio.takeCapture(), !audio.samples.isEmpty else {
            finishFluid(nil, fallback: fallback)
            return
        }
        emit(["id": id, "type": "loading", "text": "Transcribing with Fluid Speech Pro…"])
        decoding = Task { [weak self, generation, transcribe, aliases, vocabulary] in
            let raw = try? await transcribe(audio, vocabulary).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !Task.isCancelled else { return }
            var text: String?
            if let raw, !raw.isEmpty {
                text = await VoiceTextProcessor.process(raw, aliases: aliases)
            }
            guard let self, generation == self.generation else { return }
            self.finishFluid(text, fallback: fallback)
        }
        decodeTimeout = Task { [weak self, generation] in
            do { try await Task.sleep(for: .seconds(15)) } catch { return }
            guard let self, generation == self.generation else { return }
            self.finishFluid(nil, fallback: fallback)
        }
    }

    private func finishFluid(_ result: String?, fallback: [String: String]) {
        guard let id else { return }
        reset()
        if let text = result {
            emit(text.isEmpty ? ["id": id, "type": "cleared"] : ["id": id, "type": "final", "text": text])
        } else {
            if fallback["type"] == "final" {
                emit(["id": id, "type": "fallback", "text": "Fluid Speech Pro failed. Using Apple dictation."])
            }
            emit(fallback)
        }
    }

    private func accumulate(_ raw: String, _ phrase: VoiceTranscript.Hypothesis?) -> String {
        let clean = (promotedEcho?.transcript(raw) ?? raw).trimmingCharacters(in: .whitespacesAndNewlines)
        if !clean.isEmpty {
            currentText = phrase.map { transcript.update($0, text: clean) } ?? clean
        }
        return [completedText, currentText].filter { !$0.isEmpty }.joined(separator: " ")
    }

    // Recognition can lag behind the speaker. Don't cut off live audio, but
    // don't let a noisy room hold the turn open indefinitely either.
    private func renewSilence(resetIdle: Bool, immediate: Bool = false) {
        let now = ContinuousClock.now
        if resetIdle { idleLimit = now + .seconds(6) }
        guard let idleLimit else { return }
        // Match iOS: 350 ms of quiet before the dock shows its three-second countdown.
        let deadline = min(now + .milliseconds(3350), idleLimit)
        guard deadline != silenceDeadline else { return }
        silenceDeadline = deadline
        if silence == nil || immediate {
            pendingProgress?.cancel()
            reportSilence(at: now)
            if silence == nil { scheduleFinish() }
        } else if pendingProgress == nil {
            // Flush the latest deadline even if this is the last audio sample.
            pendingProgress = Task { [weak self] in
                do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
                guard !Task.isCancelled else { return }
                self?.reportSilence(at: .now)
            }
        }
    }

    private func reportSilence(at now: ContinuousClock.Instant) {
        pendingProgress = nil
        guard let id, let silenceDeadline, silenceDeadline > now else { return }
        let remaining = (silenceDeadline - now).components
        let ms = remaining.seconds * 1000 + remaining.attoseconds / 1_000_000_000_000_000
        emit(["id": id, "type": "silence", "text": String(max(1, ms))])
    }

    private func scheduleFinish() {
        guard let deadline = silenceDeadline else { return }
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
