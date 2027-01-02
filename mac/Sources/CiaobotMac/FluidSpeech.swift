import Accelerate
import AVFoundation
import FluidAudio
#if canImport(CiaobotWidgetData)
import CiaobotWidgetData
#endif

/// On-device dictation with a downloaded model (`FluidSpeechAssets.Model`), all run by FluidAudio.
enum FluidSpeech {
    typealias Decoder = @Sendable ([Float]) async throws -> String

    // The installed Pro model's config.json; auto is independent of macOS locale.
    private static let languages: Set<String> = [
        "bg", "hr", "cs", "da", "nl", "en", "et", "fi", "fr", "de", "el", "hu", "it",
        "lv", "lt", "mt", "pl", "pt", "ro", "sk", "sl", "es", "sv", "ru", "uk",
    ]

    // Cohere Nano's cohere_v2.json.
    private static let nanoLanguages: Set<String> = [
        "ar", "de", "el", "en", "es", "fr", "it", "ja", "ko", "nl", "pl", "pt", "vi", "zh",
    ]

    static func supports(_ language: String, model: FluidSpeechAssets.Model? = FluidSpeechAssets.selected) -> Bool {
        language == "auto" || (model == .nano ? nanoLanguages : languages).contains(String(language.prefix { $0 != "-" }))
    }

    // Share weights, never a turn's decoder state. Verification may block,
    // so resolve the installation off the main actor even on first use.
    @MainActor final class ModelCache<Weights: Sendable> {
        typealias Load = Task<(Int, Weights)?, Error>
        typealias Loader = @Sendable () async throws -> (Int, Weights)?
        private let loader: Loader
        private(set) var cached: Load?

        init(loader: @escaping Loader) { self.loader = loader }

        func invalidate() {
            cached?.cancel()
            cached = nil
        }

        // Register synchronously so a memory warning can cancel even a queued warm-up.
        @discardableResult
        func start(selected: Bool) -> Load? {
            guard selected else {
                invalidate()
                return nil
            }
            if let cached { return cached }
            let task = Task.detached(priority: .utility, operation: loader)
            cached = task
            Task {
                if (try? await task.value) == nil, cached == task { invalidate() }
            }
            return task
        }
    }

    /// Loaded weights of one model. `decoder` starts a turn on them.
    struct Loaded: Sendable {
        let model: FluidSpeechAssets.Model
        let decoder: @Sendable () async throws -> Decoder
    }

    @MainActor private static let cache = ModelCache<Loaded> {
        try Task.checkCancellation()
        guard let model = FluidSpeechAssets.selected,
              let directory = FluidSpeechAssets.installedURL(model) else { return nil }
        // Initial verification can publish a new generation while waiting.
        let generation = FluidSpeechAssets.generation(model)
        try Task.checkCancellation()
        let loaded = try await load(model, from: directory)
        try Task.checkCancellation()
        return (generation, loaded)
    }

    static func load(_ model: FluidSpeechAssets.Model, from directory: URL) async throws -> Loaded {
        switch model {
        case .fluid:
            let weights = try await AsrModels.loadLocalOnly(from: directory, version: .fluidParakeetPro)
            return Loaded(model: model) {
                let manager = AsrManager()
                try await manager.initialize(models: weights)
                return { try await manager.transcribe($0).text }
            }
        case .nano:
            guard #available(macOS 15, iOS 18, *) else { throw CocoaError(.featureUnsupported) }
            let manager = CohereV2AsrManager()
            try await manager.loadModels(from: directory)
            // The manager keeps nothing between turns, so they share it.
            return Loaded(model: model) { { try await nano(manager, $0) } }
        }
    }

    @available(macOS 15, iOS 18, *)
    private static func nano(_ manager: CohereV2AsrManager, _ samples: [Float]) async throws -> String {
        // Word times join the windows of a longer recording. One window needs none, and is faster without.
        if let window = await manager.manifest?.windowSamples, samples.count <= window {
            let text = try await manager.transcribeWindow(samples: samples, language: "auto", timed: false).text
            // Nano can miss one short word, such as "Sì", when seconds of room noise follow it.
            guard text.isEmpty, let speech = withoutSilence(samples) else { return text }
            try Task.checkCancellation()
            return try await manager.transcribeWindow(samples: speech, language: "auto", timed: false).text
        }
        return try await manager.transcribe(audioSamples: samples, language: "auto").text
    }

    /// The sound and half a second around it, or nil when that would remove less than 0.2 s.
    /// Measured against the loudest moment, because room noise alone can pass a fixed level.
    static func withoutSilence(_ samples: [Float]) -> [Float]? {
        let frame = 320, margin = 8_000
        let levels = stride(from: 0, to: samples.count, by: frame).map {
            vDSP.rootMeanSquare(samples[$0..<min($0 + frame, samples.count)])
        }
        guard let loudest = levels.max(), loudest > 0,
              let first = levels.firstIndex(where: { $0 > loudest * 0.1 }),
              let last = levels.lastIndex(where: { $0 > loudest * 0.1 }) else { return nil }
        let start = max(0, first * frame - margin), end = min(samples.count, (last + 1) * frame + margin)
        guard samples.count - (end - start) >= 3_200 else { return nil }
        return prepare(Array(samples[start..<end]))
    }

    @MainActor static func invalidate() { cache.invalidate() }

    // Checking file stamps also touches disk. Recheck ownership after suspending:
    // a picker change or memory warning may already have replaced this load.
    @MainActor private static func current(_ load: ModelCache<Loaded>.Load, _ model: FluidSpeechAssets.Model,
                                          generation: Int) async throws -> Bool {
        try Task.checkCancellation()
        let latest = await Task.detached { FluidSpeechAssets.generation(model) }.value
        try Task.checkCancellation()
        guard cache.cached == load else { return false }
        guard generation == latest else {
            invalidate()
            return false
        }
        return true
    }

    private static var supportedDevice: Bool {
        #if arch(arm64) && !targetEnvironment(simulator)
        if #available(macOS 15, *) { return true }
        #endif
        return false
    }

    @MainActor static func prewarm() {
        guard supportedDevice else { return }
        cache.start(selected: FluidSpeechAssets.selected != nil)
    }

    static func prepare(_ audio: [Float]) -> [Float] {
        var samples = audio
        // Skip only near-digital silence: the models give no text for room noise,
        // but do understand speech far quieter than a normal voice.
        var audible = 0
        for i in stride(from: 0, to: samples.count, by: 320) {
            if vDSP.rootMeanSquare(samples[i..<min(i + 320, samples.count)]) > 0.0003 {
                audible += 1
                if audible == 5 { break }
            }
        }
        guard audible == 5 else { return [] }
        // FluidAudio rejects clips shorter than one second, even a spoken "yes".
        if samples.count < 16_000 {
            samples.append(contentsOf: repeatElement(0, count: 16_000 - samples.count))
        }
        return samples
    }

    @MainActor static func decoder() async throws -> Decoder? {
        guard supportedDevice else { return nil }
        try Task.checkCancellation()
        guard let load = cache.start(selected: FluidSpeechAssets.selected != nil),
              let (generation, loaded) = try await load.value,
              try await current(load, loaded.model, generation: generation) else { return nil }
        let decode = try await loaded.decoder()
        guard try await current(load, loaded.model, generation: generation) else { return nil }
        return { audio in
            try Task.checkCancellation()
            let samples = prepare(audio)
            guard !samples.isEmpty else { return "" }
            try Task.checkCancellation()
            return try await decode(samples)
        }
    }

    // A task group would still wait for an uncooperative Core ML load on exit.
    // Only this turn's waiter is cancelled; the shared weights can finish warming.
    @MainActor
    static func bounded(
        _ decoder: @escaping @MainActor () async throws -> Decoder?,
        waitForDeadline: @escaping @Sendable () async throws -> Void
    ) async throws -> Decoder? {
        let (results, reply) = AsyncThrowingStream<Decoder, Error>.makeStream()
        let preparation = Task {
            guard !Task.isCancelled else { return }
            let decode = try? await decoder()
            if Task.isCancelled {
                reply.finish(throwing: CancellationError())
                return
            }
            if let decode { reply.yield(decode) }
            reply.finish()
        }
        let timer = Task {
            do { try await waitForDeadline() } catch { return }
            reply.finish()
        }
        defer {
            preparation.cancel()
            timer.cancel()
        }
        var iterator = results.makeAsyncIterator()
        return try await iterator.next()
    }
}

#if os(macOS)
/// The first click may race background asset verification. Keep ownership
/// and cancellation while waiting, before requesting either permission.
@MainActor
final class PendingDictation: VoiceRecording {
    var endpoint: VoiceEndpoint?
    var mayStart: (() -> Bool)?
    private var recording: VoiceRecording?
    private var work: Task<Void, Never>?
    private let result: NativeVoice.RecognitionCallback
    // Covers asset verification after launch, not Nano's first Neural Engine preparation.
    private static let preparationLimit: Duration = .seconds(5)

    static func make(language: String, result: @escaping NativeVoice.RecognitionCallback) -> VoiceRecording? {
        #if arch(arm64)
        guard #available(macOS 15, *), FluidSpeech.supports(language) else { return nil }
        return PendingDictation(prepare: FluidSpeech.decoder, start: { decode in
            if let decode { return FluidRecording(decode: decode, result: result) }
            return AppleRecording(language: language, result: result)
        }, result: result)
        #else
        return nil
        #endif
    }

    init(prepare: @escaping @MainActor () async throws -> FluidSpeech.Decoder?,
         waitForDeadline: @escaping @Sendable () async throws -> Void = { try await Task.sleep(for: preparationLimit) },
         start: @escaping (FluidSpeech.Decoder?) -> VoiceRecording,
         result: @escaping NativeVoice.RecognitionCallback) {
        self.result = result
        work = Task { [weak self] in
            // Missing assets, Core ML load errors, decoder initialization failures
            // and a slow load all select Apple before any microphone audio is taken.
            let decode = try? await FluidSpeech.bounded(prepare, waitForDeadline: waitForDeadline)
            guard !Task.isCancelled, let self else { return }
            self.recording = start(decode)
            self.recording?.endpoint = self.endpoint
            self.recording?.mayStart = self.mayStart
            self.mayStart = nil
        }
    }

    func rearm(after end: Double?) { recording?.rearm(after: end) }

    func finish() {
        work?.cancel()
        if let recording { recording.finish() }
        else { result(.error(NativeVoice.notReadyText)) }
    }

    func cancel() {
        work?.cancel()
        recording?.cancel()
    }
}

@MainActor
final class FluidRecording: VoiceRecording {
    var endpoint: VoiceEndpoint?
    var mayStart: (() -> Bool)?
    private let decode: FluidSpeech.Decoder
    private let result: NativeVoice.RecognitionCallback
    private let audio: FluidInput
    private var engine: AVAudioEngine?
    private var work: Task<Void, Never>?

    init(decode: @escaping FluidSpeech.Decoder, result: @escaping NativeVoice.RecognitionCallback) {
        self.decode = decode
        self.result = result
        audio = FluidInput { failure in result(.error(failure.message)) }
        work = Task { [weak self] in
            guard !Task.isCancelled else { return }
            guard Bundle.main.object(forInfoDictionaryKey: "NSMicrophoneUsageDescription") != nil else {
                result(.error(tr("Dictation requires the Ciaobot app bundle.")))
                return
            }
            let allowed = await AVCaptureDevice.requestAccess(for: .audio)
            guard !Task.isCancelled, let self else { return }
            guard allowed else {
                result(.error(tr("Allow Microphone access in System Settings.")))
                return
            }
            guard self.mayStart?() != false else {
                result(.error(tr("Voice activation expired. Select the microphone to start again.")))
                return
            }
            self.mayStart = nil
            let engine = AVAudioEngine()
            let input = engine.inputNode
            let format = input.outputFormat(forBus: 0)
            guard format.sampleRate > 0, format.channelCount > 0 else {
                result(.error(tr("No microphone is available.")))
                return
            }
            do {
                try AppleRecording.installTap(input, endpoint: self.endpoint,
                                              append: { [audio = self.audio] in audio.append($0) }, result: result)
                self.engine = engine
                try engine.start()
                result(.recording)
            } catch {
                self.cancel()
                result(.error(tr("Could not start the microphone.")))
            }
        }
    }

    func rearm(after end: Double?) {} // No intermediate recognition tasks.

    private func stop() {
        work?.cancel()
        work = nil
        engine?.stop()
        engine?.inputNode.removeTap(onBus: 0)
        engine = nil
    }

    func finish() {
        stop()
        work = Task { [audio, decode, result] in
            do {
                let turn = try await audio.take()
                guard !turn.isEmpty else {
                    if !Task.isCancelled { result(.error(NativeVoice.notReadyText)) }
                    return
                }
                let text = try await decode(turn)
                if !Task.isCancelled { result(.final(text)) }
            } catch {
                if !Task.isCancelled { result(.error(tr("On-device dictation failed."))) }
            }
        }
    }

    func cancel() {
        stop()
        audio.cancel()
    }
}
#endif
