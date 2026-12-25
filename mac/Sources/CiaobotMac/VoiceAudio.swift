import Accelerate
import AVFoundation
import CiaobotWidgetData
import NaturalLanguage
import Speech
#if canImport(CiaoPhonon)
import CiaoPhonon
#endif

enum VoiceMeter {
    static let speechLevel: Float = 0.11
    // Map -60...-6 dBFS to the display range. Engine taps use float PCM.
    static func level(_ buffer: AVAudioPCMBuffer) -> Float {
        guard let channels = buffer.floatChannelData, buffer.frameLength > 0 else { return 0 }
        var peak: Float = 0
        for channel in 0..<Int(buffer.format.channelCount) {
            var rms: Float = 0
            vDSP_rmsqv(channels[channel], vDSP_Stride(buffer.stride), &rms, vDSP_Length(buffer.frameLength))
            if rms.isFinite { peak = max(peak, rms) }
        }
        return min(1, max(0, (20 * log10(max(peak, 0.001)) + 60) / 54))
    }
}

/// Bridge short gaps between recognition updates without counting stale speech.
struct BargeIn {
    private static let minimumVoicedSeconds = 1.0
    private(set) var echo: VoiceEcho
    private var voiced = 0.0
    private var span = 0.0
    private var gap = 0.0
    private var candidate: String?
    private var age = 0.0

    init(reply: String) { echo = VoiceEcho(reply: reply) }

    private var interruption: String? {
        guard span >= Self.minimumVoicedSeconds, voiced >= 0.6 * span,
              gap < 0.65, age < 0.8 else { return nil }
        return candidate
    }

    @discardableResult
    mutating func sample(level: Float, seconds: Double) -> String? {
        age += seconds
        // The processed mic can be much quieter than the raw mic. Count a
        // short word gap only when speech resumes, never as trailing silence.
        if level >= VoiceMeter.speechLevel {
            if gap >= 0.35 {
                voiced = 0
                span = 0
                candidate = nil
            }
            span += seconds + (voiced > 0 ? gap : 0)
            voiced += seconds
            gap = 0
        } else {
            gap += seconds
            return nil
        }
        return interruption
    }

    mutating func confirm(_ text: String) -> String? {
        candidate = echo.filter(text)
        if echo.isEcho {
            span = 0
            voiced = 0
        }
        age = 0
        return interruption
    }
}

struct SpeechPlan {
    let parts: [String]
    let indexed: Bool

    init?(text: String, phrases: Any?) {
        indexed = phrases != nil
        guard let phrases else { parts = [text]; return }
        let length = text.utf16.count
        guard length <= 2_000, let strings = phrases as? [String],
              !strings.isEmpty, strings.count <= (length + 1) / 2 else { return nil }
        var remaining = length - (strings.count - 1)
        for part in strings {
            guard !part.isEmpty, part.utf16.count <= remaining else { return nil }
            remaining -= part.utf16.count
        }
        guard strings.joined(separator: " ").utf16.elementsEqual(text.utf16) else { return nil }
        parts = strings
    }
}

/// Key boundaries by the number of buffers that must finish playing first.
/// While paused, keep the current boundary until playback resumes.
struct SpeechQueue {
    private var scheduled = 0
    private var completed = 0
    private var lastPhrase: Int?
    private var boundaries = [Int: Int]()
    var drained: Bool { scheduled == completed }
    private(set) var paused = false
    var canPlay: Bool { !paused && !drained }

    mutating func setPaused(_ value: Bool) -> Int? {
        paused = value
        return paused ? nil : boundaries.removeValue(forKey: completed)
    }

    mutating func schedule(phrase: Int?) -> Int? {
        defer { scheduled += 1 }
        guard let phrase, phrase != lastPhrase else { return nil }
        lastPhrase = phrase
        if drained && !paused { return phrase }
        boundaries[scheduled] = phrase
        return nil
    }

    mutating func played() -> Int? {
        completed += 1
        guard !paused else { return nil }
        return boundaries.removeValue(forKey: completed)
    }
}

struct SpeechRoute {
    let tag: String
    let code: String
    let model: String

    init(text: String, language: String, output: String, previewModel: String?, defaults: UserDefaults = .standard) {
        // Navigation can drop the download reply before the web client updates its saved output.
        let useSelection = previewModel != nil || VoiceModelLibrary.globalChoice(in: defaults) != nil
        self.init(text: text, language: language, output: useSelection ? "phonon" : output) {
            previewModel ?? VoiceModelLibrary.selectedID(language: $0, defaults: defaults)
        }
    }

    init(text: String, language: String, output: String, selection: (String) -> String) {
        let detected = language == "auto" ? NLLanguageRecognizer.dominantLanguage(for: text) : nil
        tag = language != "auto" ? language :
            (detected?.rawValue ?? AVSpeechSynthesisVoice.currentLanguageCode())
        let base = String(tag.lowercased().prefix { $0 != "-" && $0 != "_" })
        code = base == "nb" ? "no" : base
        model = output == "apple" ? "apple" : selection(code)
    }

    func directory() async throws -> URL? {
        if model == VoiceModel.bundled { return nil }
        guard let directory = VoiceModelLibrary.directory(for: model) else {
            throw CocoaError(.fileReadNoSuchFile)
        }
        return directory
    }

    func voice(in directory: URL?, defaults: UserDefaults = .standard) -> String? {
        guard let item = VoiceModel.catalog.first(where: { $0.id == model }) else { return nil }
        return item.selectedVoice(item.voices(in: directory), defaults: defaults)
    }
}

enum PlaybackEvent {
    case loading, fallback, ready, phrase(Int), level(Float), end, error(String)
}

@MainActor
protocol VoicePlayback {
    func setPaused(_ paused: Bool)
    func start(_ speech: SpeechPlan, language: String, rate: Float, output: String, event: @escaping @MainActor (PlaybackEvent) -> Void)
    func monitor(language: String, result: @escaping NativeVoice.RecognitionCallback) -> VoiceRecording?
    func stop()
}

/// Settings can request a catalog voice, never dictate what the preview says.
@MainActor
final class VoiceModelPreview {
    static let shared = VoiceModelPreview()
    private static let samples = [
        "ar": "مرحبًا، هكذا يبدو صوتي.", "de": "Hallo, so klingt meine Stimme.",
        "en": "Hello, this is how my voice sounds.", "es": "Hola, así suena mi voz.",
        "fi": "Hei, tältä ääneni kuulostaa.", "fr": "Bonjour, voici un exemple de ma voix.",
        "hi": "नमस्ते, मेरी आवाज़ ऐसी है।", "it": "Ciao, questa è la mia voce.",
        "ja": "こんにちは。これが私の声です。", "ko": "안녕하세요. 이것이 제 목소리입니다.",
        "nl": "Hallo, zo klinkt mijn stem.", "no": "Hei, slik høres stemmen min ut.",
        "pl": "Cześć, tak brzmi mój głos.", "pt": "Olá, esta é a minha voz.",
        "sv": "Hej, så här låter min röst.",
    ]
    private let makePlayer: @MainActor (String) -> VoicePlayback
    private var current: (id: UUID, player: VoicePlayback, completion: CheckedContinuation<Void, Error>)?

    init(makePlayer: @escaping @MainActor (String) -> VoicePlayback = { ApplePlayback(previewModel: $0) }) {
        self.makePlayer = makePlayer
    }

    func play(model: String, language: String) async throws {
        guard VoiceModel.catalog.contains(where: { $0.id == model && $0.languages.contains(language) }),
              let sample = Self.samples[language], let speech = SpeechPlan(text: sample, phrases: nil)
        else { throw CocoaError(.featureUnsupported) }
        try Task.checkCancellation()
        stop()
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { completion in
                let player = makePlayer(model)
                current = (id, player, completion)
                player.start(speech, language: language, rate: 1, output: "phonon") { [weak self] event in
                    guard let self, self.current?.id == id else { return }
                    switch event {
                    case .end: self.finish(.success(()))
                    case .error, .fallback: self.finish(.failure(CocoaError(.featureUnsupported)))
                    default: break
                    }
                }
            }
        } onCancel: {
            Task { @MainActor in
                if self.current?.id == id { self.stop() }
            }
        }
    }

    func stop() { finish(.failure(CancellationError())) }

    private func finish(_ result: Result<Void, Error>) {
        guard let current else { return }
        self.current = nil
        current.player.stop()
        current.completion.resume(with: result)
    }
}

/// Render through the same voice-processing I/O unit that feeds recognition.
/// The mixer tap measures playback, not the synthesizer writing ahead.
@MainActor
final class ApplePlayback: VoicePlayback {
    private let previewModel: String?
    private let engine = AVAudioEngine()
    private let player = AVAudioPlayerNode()
    private let synthesizer = AVSpeechSynthesizer()
    private var event: (@MainActor (PlaybackEvent) -> Void)?
    private var format: AVAudioFormat?
    private var queue = SpeechQueue()
    private var appleIndex = 0
    private var written = false
    private var generation: Task<Void, Never>?
    private var tempo: Float = 1

    init(previewModel: String? = nil) {
        self.previewModel = previewModel
    }

    static func configureDuplex(_ engine: AVAudioEngine) throws {
        try engine.inputNode.setVoiceProcessingEnabled(true)
        engine.inputNode.isVoiceProcessingInputMuted = true
        // VoiceProcessingIO rejects differing client rates (-10875). An
        // implicit mixer connection can select 44.1 kHz even on a 48 kHz
        // route. Keep the speaker's channels, not the mic's reference buses.
        let rate = engine.inputNode.outputFormat(forBus: 0).sampleRate
        let output = engine.outputNode
        let channels = output.inputFormat(forBus: 0).channelCount
        guard rate > 0, channels > 0,
              let format = AVAudioFormat(standardFormatWithSampleRate: rate, channels: channels) else {
            try engine.inputNode.setVoiceProcessingEnabled(false)
            throw CocoaError(.featureUnsupported)
        }
        engine.connect(engine.mainMixerNode, to: output, format: format)
    }

    private func installMeter(_ event: @escaping @MainActor (PlaybackEvent) -> Void) {
        engine.mainMixerNode.installTap(onBus: 0, bufferSize: 1024, format: nil) { @Sendable buffer, _ in
            let level = VoiceMeter.level(buffer)
            DispatchQueue.main.async { event(.level(level)) }
        }
    }

    func monitor(language: String, result: @escaping NativeVoice.RecognitionCallback) -> VoiceRecording? {
        guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized,
              SFSpeechRecognizer.authorizationStatus() == .authorized else { return nil }
        if engine.inputNode.isVoiceProcessingEnabled {
            return AppleRecording(language: language, playback: engine, result: result)
        }
        let running = engine.isRunning
        if running {
            player.pause()
            engine.stop()
            engine.mainMixerNode.removeTap(onBus: 0)
        }
        defer {
            if running {
                if let event { installMeter(event) }
                do {
                    try engine.start()
                    player.play()
                } catch {
                    DispatchQueue.main.async { [weak self] in self?.event?(.error(tr("Could not resume playback."))) }
                }
            }
        }
        do {
            try Self.configureDuplex(engine)
        } catch { return nil }
        return AppleRecording(language: language, playback: engine, result: result)
    }

    func start(_ speech: SpeechPlan, language: String, rate: Float, output: String, event: @escaping @MainActor (PlaybackEvent) -> Void) {
        self.event = event
        let route = SpeechRoute(text: speech.parts.joined(separator: " "), language: language,
                                output: output, previewModel: previewModel)
        guard route.model != "apple" else {
            startApple(speech, language: route.tag, rate: rate)
            return
        }
        #if canImport(CiaoPhonon)
        event(.loading)
        tempo = min(2, max(0.5, rate))
        generation = Task { [weak self] in
            do {
                let directory = try await route.directory()
                let voice = route.voice(in: directory)
                for (index, text) in speech.parts.enumerated() {
                    try Task.checkCancellation()
                    try await PhononSpeech.render(text, directory: directory, language: route.code, voice: voice) { [weak self] buffer in
                        self?.enqueue(buffer, phrase: speech.indexed ? index : nil)
                    }
                }
                self?.finishWriting()
            } catch {
                guard !Task.isCancelled, let self, let event = self.event else { return }
                guard self.format == nil, self.previewModel == nil else {
                    event(.error(tr("Phonon playback stopped.")))
                    return
                }
                self.tempo = 1
                event(.fallback)
                self.startApple(speech, language: route.tag, rate: rate)
            }
        }
        #else
        guard previewModel == nil else { event(.error(tr("Phonon unavailable."))); return }
        startApple(speech, language: route.tag, rate: rate)
        #endif
    }

    private func startApple(_ speech: SpeechPlan, language: String, rate: Float) {
        guard let event else { return }
        guard let voice = AVSpeechSynthesisVoice(language: language), voice.identifier.hasPrefix("com.apple.") else {
            event(.error(tr("No Apple voice is available for this language.")))
            return
        }
        writeApple(speech, voice: voice, rate: rate)
    }

    private func writeApple(_ speech: SpeechPlan, voice: AVSpeechSynthesisVoice, rate: Float) {
        let index = appleIndex
        let utterance = AVSpeechUtterance(string: speech.parts[index])
        utterance.voice = voice
        utterance.rate = min(AVSpeechUtteranceMaximumSpeechRate,
                             max(AVSpeechUtteranceMinimumSpeechRate, AVSpeechUtteranceDefaultSpeechRate * rate))
        synthesizer.write(utterance) { @Sendable [weak self] audio in
            DispatchQueue.main.async { [weak self] in
                guard let self, self.event != nil, self.appleIndex == index else { return }
                if let buffer = audio as? AVAudioPCMBuffer, buffer.frameLength > 0 {
                    self.enqueue(buffer, phrase: speech.indexed ? index : nil)
                } else {
                    self.appleIndex += 1
                    if self.appleIndex == speech.parts.count { self.finishWriting() }
                    else { self.writeApple(speech, voice: voice, rate: rate) }
                }
            }
        }
    }

    private func finishWriting() {
        written = true
        if queue.drained { event?(.end) }
    }

    private func enqueue(_ audio: AVAudioPCMBuffer, phrase: Int?) {
        guard let event, !written else { return }
        guard let buffer = Self.standardPCM(audio), format == nil || format == buffer.format else {
            event(.error(tr("Unsupported speech audio format.")))
            return
        }
        if format == nil {
            event(.ready)
            guard self.event != nil else { return }
            engine.attach(player)
            if tempo == 1 {
                engine.connect(player, to: engine.mainMixerNode, format: buffer.format)
            } else {
                let pitch = AVAudioUnitTimePitch()
                pitch.rate = tempo
                engine.attach(pitch)
                engine.connect(player, to: pitch, format: buffer.format)
                engine.connect(pitch, to: engine.mainMixerNode, format: buffer.format)
            }
            format = buffer.format
            installMeter(event)
            do { try engine.start() }
            catch {
                event(.error(tr("Could not start playback.")))
                return
            }
        }
        let starting = queue.schedule(phrase: phrase)
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { @Sendable [weak self] _ in
            DispatchQueue.main.async { [weak self] in
                guard let self, self.event != nil else { return }
                if let index = self.queue.played() { self.event?(.phrase(index)) }
                if self.written && self.queue.drained { self.event?(.end) }
            }
        }
        if queue.canPlay && !player.isPlaying { player.play() }
        if let starting { event(.phrase(starting)) }
    }

    func setPaused(_ paused: Bool) {
        guard let event, queue.paused != paused else { return }
        let starting = queue.setPaused(paused)
        if paused {
            if player.isPlaying { player.pause() }
        } else if queue.canPlay {
            player.play()
            if let starting { event(.phrase(starting)) }
        }
    }

    static func standardPCM(_ audio: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        if audio.format.isStandard { return audio }
        guard let format = AVAudioFormat(standardFormatWithSampleRate: audio.format.sampleRate,
                                         channels: audio.format.channelCount),
              let converter = AVAudioConverter(from: audio.format, to: format),
              let converted = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: audio.frameLength) else { return nil }
        do { try converter.convert(to: converted, from: audio) }
        catch { return nil }
        return converted
    }

    func stop() {
        event = nil
        queue = SpeechQueue()
        generation?.cancel()
        generation = nil
        synthesizer.stopSpeaking(at: .immediate)
        if format != nil {
            player.stop()
            engine.mainMixerNode.removeTap(onBus: 0)
        }
        // On interruption the recording retains this engine until endAudio.
    }
}
