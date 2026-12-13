import AVFoundation
import Accelerate
import Speech
import WebKit

enum PhononPlayback {
    enum Result { case finish, fallback, cancelled }

    static func supports(language: String) -> Bool {
        PhononSpeech.supports(language: language)
    }

    static func rate(output: String?, speed: Float, supported: @autoclosure () -> Bool) -> Float? {
        guard (output ?? "phonon") == "phonon", supported() else { return nil }
        return min(2, max(0.5, speed))
    }

    @MainActor
    static func stream(
        render: (@escaping @MainActor (AVAudioPCMBuffer) -> Void) async throws -> Void,
        receive: @escaping @MainActor (AVAudioPCMBuffer) -> Void
    ) async -> Result {
        var started = false
        do {
            try Task.checkCancellation()
            try await render { buffer in
                guard !Task.isCancelled, buffer.frameLength > 0 else { return }
                started = true
                receive(buffer)
            }
        } catch {
            // After any audio, drain the queue rather than repeating the answer.
        }
        if Task.isCancelled { return .cancelled }
        return started ? .finish : .fallback
    }
}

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
    case recording(started: Instant, text: String = "", changed: Instant? = nil, activity: Instant? = nil)
    case finalizing(until: Instant)

    var deadline: Instant? {
        switch self {
        case .authorizing: return nil
        case .recording(let start, _, let changed, let activity):
            let limit = start + .seconds(60)
            guard let changed else { return limit }
            // The dock filters out 350 ms of brief pauses before showing its three-second countdown.
            let silence = (activity ?? changed) + .milliseconds(3350)
            return min(silence, changed + .seconds(6), limit)
        case .finalizing(let until): return until
        }
    }

    mutating func partial(_ text: String, at now: Instant) -> Instant? {
        guard case .recording(let start, let previous, _, _) = self,
              text != previous, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        self = .recording(started: start, text: text, changed: now)
        return deadline
    }

    mutating func extend(at now: Instant) -> Bool {
        guard case .recording(let start, let text, .some, _) = self,
              let deadline, now < deadline else { return false }
        self = .recording(started: start, text: text, changed: now)
        return true
    }

    mutating func sample(level: Float, at now: Instant) {
        guard level >= VoiceMeter.speechLevel, case .recording(let start, let text, let changed?, _) = self else { return }
        self = .recording(started: start, text: text, changed: changed, activity: now)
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

/// Segment timestamps restart at zero on each new Apple recognition task.
struct DictationWords {
    enum Action: Equatable { case rearm(String), finish(String), failure }
    private var committed = ""
    private var current = VoiceTranscript()
    private(set) var text = ""

    mutating func update(_ hypothesis: VoiceTranscript.Hypothesis, text override: String? = nil) -> String {
        let phrase = current.update(hypothesis, text: override)
        text = [committed, phrase].filter { !$0.isEmpty }.joined(separator: " ")
        return text
    }

    mutating func terminal(final: Bool, phase: DictationPhase?, at now: ContinuousClock.Instant) -> Action {
        if final, case .recording = phase, let deadline = phase?.deadline, now < deadline {
            committed = text
            current = VoiceTranscript()
            return .rearm(text)
        }
        // A silent replacement task can return "no speech" after endAudio.
        return final || !committed.isEmpty ? .finish(text) : .failure
    }
}

/// Keep the tap live across task boundaries. A final can arrive *after* the
/// next word has started; replay recent whole buffers beyond its last segment.
final class DictationInput {
    private let lock = NSLock()
    private var send: (AVAudioPCMBuffer) -> Void
    private var elapsed = 0.0
    private var tail: [(start: Double, buffer: AVAudioPCMBuffer)] = []

    private var capture: VoiceSamples?
    private let keepTail: Bool

    init(capture: Bool = false, keepTail: Bool = true, send: @escaping (AVAudioPCMBuffer) -> Void) {
        self.send = send
        self.keepTail = keepTail
        self.capture = capture ? VoiceSamples() : nil
    }

    func takeCapture() -> VoiceSamples? {
        lock.withLock {
            defer { capture = nil }
            return capture
        }
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        lock.withLock {
            send(buffer)
            // Replayed tail buffers go directly to Apple, never back into capture.
            if capture?.append(buffer) == false { capture = nil }
            guard keepTail else { return }
            if let copy = buffer.copy() as? AVAudioPCMBuffer {
                tail.append((elapsed, copy))
            }
            elapsed += Double(buffer.frameLength) / buffer.format.sampleRate
            tail.removeAll { $0.start < elapsed - 0.8 }
        }
    }

    func replace(after end: Double?, send: @escaping (AVAudioPCMBuffer) -> Void) {
        lock.withLock {
            self.send = send
            elapsed = 0
            if let end, end > 0 {
                for (start, buffer) in tail where start >= end {
                    send(buffer)
                    elapsed += Double(buffer.frameLength) / buffer.format.sampleRate
                }
            }
            tail.removeAll(keepingCapacity: true)
        }
    }
}

struct FluidOptions {
    let requested: Bool
    let aliases: [String: String]
    let vocabulary: [String]

    init?(_ body: [String: Any]) {
        guard Set(body.keys).isSubset(of: ["op", "id", "language", "recognizer", "aliases", "vocabulary"]),
              let recognizer = (body["recognizer"] ?? "apple") as? String,
              ["apple", "fluid"].contains(recognizer),
              recognizer == "fluid" || (body["aliases"] == nil && body["vocabulary"] == nil),
              let aliases = (body["aliases"] ?? [String: String]()) as? [String: String],
              aliases.count <= 64, aliases.allSatisfy({ key, value in
                  !key.isEmpty && !value.isEmpty && key.count <= 100 && value.count <= 100
              }),
              let vocabulary = (body["vocabulary"] ?? [String]()) as? [String],
              vocabulary.count <= 128, vocabulary.allSatisfy({ !$0.isEmpty && $0.count <= 100 })
        else { return nil }
        requested = recognizer == "fluid"
        self.aliases = aliases
        // Only the optional CTC spotter is English-specific.
        let language = body["language"] as? String ?? "auto"
        self.vocabulary = language == "auto" || language == "en" || language.hasPrefix("en-") ? vocabulary : []
    }
}

@MainActor
final class FluidFinal {
    private var decoding: Task<Void, Never>?
    private var deadline: Task<Void, Never>?

    func cancel() {
        decoding?.cancel()
        decoding = nil
        deadline?.cancel()
        deadline = nil
    }

    // nil means failure. An empty processed string deliberately clears the draft.
    @discardableResult
    func start(_ audio: VoiceSamples, aliases: [String: String], vocabulary: [String] = [],
               timeout: Duration = .seconds(15),
               transcribe: @escaping (VoiceSamples, [String]) async throws -> String = {
                   try await FluidSpeech.shared.transcribe($0, vocabulary: $1)
               },
               done: @escaping (String?) -> Void) -> Task<Void, Never> {
        cancel()
        let task = Task { [weak self] in
            guard !Task.isCancelled else { return }
            let raw = try? await transcribe(audio, vocabulary)
            guard !Task.isCancelled else { return }
            var result: String?
            if let text = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
                let finalText = await VoiceTextProcessor.process(text, aliases: aliases)
                result = finalText
            }
            guard !Task.isCancelled else { return }
            self?.deadline?.cancel()
            done(result)
        }
        decoding = task
        deadline = Task { [weak self] in
            do { try await Task.sleep(for: timeout) } catch { return }
            guard !Task.isCancelled else { return }
            self?.decoding?.cancel()
            done(nil)
        }
        return task
    }
}

struct SilenceProgress {
    private var reported: ContinuousClock.Instant?

    mutating func update(_ phase: DictationPhase?, at now: ContinuousClock.Instant) -> String? {
        guard case .recording(_, _, .some, _) = phase, let deadline = phase?.deadline else {
            guard reported != nil else { return nil }
            reported = nil
            return "0"
        }
        guard deadline != reported else { return nil }
        reported = deadline
        let remaining = max(.zero, deadline - now)
        return String(Int(ceil(remaining / .milliseconds(1))))
    }
}

struct PlaybackPhase {
    enum Control: Equatable { case end, monitor(Bool) }
    let speaking: Bool
    let conversational: Bool

    // JS may still consider this playback while `interrupt` crosses WebKit.
    func control(_ op: String, enabled: Bool? = nil) -> Control? {
        switch op {
        case "stop" where speaking || conversational: return .end
        case "monitor" where speaking && conversational: return enabled.map(Control.monitor)
        case "monitor" where conversational && enabled == false: return .end
        default: return nil
        }
    }
}

enum VoiceMeter {
    static let speechLevel: Float = 0.10 // -54 dBFS
    static func level(_ buffer: AVAudioPCMBuffer) -> Float {
        guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return 0 }
        var rms: Float = 0
        vDSP_rmsqv(samples, vDSP_Stride(buffer.stride), &rms, vDSP_Length(buffer.frameLength))
        // Map -60...0 dBFS onto the display range.
        return rms > 0 ? min(1, max(0, 1 + log10(rms) / 3)) : 0
    }
}

@MainActor
final class MonitorRecovery {
    private var attempts = 0
    private var pending: Task<Void, Never>?

    func reset() {
        pending?.cancel()
        pending = nil
        attempts = 0
    }

    @discardableResult
    func restart(failed: Bool, start: @escaping @MainActor () -> Void) -> Task<Void, Never>? {
        pending?.cancel()
        guard attempts < 3 else { return nil }
        attempts += 1
        guard failed else {
            start()
            return nil
        }
        let delay = 200 * attempts
        pending = Task {
            do { try await Task.sleep(for: .milliseconds(delay)) } catch { return }
            guard !Task.isCancelled else { return }
            start()
        }
        return pending
    }
}

/// Count captured audio rather than elapsed time between recognition callbacks.
struct SpeechGate {
    private var echo: VoiceEcho
    private var active = 0.0
    private var span = 0.0
    private var quiet = 0.0
    private var candidate: String?
    private var age = 0.0
    private var discarded = ""
    private var latest = ""

    init(spoken: String) { echo = VoiceEcho(reply: spoken) }

    mutating func sample(level: Float, seconds: Double) {
        age += seconds
        // -54 dBFS on the iOS meter. Only bridge a gap once speech resumes.
        if level >= VoiceMeter.speechLevel {
            if quiet >= 0.35 { discard() }
            span += seconds + (active > 0 ? quiet : 0)
            active += seconds
            quiet = 0
        } else {
            quiet += seconds
            // Allow a late transcript, but don't credit known playback echo.
            if quiet >= 0.65 || (echo.isEcho && quiet >= 0.35) { discard() }
        }
    }

    private mutating func discard() {
        active = 0
        span = 0
        discarded = latest
        candidate = nil
        // The next phrase starts after the discarded recognition history.
        _ = echo.filter("")
    }

    private func phrase(_ text: String) -> String {
        guard !discarded.isEmpty, text.hasPrefix(discarded) else { return text }
        return text.dropFirst(discarded.count).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func transcript(_ text: String) -> String {
        echo.transcript(phrase(text))
    }

    mutating func heard(_ text: String) {
        latest = text
        let phrase = phrase(text)
        let wasEcho = echo.isEcho
        let previous = echo.transcript(phrase)
        candidate = echo.filter(phrase)
        // Start a fresh second at the echo boundary, not on each revision
        // of the same user suffix. An unrelated first word keeps its audio.
        if wasEcho || echo.isEcho || (candidate != nil && candidate != previous) {
            active = 0
            span = 0
        }
        age = 0
    }

    var interruption: String? {
        guard span.nextUp >= 1, active >= 0.6 * span, age <= 1 else { return nil }
        return candidate
    }
}

/// A pooled page can outlive its time on screen. Bind each operation to both
/// its document and a native token, even if a later page reuses the same JS id.
@MainActor
final class VoiceBridge: NSObject, WKScriptMessageHandler {
    static func installCapabilities(in controller: WKUserContentController) {
        guard FluidSpeech.available() else { return }
        var flags = "window.ciaoFluidSpeechPro = true; window.ciaoVoiceTextProcessing = true;"
        #if !DEBUG
        if VoiceBoosting.available() { flags += " window.ciaoVoiceBoosting = true;" }
        #endif
        controller.addUserScript(WKUserScript(source: flags, injectionTime: .atDocumentStart,
                                               forMainFrameOnly: true, in: .page))
    }

    private let server: Server
    private weak var view: WKWebView?
    private var location: URL?
    private var id: String?
    private var token = UUID()
    private var silence = SilenceProgress()
    private var dictation: DictationPhase? {
        didSet {
            if let remaining = silence.update(dictation, at: .now) {
                emit("silence", text: remaining)
            }
        }
    }
    private var timer: Task<Void, Never>?
    private var restoreAudioSession: (() -> Void)?
    private var engine: AVAudioEngine?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var recognition: SFSpeechRecognitionTask?
    private var speaker: AVSpeechSynthesizer?
    private var synthesis: Task<Void, Never>?
    private var pendingMonitor: Bool?
    private let recovery = MonitorRecovery()
    private var player: AVAudioPlayerNode?
    private var queued = 0
    private var rendered = false
    private var language = "auto"
    private var spoken = ""
    private var conversational = false
    private var gate: SpeechGate?
    private var monitoredHypothesis: VoiceTranscript.Hypothesis?
    private var transcript = DictationWords()
    private var inputStream: DictationInput?
    private var fluid: FluidOptions?
    private var captured: VoiceSamples?
    private let decoder = FluidFinal()
    private var recognizer: SFSpeechRecognizer?
    private var preparing: Task<Void, Never>?
    private var analyzer: LiveSpeechAnalyzer?
    private var caption = ""
    private var taskToken = UUID()
    private var captureToken = UUID()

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
        case "monitor" where key == id, "stop" where key == id:
            let phase = PlaybackPhase(speaking: speaker != nil, conversational: conversational)
            switch phase.control(op, enabled: body["enabled"] as? Bool) {
            case .end: complete("end")
            case .monitor(let enabled): monitor(enabled)
            case nil: break
            }
        case "extend" where key == id:
            if dictation?.extend(at: .now) == true { scheduleDeadline() }
        case "finish" where key == id && speaker == nil:
            finish()
        case "cancel" where key == id && speaker == nil:
            stop()
        case "listen", "speak":
            guard page.window?.windowScene?.activationState == .foregroundActive else { return }
            let options = op == "listen" ? FluidOptions(body) : nil
            guard op != "listen" || options != nil else { return }
            stop()
            id = key
            view = page
            location = page.url
            let language = body["language"] as? String ?? "auto"
            if op == "listen" {
                if let options, options.requested {
                    if !FluidSpeech.supports(language) {
                        emit("fallback", text: "Fluid Speech Pro doesn’t support this language. Using Apple dictation.")
                    } else if FluidSpeech.available() {
                        fluid = options
                    } else {
                        emit("fallback", text: "Fluid Speech Pro model unavailable. Using Apple dictation.")
                    }
                }
                dictation = .authorizing
                preparing = Task { [weak self, token] in await self?.listen(language, token: token) }
            } else {
                speak(body["text"] as? String ?? "", language: language, rate: body["rate"] as? Float,
                      monitor: body["monitor"] as? Bool, output: body["output"] as? String)
            }
        default: break
        }
    }

    func locationChanged(to url: URL?) {
        if id != nil && location != url { stop() }
    }

    private func emit(_ type: String, text: String? = nil, mic: Float? = nil, output: Float? = nil) {
        guard let id, let view, let location, view.url == location else { return }
        var detail: [String: Any] = ["id": id, "type": type]
        detail["text"] = text
        detail["mic"] = mic
        detail["output"] = output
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
        dictation = nil
        emit(type, text: text)
        id = nil
        timer?.cancel()
        timer = nil
        token = UUID()
        preparing?.cancel()
        preparing = nil
        decoder.cancel()
        stopPlayback()
        endAudio()
        fluid = nil
        captured = nil
        captureToken = UUID()
        analyzer?.cancel()
        analyzer = nil
        caption = ""
        recognition?.cancel()
        recognition = nil
        gate = nil
        monitoredHypothesis = nil
        transcript = DictationWords()
        conversational = false
    }

    private func stopPlayback() {
        recovery.reset()
        guard speaker != nil else { return }
        synthesis?.cancel()
        synthesis = nil
        pendingMonitor = nil
        speaker?.stopSpeaking(at: .immediate)
        speaker = nil
        if let player {
            player.stop()
            engine?.mainMixerNode.removeTap(onBus: 0)
            self.player = nil
        }
        spoken = ""
        queued = 0
        rendered = false
    }

    private func finish() {
        switch dictation?.finish(at: .now) {
        case .completeEmpty: complete("final", text: "")
        case .endAudio:
            endAudio()
            analyzer?.finish()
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
            guard !Task.isCancelled, let self, self.token == token else { return }
            // Audio can extend the deadline without recreating a timer on every buffer.
            if self.dictation?.deadline != deadline {
                self.scheduleDeadline()
                return
            }
            switch self.dictation {
            case .recording: self.finish()
            case .finalizing:
                let text = self.analyzer == nil ? self.transcript.text : self.caption
                if text.isEmpty { self.finalize("error", text: "Dictation timed out.") }
                else { self.finalize("final", text: text) }
            case .authorizing, nil: break
            }
        }
    }

    private func endAudio() {
        engine?.stop()
        if inputStream != nil { engine?.inputNode.removeTap(onBus: 0) }
        self.engine = nil
        request?.endAudio()
        request = nil
        if let inputStream { captured = inputStream.takeCapture() }
        inputStream = nil
        recognizer = nil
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
    private nonisolated static func installTap(_ node: AVAudioNode,
                                               stream: DictationInput? = nil,
                                               report: @escaping @MainActor (Float, Double) -> Void) {
        node.installTap(onBus: 0, bufferSize: 1024, format: nil) { buffer, _ in
            stream?.append(buffer)
            let level = VoiceMeter.level(buffer)
            let seconds = Double(buffer.frameLength) / buffer.format.sampleRate
            DispatchQueue.main.async { report(level, seconds) }
        }
    }

    private func configureSession(_ category: AVAudioSession.Category, mode: AVAudioSession.Mode) throws {
        let session = AVAudioSession.sharedInstance()
        if restoreAudioSession == nil {
            let old = (session.category, session.mode, session.categoryOptions)
            restoreAudioSession = {
                try? session.setActive(false, options: .notifyOthersOnDeactivation)
                try? session.setCategory(old.0, mode: old.1, options: old.2)
            }
        }
        try session.setCategory(category, mode: mode, options: category == .playAndRecord ? [.defaultToSpeaker] : [])
        try session.setActive(true)
    }

    private func listen(_ language: String, token: UUID) async {
        guard self.token == token else { return }
        let locale = language == "auto" ? Locale.current : Locale(identifier: language)
        let status = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
        }
        guard self.token == token else { return }
        guard status == .authorized else { complete("error", text: "Allow speech recognition in Settings."); return }
        let allowed = await AVAudioApplication.requestRecordPermission()
        guard self.token == token else { return }
        guard allowed else { complete("error", text: "Allow microphone access in Settings."); return }
        let live = await LiveSpeechAnalyzer.start(locale: locale) { [weak self, captureToken] event in
            guard let self, self.captureToken == captureToken else { return }
            switch event {
            case .partial(let text):
                self.caption = text
                self.partial(text)
            case .final(let text): self.finalize("final", text: text)
            case .error: self.finalize("error", text: "On-device dictation failed.")
            }
        }
        guard self.token == token else { live?.cancel(); return }
        analyzer = live
        preparing = nil
        guard let view, visible(view), location == view.url else {
            stop()
            return
        }

        do {
            try configureSession(.record, mode: .measurement)
            let engine = AVAudioEngine()
            self.engine = engine
            let started: Bool
            if let live {
                started = attach(engine, stream: DictationInput(capture: fluid != nil, keepTail: false, send: live.append))
            } else if let recognizer = SFSpeechRecognizer(locale: locale), recognizer.supportsOnDeviceRecognition {
                started = capture(engine, recognizer: recognizer)
            } else {
                complete("error", text: "On-device dictation is unavailable for this language.")
                return
            }
            guard started else {
                complete("error", text: "No microphone available.")
                return
            }
            try engine.start()
            dictation = .recording(started: .now)
            scheduleDeadline()
        } catch {
            complete("error", text: "Could not start the microphone.")
        }
    }

    private func capture(_ engine: AVAudioEngine, recognizer: SFSpeechRecognizer) -> Bool {
        let request = Self.dictationRequest()
        let stream = DictationInput(capture: fluid != nil, send: request.append)
        guard attach(engine, stream: stream) else { return false }
        transcript = DictationWords()
        self.recognizer = recognizer
        self.request = request
        startTask(recognizer, request)
        return true
    }

    private func attach(_ engine: AVAudioEngine, stream: DictationInput) -> Bool {
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { return false }
        inputStream = stream
        Self.installTap(input, stream: stream) { [weak self, captureToken] level, seconds in
            guard let self, self.captureToken == captureToken, self.inputStream != nil else { return }
            self.emit("level", mic: level)
            if self.speaker != nil {
                self.gate?.sample(level: level, seconds: seconds)
                self.checkInterruption()
            } else {
                self.dictation?.sample(level: level, at: .now)
            }
        }
        return true
    }

    private func startTask(_ recognizer: SFSpeechRecognizer, _ request: SFSpeechAudioBufferRecognitionRequest) {
        taskToken = UUID()
        recognition = recognizer.recognitionTask(with: request) { [weak self, captureToken, taskToken] result, error in
            DispatchQueue.main.async {
                guard let self, self.captureToken == captureToken, self.taskToken == taskToken else { return }
                self.recognized(result, failed: error != nil)
            }
        }
    }

    private func recognized(_ result: SFSpeechRecognitionResult?, failed: Bool) {
        if speaker != nil {
            if let result {
                let hypothesis = VoiceTranscript.Hypothesis(result)
                monitoredHypothesis = hypothesis
                gate?.heard(hypothesis.text)
                if checkInterruption() != nil {
                    if result.isFinal || failed { terminal(result) }
                    return
                }
            }
            if failed || result?.isFinal == true { restartMonitor(failed: failed) }
            return
        }
        if let result {
            let hypothesis = VoiceTranscript.Hypothesis(result)
            let text = transcript.update(hypothesis, text: gate?.transcript(hypothesis.text))
            if !result.isFinal && !failed { partial(text) }
        }
        if failed || result?.isFinal == true { terminal(result) }
    }

    private func terminal(_ result: SFSpeechRecognitionResult?) {
        switch transcript.terminal(final: result?.isFinal == true, phase: dictation, at: .now) {
        case .finish(let text): finalize("final", text: text)
        case .failure: finalize("error", text: "On-device dictation failed.")
        case .rearm(let text):
            guard let recognizer, let inputStream else { finalize("final", text: text); return }
            let next = Self.dictationRequest()
            inputStream.replace(after: result.map { VoiceTranscript.Hypothesis($0) }?.end, send: next.append)
            request = next
            gate = nil // The new task has no playback history to strip.
            startTask(recognizer, next)
            partial(text)
        }
    }

    private func finalize(_ appleType: String, text: String) {
        guard let fluid else { complete(appleType, text: text); return }
        // Apple can fail before finish, or deliver callbacks after a timeout.
        timer?.cancel()
        dictation = nil
        captureToken = UUID()
        endAudio()
        analyzer?.cancel()
        analyzer = nil
        recognition?.cancel()
        recognition = nil
        let done: (String?) -> Void = { [weak self, token] result in
            guard let self, self.token == token else { return }
            if let result {
                if result.isEmpty { self.complete("cleared") }
                else { self.complete("final", text: result) }
            } else {
                if appleType == "final" {
                    self.emit("fallback", text: "Fluid Speech Pro failed. Using Apple dictation.")
                }
                self.complete(appleType, text: text)
            }
        }
        guard let audio = captured, !audio.samples.isEmpty else { done(nil); return }
        captured = nil
        emit("loading", text: "Transcribing with Fluid Speech Pro…")
        decoder.start(audio, aliases: fluid.aliases, vocabulary: fluid.vocabulary, done: done)
    }

    private func partial(_ text: String) {
        emit("partial", text: text)
        if dictation?.partial(text, at: .now) != nil { scheduleDeadline() }
    }

    @discardableResult
    private func checkInterruption() -> String? {
        guard let opening = gate?.interruption, let hypothesis = monitoredHypothesis else { return nil }
        let text = transcript.update(hypothesis, text: opening)
        monitoredHypothesis = nil
        // Leave the input tap, recognition task and operation id intact.
        stopPlayback()
        dictation = .recording(started: .now)
        emit("level", output: 0)
        emit("interrupt", text: text)
        partial(text)
        return text
    }

    private func restartMonitor(failed: Bool) {
        stopMonitoring()
        recovery.restart(failed: failed) { [weak self, captureToken] in
            guard let self, self.captureToken == captureToken else { return }
            self.monitor(true, rearming: true)
        }
    }

    private func stopMonitoring() {
        guard let engine, let request else { return }
        captureToken = UUID()
        engine.inputNode.isVoiceProcessingInputMuted = true
        engine.inputNode.removeTap(onBus: 0)
        request.endAudio()
        self.request = nil
        inputStream = nil
        recognizer = nil
        recognition?.cancel()
        recognition = nil
        gate = nil
        monitoredHypothesis = nil
        emit("level", mic: 0)
    }

    private func monitor(_ enabled: Bool, rearming: Bool = false) {
        guard conversational, speaker != nil else { return }
        if !enabled { recovery.reset() }
        if pendingMonitor != nil {
            pendingMonitor = enabled
            return
        }
        if !enabled {
            stopMonitoring()
            return
        }
        guard let engine, request == nil else { return }
        // Only explicit dictation asks for permission. Never prompt during playback.
        let locale = language == "auto" ? Locale.current : Locale(identifier: language)
        guard AVAudioApplication.shared.recordPermission == .granted,
              SFSpeechRecognizer.authorizationStatus() == .authorized,
              let recognizer = SFSpeechRecognizer(locale: locale), recognizer.supportsOnDeviceRecognition,
              let view, visible(view), view.window?.windowScene?.activationState == .foregroundActive else { return }
        // A terminal recognition task doesn't require restarting the player.
        let paused = !rearming && engine.isRunning
        if paused { engine.pause() }
        do {
            if !rearming {
                try configureSession(.playAndRecord, mode: .voiceChat)
                if !engine.inputNode.isVoiceProcessingEnabled {
                    try engine.inputNode.setVoiceProcessingEnabled(true)
                }
            }
            let input = engine.inputNode
            if capture(engine, recognizer: recognizer) {
                input.isVoiceProcessingInputMuted = false
                gate = SpeechGate(spoken: spoken)
            } else {
                input.isVoiceProcessingInputMuted = true
                restartMonitor(failed: true)
            }
            if paused { try engine.start() }
        } catch {
            monitor(false)
            do {
                try configureSession(.playback, mode: .spokenAudio)
                if paused { try engine.start() }
            } catch { complete("end") }
        }
    }

    private func speak(_ text: String, language: String, rate: Float?, monitor: Bool?, output: String?) {
        guard !text.isEmpty else { complete("end"); return }
        let speaker = AVSpeechSynthesizer()
        self.speaker = speaker
        self.language = language
        spoken = text
        engine = AVAudioEngine()
        do { try configureSession(.playback, mode: .spokenAudio) }
        catch { complete("end"); return }
        // Omitted means standalone Listen. Explicit false allows a later unmute.
        conversational = monitor != nil
        if let speed = PhononPlayback.rate(output: output, speed: rate ?? 1,
                                           supported: PhononPlayback.supports(language: language)) {
            pendingMonitor = monitor
            emit("loading", text: "Preparing Phonon · Toby…")
            synthesis = Task { [weak self, token] in
                let result = await PhononPlayback.stream { send in
                    try await PhononSpeech.render(text, onBuffer: send)
                } receive: { [weak self] buffer in
                    guard let self, self.token == token, self.speaker === speaker else { return }
                    if self.player == nil {
                        self.emit("ready")
                        self.resumeMonitor()
                    }
                    self.enqueue(buffer, rate: speed)
                }
                guard let self, self.token == token, self.speaker === speaker else { return }
                self.synthesis = nil
                switch result {
                case .finish: self.enqueue(nil)
                case .fallback:
                    self.emit("fallback", text: "Phonon unavailable. Using Apple voice.")
                    self.resumeMonitor()
                    self.speakApple(rate: rate)
                case .cancelled: break
                }
            }
            return
        }
        if monitor == true { self.monitor(true) }
        speakApple(rate: rate)
    }

    private func resumeMonitor() {
        let enabled = pendingMonitor
        pendingMonitor = nil
        if enabled == true { monitor(true) }
    }

    private func speakApple(rate: Float?) {
        guard let speaker else { return }
        let utterance = AVSpeechUtterance(string: spoken)
        utterance.voice = AVSpeechSynthesisVoice(language: language == "auto" ? nil : language)
        let speed = AVSpeechUtteranceDefaultSpeechRate * (rate ?? 1)
        utterance.rate = min(AVSpeechUtteranceMaximumSpeechRate, max(AVSpeechUtteranceMinimumSpeechRate, speed))
        Self.render(speaker, utterance: utterance) { [weak self, token] buffer in
            guard let self, self.token == token, self.speaker != nil else { return }
            self.enqueue(buffer)
        }
    }

    private nonisolated static func render(_ speaker: AVSpeechSynthesizer, utterance: AVSpeechUtterance,
                                           receive: @escaping @MainActor (AVAudioPCMBuffer?) -> Void) {
        speaker.write(utterance) { buffer in
            DispatchQueue.main.async { receive(buffer as? AVAudioPCMBuffer) }
        }
    }

    // Synthesis runs ahead of the speaker. Meter the rendered mixer and wait for
    // the last buffer to reach the device before handing the turn back to JS.
    private func enqueue(_ buffer: AVAudioPCMBuffer?, rate: Float = 1) {
        guard let engine else { return }
        guard let buffer, buffer.frameLength > 0 else {
            rendered = true
            if queued == 0 { complete("end") }
            return
        }
        if player == nil {
            let node = AVAudioPlayerNode()
            engine.attach(node)
            if rate == 1 {
                engine.connect(node, to: engine.mainMixerNode, format: buffer.format)
            } else {
                let pitch = AVAudioUnitTimePitch()
                pitch.rate = rate
                engine.attach(pitch)
                engine.connect(node, to: pitch, format: buffer.format)
                engine.connect(pitch, to: engine.mainMixerNode, format: buffer.format)
            }
            player = node
            Self.installTap(engine.mainMixerNode) { [weak self, token] level, _ in
                guard let self, self.token == token, self.player != nil else { return }
                self.emit("level", output: level)
            }
            do { try engine.start() }
            catch { complete("end"); return }
        }
        guard let player else { return }
        queued += 1
        Self.schedule(buffer, on: player) { [weak self, token] in
            guard let self, self.token == token, self.player != nil else { return }
            self.queued -= 1
            if self.rendered && self.queued == 0 { self.complete("end") }
        }
        if !player.isPlaying { player.play() }
    }

    private nonisolated static func schedule(_ buffer: AVAudioPCMBuffer, on player: AVAudioPlayerNode,
                                             played: @escaping @MainActor @Sendable () -> Void) {
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { @Sendable _ in
            DispatchQueue.main.async { played() }
        }
    }
}
