import AVFoundation
import Speech
import WebKit

extension ServerOrigin {
    func allowsVoice(mainFrame: Bool, scheme: String, host: String, port: Int) -> Bool {
        let standard = isSecure ? 443 : 80
        return mainFrame && scheme == self.scheme && host.lowercased() == self.host
            && (port == 0 ? standard : port) == (self.port ?? standard)
    }
}

enum DictationPhase {
    typealias Instant = ContinuousClock.Instant
    case authorizing
    case recording(started: Instant, silence: Instant? = nil)
    case finalizing(until: Instant)

    var deadline: Instant? {
        switch self {
        case .authorizing: return nil
        case .recording(let start, let silence):
            let limit = start + .seconds(60)
            return min(silence ?? limit, limit)
        case .finalizing(let until): return until
        }
    }

    mutating func partial(_ text: String, at now: Instant) -> Instant? {
        guard case .recording(let start, _) = self, !text.isEmpty else { return nil }
        self = .recording(started: start, silence: now + .milliseconds(1600))
        return deadline
    }

    enum FinishAction { case completeEmpty, endAudio, waitForResult }

    mutating func finish(at now: Instant) -> FinishAction {
        switch self {
        case .authorizing: return .completeEmpty
        case .recording:
            self = .finalizing(until: now + .seconds(8))
            return .endAudio
        case .finalizing: return .waitForResult
        }
    }
}

/// A pooled page can outlive its time on screen. Bind each operation to both
/// its document and a native token, even if a later page reuses the same JS id.
@MainActor
final class VoiceBridge: NSObject, WKScriptMessageHandler, AVSpeechSynthesizerDelegate {
    private let server: Server
    private weak var view: WKWebView?
    private var location: URL?
    private var id: String?
    private var token = UUID()
    private var dictation: DictationPhase?
    private var timer: Task<Void, Never>?
    private var restoreAudioSession: (() -> Void)?
    private var engine: AVAudioEngine?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var recognition: SFSpeechRecognitionTask?
    private var speaker: AVSpeechSynthesizer?
    private var utterance: AVSpeechUtterance?

    init(server: Server) {
        self.server = server
        super.init()
        NotificationCenter.default.addObserver(self, selector: #selector(interrupted),
            name: AVAudioSession.interruptionNotification, object: nil)
    }

    @objc private func interrupted(_ notification: Notification) {
        guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              AVAudioSession.InterruptionType(rawValue: raw) == .began else { return }
        stop()
    }

    private func visible(_ page: WKWebView) -> Bool {
        let model = AppModel.shared
        return model.selected?.id == server.id && model.selected?.origin == server.origin
            && model.webViews.loadedView(for: server.id) === page
            && model.pageState[server.id] == .ready
            && !model.showingAddServer && !model.showingServers && !page.isLoading
            && page.window?.windowScene?.activationState != .background && page.window != nil
            && page.url.map(server.origin.matches) == true
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let frame = message.frameInfo
        let origin = frame.securityOrigin
        guard server.origin.allowsVoice(mainFrame: frame.isMainFrame, scheme: origin.protocol,
                                        host: origin.host, port: origin.port),
              let page = message.webView, visible(page),
              let body = message.body as? [String: Any],
              let key = body["id"] as? String, !key.isEmpty,
              let op = body["op"] as? String else { return }
        switch op {
        case "finish" where key == id:
            finish()
        case "cancel" where key == id && speaker == nil, "stop" where key == id && speaker != nil:
            stop()
        case "listen", "speak":
            guard page.window?.windowScene?.activationState == .foregroundActive else { return }
            stop()
            id = key
            view = page
            location = page.url
            let language = body["language"] as? String ?? "auto"
            if op == "listen" {
                dictation = .authorizing
                Task { [weak self, token] in await self?.listen(language, token: token) }
            } else {
                speak(body["text"] as? String ?? "", language: language, rate: body["rate"] as? Float)
            }
        default: break
        }
    }

    func locationChanged(to url: URL?) {
        if id != nil && location != url { stop() }
    }

    private func emit(_ type: String, text: String? = nil) {
        guard let id, let view, let location, view.url == location else { return }
        var detail = ["id": id, "type": type]
        detail["text"] = text
        view.callAsyncJavaScript("""
            if (location.href === expected) window.dispatchEvent(new CustomEvent('ciao-voice', {detail}));
            """, arguments: ["expected": location.absoluteString, "detail": detail],
            in: nil, in: .page, completionHandler: nil)
    }

    func stop() {
        guard id != nil else { return }
        complete(speaker == nil ? "error" : "end")
    }

    private func complete(_ type: String, text: String? = nil) {
        emit(type, text: text)
        id = nil
        timer?.cancel()
        timer = nil
        dictation = nil
        token = UUID()
        endAudio()
        recognition?.cancel()
        recognition = nil
        utterance = nil
        speaker?.stopSpeaking(at: .immediate)
        speaker = nil
    }

    private func finish() {
        switch dictation?.finish(at: .now) {
        case .completeEmpty: complete("final", text: "")
        case .endAudio:
            endAudio()
            scheduleDeadline()
        case .waitForResult, nil: break
        }
    }

    // One timer covers the recording cap, silence and the final-result wait.
    private func scheduleDeadline() {
        timer?.cancel()
        guard let deadline = dictation?.deadline else { return }
        timer = Task { [weak self, token] in
            do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
            guard !Task.isCancelled, let self, self.token == token,
                  self.dictation?.deadline == deadline else { return }
            switch self.dictation {
            case .recording: self.finish()
            case .finalizing: self.complete("error", text: "Dictation timed out.")
            case .authorizing, nil: break
            }
        }
    }

    private func endAudio() {
        engine?.stop()
        engine?.inputNode.removeTap(onBus: 0)
        self.engine = nil
        request?.endAudio()
        request = nil
        restoreAudioSession?()
        restoreAudioSession = nil
    }

    static func dictationRequest() -> SFSpeechAudioBufferRecognitionRequest {
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        return request
    }

    // AVAudioEngine invokes the tap on its audio thread, outside the main actor.
    private nonisolated static func installTap(_ input: AVAudioInputNode, format: AVAudioFormat,
                                               request: SFSpeechAudioBufferRecognitionRequest) {
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            request.append(buffer)
        }
    }

    private func listen(_ language: String, token: UUID) async {
        guard self.token == token else { return }
        let locale = language == "auto" ? Locale.current : Locale(identifier: language)
        guard let recognizer = SFSpeechRecognizer(locale: locale), recognizer.supportsOnDeviceRecognition else {
            complete("error", text: "On-device dictation is unavailable for this language.")
            return
        }
        let status = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
        }
        guard self.token == token else { return }
        guard status == .authorized else { complete("error", text: "Allow speech recognition in Settings."); return }
        let allowed = await AVAudioApplication.requestRecordPermission()
        guard self.token == token else { return }
        guard allowed else { complete("error", text: "Allow microphone access in Settings."); return }
        guard let view, visible(view), location == view.url, recognizer.supportsOnDeviceRecognition else {
            stop()
            return
        }

        let session = AVAudioSession.sharedInstance()
        do {
            let category = session.category
            let mode = session.mode
            let options = session.categoryOptions
            try session.setCategory(.record, mode: .measurement)
            // Deactivation alone leaves the app in a record-only category.
            restoreAudioSession = {
                try? session.setActive(false, options: .notifyOthersOnDeactivation)
                try? session.setCategory(category, mode: mode, options: options)
            }
            try session.setActive(true)
            let engine = AVAudioEngine()
            let input = engine.inputNode
            let format = input.outputFormat(forBus: 0)
            guard format.sampleRate > 0, format.channelCount > 0 else {
                complete("error", text: "No microphone available.")
                return
            }
            let request = Self.dictationRequest()
            Self.installTap(input, format: format, request: request)
            self.engine = engine
            self.request = request
            recognition = recognizer.recognitionTask(with: request) { [weak self] result, error in
                DispatchQueue.main.async {
                    guard let self, self.token == token else { return }
                    if let result, result.isFinal {
                        self.complete("final", text: result.bestTranscription.formattedString)
                    } else if error != nil {
                        self.complete("error", text: "On-device dictation failed.")
                    } else if let result {
                        let text = result.bestTranscription.formattedString
                        self.emit("partial", text: text)
                        if self.dictation?.partial(text, at: .now) != nil {
                            self.scheduleDeadline()
                        }
                    }
                }
            }
            try engine.start()
            dictation = .recording(started: .now)
            scheduleDeadline()
        } catch {
            complete("error", text: "Could not start the microphone.")
        }
    }

    private func speak(_ text: String, language: String, rate: Float?) {
        guard !text.isEmpty else { complete("end"); return }
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = AVSpeechSynthesisVoice(language: language == "auto" ? nil : language)
        let speed = AVSpeechUtteranceDefaultSpeechRate * (rate ?? 1)
        utterance.rate = min(AVSpeechUtteranceMaximumSpeechRate, max(AVSpeechUtteranceMinimumSpeechRate, speed))
        let speaker = AVSpeechSynthesizer()
        speaker.usesApplicationAudioSession = false
        speaker.delegate = self
        self.speaker = speaker
        self.utterance = utterance
        speaker.speak(utterance)
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor in if self.utterance === utterance { self.complete("end") } }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        Task { @MainActor in if self.utterance === utterance { self.complete("end") } }
    }
}
