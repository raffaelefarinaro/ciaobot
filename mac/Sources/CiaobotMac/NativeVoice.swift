import AVFoundation

@MainActor
final class NativeVoice: NSObject, AVSpeechSynthesizerDelegate {
    enum Recognition {
        case partial(String), final(String), error(String)
    }
    typealias RecognitionCallback = @MainActor (Recognition) -> Void
    typealias Listen = @MainActor (String, @escaping RecognitionCallback) -> VoiceRecording

    private let emit: ([String: String]) -> Void
    private let listen: Listen
    private var recording: VoiceRecording?
    private var finishing = false
    private var id: String?
    private var generation = 0
    private var utterance: AVSpeechUtterance?
    private var synthesizer: AVSpeechSynthesizer?
    private var silence: Task<Void, Never>?

    init(emit: @escaping ([String: String]) -> Void, listen: @escaping Listen = { AppleRecording(language: $0, result: $1) }) {
        self.emit = emit
        self.listen = listen
    }

    func reset() {
        generation += 1
        id = nil
        silence?.cancel()
        silence = nil
        recording?.cancel()
        recording = nil
        finishing = false
        utterance = nil
        synthesizer?.stopSpeaking(at: .immediate)
        synthesizer = nil
    }

    func receive(_ body: Any, activated: Bool) {
        guard let payload = body as? [String: Any],
              let op = payload["op"] as? String,
              let id = payload["id"] as? String, !id.isEmpty, id.utf8.count <= 128 else { return }
        switch op {
        case "finish", "cancel", "stop":
            guard self.id == id, Set(payload.keys).isSubset(of: ["op", "id", "language"]) else { return }
            if op == "finish" { finish() }
            else if op == "cancel" ? recording != nil : utterance != nil { reset() }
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
                guard Set(payload.keys).isSubset(of: ["op", "id", "language", "text", "rate"]),
                      let text = payload["text"] as? String, !text.isEmpty, text.utf8.count <= 32_768,
                      let rate = (payload["rate"] ?? 1) as? NSNumber,
                      CFGetTypeID(rate) != CFBooleanGetTypeID(), rate.floatValue.isFinite else {
                    emit(["id": id, "type": "error", "text": "Invalid speech request."])
                    return
                }
                reset()
                self.id = id
                speak(text, language: language, rate: rate.floatValue)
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

    private func receive(_ result: Recognition) {
        guard let id else { return }
        switch result {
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

    private func speak(_ text: String, language: String, rate: Float) {
        let tag = language == "auto" ? AVSpeechSynthesisVoice.currentLanguageCode() : language
        guard let voice = AVSpeechSynthesisVoice(language: tag), voice.identifier.hasPrefix("com.apple.") else {
            receive(.error("No Apple voice is available for this language."))
            return
        }
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = voice
        utterance.rate = min(AVSpeechUtteranceMaximumSpeechRate,
                             max(AVSpeechUtteranceMinimumSpeechRate, AVSpeechUtteranceDefaultSpeechRate * rate))
        self.utterance = utterance
        let synthesizer = AVSpeechSynthesizer()
        self.synthesizer = synthesizer
        synthesizer.delegate = self
        synthesizer.speak(utterance)
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        let token = ObjectIdentifier(utterance)
        Task { @MainActor [weak self] in
            guard let self, let current = self.utterance, ObjectIdentifier(current) == token, let id = self.id else { return }
            self.reset()
            self.emit(["id": id, "type": "end"])
        }
    }
}
