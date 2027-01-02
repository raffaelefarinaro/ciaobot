import AVFoundation
import CiaobotWidgetData

@MainActor
final class NativeVoice {
    enum Recognition {
        case partial(String, VoiceTranscript.Hypothesis? = nil), final(String, VoiceTranscript.Hypothesis? = nil)
        case error(String), level(Float, Double), recording
    }
    typealias RecognitionCallback = @MainActor (Recognition) -> Void
    typealias Listen = @MainActor (String, @escaping RecognitionCallback) -> VoiceRecording
    typealias FluidListen = @MainActor (String, @escaping RecognitionCallback) -> VoiceRecording?
    typealias MakeEndpoint = @MainActor (@escaping @MainActor @Sendable (VoiceEndpoint.Event) -> Void) -> VoiceEndpoint?

    static var busyText: String { tr("Ciaobot is using the microphone in another window.") }
    static var notReadyText: String { tr("Dictation stopped before the microphone was ready. Please try again.") }
    private let emit: ([String: String]) -> Void
    /// Asked once a valid `listen` or `speak` is about to start, with its
    /// activation; false refuses it (another web view holds the voice).
    var admit: @MainActor (_ activated: Bool) -> Bool = { _ in true }
    private let listen: Listen
    private let fluid: FluidListen
    private let makeEndpoint: MakeEndpoint
    private var recording: VoiceRecording?
    private var dictationLanguage: String?
    private var backgroundReading = false
    private var paused = false
    // Retained across playback and request resets, until the page leaves
    // voice mode or the bridge discards this NativeVoice.
    private(set) var manualConversation = false
    func leaveConversation() { manualConversation = false }
    private var preparing = false
    private var finishing = false
    private var id: String?
    private var generation = 0
    private let makePlayback: @MainActor () -> VoicePlayback
    private var playback: VoicePlayback?
    private var standaloneReading = false
    private var transcript = VoiceTranscript()
    private var completedText = ""
    private var currentText = ""

    init(emit: @escaping ([String: String]) -> Void,
         listen: @escaping Listen = { AppleRecording(language: $0, result: $1) },
         fluid: @escaping FluidListen = { PendingDictation.make(language: $0, result: $1) },
         makeEndpoint: @escaping MakeEndpoint = { VoiceEndpointAssets.available ? VoiceEndpoint(onChange: $0) : nil },
         playback: @escaping @MainActor () -> VoicePlayback = { ApplePlayback() }) {
        FluidSpeech.prewarm()
        self.emit = emit
        self.listen = listen
        self.fluid = fluid
        self.makeEndpoint = makeEndpoint
        makePlayback = playback
    }

    func reset() {
        generation += 1
        id = nil
        transcript = VoiceTranscript()
        completedText = ""
        currentText = ""
        stopEndpoint()
        recording?.cancel()
        recording = nil
        dictationLanguage = nil
        backgroundReading = false
        paused = false
        preparing = false
        finishing = false
        stopPlayback()
    }

    /// A paused draft still belongs to this view even with the mic released.
    var isLive: Bool { recording != nil || playback != nil || backgroundDictating }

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
        standaloneReading = false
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
        case "finish", "cancel", "stop":
            guard self.id == id, Set(payload.keys).isSubset(of: ["op", "id", "language"]) else { return }
            if op == "finish" {
                if playback == nil { finish() }
            } else if op == "cancel" ? (recording != nil || backgroundDictating) : (playback != nil) {
                reset()
            }
        case "listen", "speak":
            guard let language = payload["language"] as? String,
                  language.range(of: #"^(auto|[a-z]{2,3}(-[A-Za-z]{2,4}){0,2})$"#, options: .regularExpression) != nil else {
                emit(["id": id, "type": "error", "text": tr("Unsupported language.")])
                return
            }
            if op == "listen" {
                guard Set(payload.keys).isSubset(of: ["op", "id", "language", "continuous", "manual", "autoSend"]),
                      let manual = Self.boolean(payload["manual"] ?? false),
                      let dictation = Self.boolean(payload["continuous"] ?? false),
                      payload["autoSend"] == nil || (manual && Self.boolean(payload["autoSend"]) == true),
                      manual != dictation else { return }
                guard activated else {
                    emit(["id": id, "type": "error", "reason": "activation",
                          "text": tr("Select the microphone to start dictation.")])
                    return
                }
                guard admit(true) else { return }
                reset()
                self.id = id
                dictationLanguage = dictation ? language : nil
                manualConversation = manual
                startRecording(language, id: id, autoSend: payload["autoSend"] != nil, mayStart: mayStart)
            } else {
                let output = payload["output"] as? String ?? "phonon"
                guard ["apple", "phonon"].contains(output),
                      Set(payload.keys).isSubset(of: ["op", "id", "language", "text", "rate",
                                                      "output", "phrases", "background", "previousId"]),
                      let background = Self.boolean(payload["background"] ?? false),
                      payload["previousId"] == nil || (background && payload["previousId"] is String),
                      let text = payload["text"] as? String, !text.isEmpty, text.utf8.count <= 32_768,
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
                standaloneReading = true
                backgroundReading = background
                speak(speech, language: language, rate: rate.floatValue, output: output)
            }
        default: break
        }
    }

    private func stopEndpoint() {
        recording?.endpoint?.cancel()
        recording?.endpoint = nil
    }

    private func startRecording(_ language: String, id: String, autoSend: Bool = false, mayStart: (() -> Bool)? = nil) {
        let callback: RecognitionCallback = { [weak self, generation] result in
            guard let self, self.generation == generation else { return }
            self.receive(result)
        }
        // Select before opening input: only Apple asks for Speech Recognition.
        recording = fluid(language, callback)
        if recording == nil { recording = listen(language, callback) }
        recording?.mayStart = mayStart
        if autoSend {
            recording?.endpoint = makeEndpoint { [weak self, generation] event in
                guard let self, self.generation == generation, !self.preparing || event == .endpointFailed,
                      self.recording?.endpoint != nil else { return }
                if event == .endpointFailed { self.stopEndpoint() }
                self.emit(["id": id, "type": event.rawValue])
            }
        }
        preparing = true
        emit(["id": id, "type": "preparing"])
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
        stopEndpoint()
        recording.finish()
    }

    private func receive(_ result: Recognition) {
        guard let id else { return }
        switch result {
        case .recording:
            guard preparing else { return }
            preparing = false
            emit(["id": id, "type": "recording"])
        case .level(let level, _):
            guard !finishing else { return }
            emit(["id": id, "type": "level", "mic": String(level)])
        case .partial(let raw, let phrase):
            let text = accumulate(raw, phrase)
            if recording?.endpoint != nil { emit(["id": id, "type": "hypothesis", "text": text]) }
        case .final(let raw, let phrase):
            let text = accumulate(raw, phrase)
            // Apple ended its task, not our turn. A new task's timestamps
            // start at zero and must never revise the preceding task.
            if paused || !finishing, let recording {
                completedText = text
                currentText = ""
                transcript = VoiceTranscript()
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
                if recording.endpoint != nil { emit(["id": id, "type": "hypothesis", "text": text]) }
                return
            }
            // Capture mode belongs to the accepted request, not the last
            // message from the page. reset() clears it before delivery.
            reset()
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
        let clean = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if !clean.isEmpty {
            currentText = phrase.map { transcript.update($0, text: clean) } ?? clean
        }
        return [completedText, currentText].filter { !$0.isEmpty }.joined(separator: " ")
    }

    private func speak(_ speech: SpeechPlan, language: String, rate: Float, output: String) {
        let player = makePlayback()
        playback = player
        player.start(speech, language: language, rate: rate, output: output) { [weak self, generation] event in
            guard let self, self.generation == generation, self.playback != nil, let id = self.id else { return }
            switch event {
            case .loading:
                // English on purpose: the page recognises this text and translates it.
                self.emit(["id": id, "type": "loading", "text": "Preparing Phonon…"])
            case .fallback:
                self.emit(["id": id, "type": "fallback", "text": tr("Phonon unavailable. Using Apple speech.")])
            case .ready:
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
