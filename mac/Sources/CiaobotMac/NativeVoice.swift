import AVFoundation
import CiaobotWidgetData
import OSLog

@MainActor
final class NativeVoice {
    private static let log = Logger(subsystem: "app.ciaobot.voice", category: "overlap")
    enum Recognition {
        case partial(String, VoiceTranscript.Hypothesis? = nil), final(String, VoiceTranscript.Hypothesis? = nil)
        case error(String), level(Float, Double), limit, recording
    }
    typealias RecognitionCallback = @MainActor (Recognition) -> Void
    typealias Listen = @MainActor (String, @escaping RecognitionCallback) -> VoiceRecording
    typealias FluidListen = @MainActor (String, @escaping RecognitionCallback) -> VoiceRecording?

    static var busyText: String { tr("Ciaobot is using the microphone in another window.") }
    static var notReadyText: String { tr("Dictation stopped before the microphone was ready. Please try again.") }
    private let emit: ([String: String]) -> Void
    /// Asked once a valid `listen` or `speak` is about to start, with its
    /// activation; false refuses it (another web view holds the voice).
    var admit: @MainActor (_ activated: Bool) -> Bool = { _ in true }
    private let listen: Listen
    private let fluid: FluidListen
    private var recording: VoiceRecording?
    private var continuous = false
    private var dictationLanguage: String?
    private var backgroundReading = false
    private var paused = false
    // Retained across playback and request resets, until the page leaves
    // voice mode or the bridge discards this NativeVoice.
    private(set) var manualConversation = false
    func leaveConversation() { manualConversation = false }
    private var preparing = false
    private(set) var emittingConversationFinal = false
    private var finishing = false
    private var id: String?
    private var generation = 0
    private let makePlayback: @MainActor () -> VoicePlayback
    private var playback: VoicePlayback?
    private var standaloneReading = false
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
         fluid: @escaping FluidListen = { PendingDictation.make(language: $0, result: $1) },
         playback: @escaping @MainActor () -> VoicePlayback = { ApplePlayback() }) {
        FluidSpeech.prewarm()
        self.emit = emit
        self.listen = listen
        self.fluid = fluid
        makePlayback = playback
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
        continuous = false
        dictationLanguage = nil
        backgroundReading = false
        paused = false
        preparing = false
        finishing = false
        promoted = false
        promotedEcho = nil
        stopPlayback()
    }

    /// A paused draft still belongs to this view even with the mic released.
    var isLive: Bool { recording != nil || playback != nil || promoted || backgroundDictating }

    var backgroundID: String? { backgroundDictating || backgroundReading ? id : nil }
    var backgroundDictating: Bool { dictationLanguage != nil }
    var backgroundPaused: Bool { backgroundID != nil && paused }
    var backgroundCanPause: Bool { backgroundID != nil && !preparing && !finishing }

    func revealReading() {
        guard backgroundReading, let id = backgroundID else { return }
        emit(["id": id, "type": "revealReading"])
    }

    func backgroundToggle() {
        guard let id = backgroundID, backgroundCanPause else { return }
        setPaused(!paused, id: id, activated: true, notify: true)
    }

    func backgroundStop() {
        guard let id = backgroundID else { return }
        if backgroundDictating {
            guard !finishing || paused else { return }
            let request = generation
            emit(["id": id, "type": "finishDraft"])
            if generation == request { finish() }
        } else {
            reset()
            emit(["id": id, "type": "stopped"])
        }
    }

    /// Ends a live capture or playback for a native reason (another web view
    /// took the microphone, the New Chat panel closed) and tells the page with
    /// one `error` for its request, so it leaves the listening state and keeps
    /// what it already heard. Idle: nothing is emitted.
    func yield(_ text: String) {
        let live = isLive ? id : nil
        reset()
        if let live { emit(["id": live, "type": "error", "text": text]) }
    }

    private func stopPlayback() {
        retry?.cancel()
        retry = nil
        retries = 0
        pendingMonitor = nil
        standaloneReading = false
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

    func receive(_ body: Any, activated: Bool, mayStart: (() -> Bool)? = nil) {
        guard let payload = body as? [String: Any],
              let op = payload["op"] as? String,
              let id = payload["id"] as? String, !id.isEmpty, id.utf8.count <= 128 else { return }
        switch op {
        case "pause", "resume":
            guard payload.count == 2, self.id == id else { return }
            setPaused(op == "pause", id: id, activated: activated, notify: false)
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
            } else if op == "cancel" ? (recording != nil || backgroundDictating) : (playback != nil || promoted) {
                reset()
            }
        case "listen", "speak":
            guard let language = payload["language"] as? String,
                  language.range(of: #"^(auto|[a-z]{2,3}(-[A-Za-z]{2,4}){0,2})$"#, options: .regularExpression) != nil else {
                emit(["id": id, "type": "error", "text": tr("Unsupported language.")])
                return
            }
            if op == "listen" {
                guard Set(payload.keys).isSubset(of: ["op", "id", "language", "continuous", "manual"]),
                      let manual = Self.boolean(payload["manual"] ?? false),
                      let dictation = Self.boolean(payload["continuous"] ?? false),
                      !manual || !dictation else { return }
                // Both wait for Finish and use the selected local recognizer.
                // Neither grants automatic microphone access after the final.
                let continuous = manual || dictation
                guard activated else {
                    emit(["id": id, "type": "error", "reason": "activation",
                          "text": tr("Select the microphone to start dictation.")])
                    return
                }
                guard admit(true) else { return }
                reset()
                self.id = id
                self.continuous = continuous
                dictationLanguage = dictation ? language : nil
                manualConversation = manual
                startRecording(language, id: id, mayStart: mayStart)
            } else {
                let monitored = Self.boolean(payload["monitor"])
                let output = payload["output"] as? String ?? "phonon"
                guard ["apple", "phonon"].contains(output),
                      Set(payload.keys).isSubset(of: ["op", "id", "language", "text", "rate", "monitor",
                                                      "output", "phrases", "background", "previousId"]),
                      payload["monitor"] == nil || monitored != nil,
                      let background = Self.boolean(payload["background"] ?? false),
                      monitored == nil || payload["background"] == nil,
                      payload["previousId"] == nil || (background && payload["previousId"] is String),
                      let text = payload["text"] as? String, !text.isEmpty, text.utf8.count <= 32_768,
                      monitored == nil || payload["phrases"] == nil,
                      let speech = SpeechPlan(text: text, phrases: payload["phrases"]),
                      let rate = (payload["rate"] ?? 1) as? NSNumber,
                      CFGetTypeID(rate) != CFBooleanGetTypeID(), rate.floatValue.isFinite else {
                    emit(["id": id, "type": "error", "text": tr("Invalid speech request.")])
                    return
                }
                guard admit(activated) else {
                    emit(["id": id, "type": "error", "reason": "busy", "text": Self.busyText])
                    return
                }
                reset()
                self.id = id
                standaloneReading = monitored == nil
                backgroundReading = background
                if monitored != nil && activated { conversation = (language, text) }
                speak(speech, language: language, rate: rate.floatValue, monitor: monitored == true, output: output)
            }
        default: break
        }
    }

    private func startRecording(_ language: String, id: String, mayStart: (() -> Bool)? = nil) {
        let callback: RecognitionCallback = { [weak self, generation] result in
            guard let self, self.generation == generation else { return }
            self.receive(result)
        }
        // Select before opening input: only Apple asks for Speech Recognition.
        if continuous { recording = fluid(language, callback) }
        if recording == nil { recording = listen(language, callback) }
        recording?.mayStart = mayStart
        if continuous {
            preparing = true
            emit(["id": id, "type": "preparing"])
        }
    }

    private func setPaused(_ value: Bool, id: String, activated: Bool, notify: Bool) {
        guard value != paused else { return }
        if standaloneReading {
            paused = value
            playback?.setPaused(value)
            if notify, self.id == id { emit(["id": id, "type": value ? "paused" : "resumed"]) }
        } else if let language = dictationLanguage {
            if value {
                guard backgroundCanPause, let recording else { return }
                // finish() releases the tap immediately. Wait for the decoder
                // before allowing a fresh recording with its own timebase.
                paused = true
                finishing = true
                recording.finish()
            } else {
                // The paused request still owns the voice. Resume requires a
                // new gesture but must not admit a replacement request.
                guard backgroundCanPause, activated else { return }
                paused = false
                startRecording(language, id: id)
                emit(["id": id, "type": "resumed"])
            }
        }
    }

    private func finish() {
        if backgroundDictating && paused {
            // A pending segment final now completes the entire draft.
            paused = false
            if !finishing {
                finishing = true
                receive(.final(""))
            }
            return
        }
        guard let recording, !finishing else { return }
        guard !preparing else {
            receive(.error(Self.notReadyText))
            return
        }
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
        guard let id else { return }
        if playback != nil {
            switch result {
            case .recording: return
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
        case .recording:
            guard preparing else { return }
            preparing = false
            emit(["id": id, "type": "recording"])
        case .limit:
            if !continuous { finish() }
        case .level(let level, _):
            guard !finishing else { return }
            if level >= VoiceMeter.speechLevel { renewSilence(resetIdle: false) }
            emit(["id": id, "type": "level", "mic": String(level)])
        case .partial(let raw, let phrase):
            let text = accumulate(raw, phrase)
            guard !continuous else { return }
            emit(["id": id, "type": "partial", "text": text])
            guard !finishing, !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  !currentText.isEmpty else { return }
            renewSilence(resetIdle: true)
        case .final(let raw, let phrase):
            let previous = currentText
            let text = accumulate(raw, phrase)
            // Apple ended its task, not our turn. A new task's timestamps
            // start at zero and must never revise the preceding task.
            if paused || (!finishing && (continuous || !text.isEmpty)), let recording {
                let changed = currentText != previous
                completedText = text
                currentText = ""
                transcript = VoiceTranscript()
                promotedEcho = nil
                if paused {
                    generation += 1
                    self.recording = nil
                    recording.cancel()
                    finishing = false
                    // The page and overlay can now offer Resume.
                    emit(["id": id, "type": "paused"])
                    return
                }
                recording.rearm(after: phrase?.end)
                if changed && !continuous {
                    emit(["id": id, "type": "partial", "text": text])
                    renewSilence(resetIdle: true)
                }
                return
            }
            // Capture mode belongs to the accepted request, not the last
            // message from the page. reset() clears it before delivery.
            let conversational = !continuous
            reset()
            emittingConversationFinal = conversational
            defer { emittingConversationFinal = false }
            emit(["id": id, "type": "final", "text": text])
        case .error(let text):
            // Ending a replacement request in silence can yield no speech
            // instead of a final. Keep the last usable transcription.
            let keepDraft = backgroundDictating && (paused || !completedText.isEmpty || (finishing && !currentText.isEmpty))
            if keepDraft || (finishing && !completedText.isEmpty) {
                let needsStop = backgroundDictating && !finishing
                finishing = true
                if needsStop { emit(["id": id, "type": "finishDraft"]) }
                receive(.final(""))
                return
            }
            reset()
            emit(["id": id, "type": "error", "text": text])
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
        guard !continuous else { return }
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

    private func speak(_ speech: SpeechPlan, language: String, rate: Float, monitor: Bool, output: String) {
        let player = makePlayback()
        playback = player
        pendingMonitor = monitor
        player.start(speech, language: language, rate: rate, output: output) { [weak self, generation] event in
            guard let self, self.generation == generation, self.playback != nil, let id = self.id else { return }
            switch event {
            case .loading:
                // English on purpose: the page recognises this text and translates it.
                self.emit(["id": id, "type": "loading", "text": "Preparing Phonon…"])
            case .fallback:
                self.emit(["id": id, "type": "fallback", "text": tr("Phonon unavailable. Using Apple speech.")])
            case .ready:
                // Start input only once we have audio, never during model download.
                let enabled = self.pendingMonitor == true
                self.pendingMonitor = nil
                if enabled { self.monitor(true) }
                self.emit(["id": id, "type": "ready"])
            case .phrase(let index):
                self.emit(["id": id, "type": "phrase", "text": String(index)])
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
