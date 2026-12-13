import AVFoundation
import FluidAudio

/// One continuous turn, independent of Apple's request boundaries and tail replay.
struct VoiceSamples: Sendable {
    private(set) var samples: [Float] = []
    private(set) var rate = 0.0

    mutating func append(_ buffer: AVAudioPCMBuffer) -> Bool {
        let count = Int(buffer.frameLength)
        let frequency = buffer.format.sampleRate
        guard frequency > 0, frequency <= 192_000, rate == 0 || rate == frequency,
              let channel = buffer.floatChannelData?[0], buffer.stride == 1,
              samples.count + count <= Int(frequency * 61) else { return false }
        if rate == 0 {
            rate = frequency
            samples.reserveCapacity(Int(rate * 61))
        }
        samples.append(contentsOf: UnsafeBufferPointer(start: channel, count: count))
        return true
    }
}

actor FluidSpeech {
    static let shared = FluidSpeech()
    static let directory = URL.applicationSupportDirectory
        .appending(path: "Ciaobot/FluidSpeechPro/fluid-speech-pro-coreml", directoryHint: .isDirectory)

    // Language list from the pinned model's config.json. Automatic detection
    // does not depend on the user's macOS locale.
    private static let languages: Set<String> = [
        "bg", "hr", "cs", "da", "nl", "en", "et", "fi", "fr", "de", "el", "hu", "it",
        "lv", "lt", "mt", "pl", "pt", "ro", "sk", "sl", "es", "sv", "ru", "uk",
    ]

    static func supports(_ language: String) -> Bool {
        language == "auto" || languages.contains(String(language.prefix { $0 != "-" }))
    }

    static func available() -> Bool {
        #if arch(arm64)
        guard #available(macOS 15, *) else { return false }
        return AsrModels.localModelsExist(at: directory, version: .fluidParakeetPro)
        #else
        false
        #endif
    }

    // Reuse the compiled models, never decoder state from a prior or cancelled turn.
    private var models: AsrModels?
    private let boosting = VoiceBoosting()

    func transcribe(_ audio: VoiceSamples, vocabulary: [String] = []) async throws -> String {
        try Task.checkCancellation()
        let samples = try AudioConverter().resample(audio.samples, from: audio.rate)
        let loaded: AsrModels
        if let models {
            loaded = models
        } else {
            loaded = try await AsrModels.loadLocalOnly(from: Self.directory, version: .fluidParakeetPro)
            models = loaded
        }
        try Task.checkCancellation()
        let manager = AsrManager()
        try await manager.initialize(models: loaded)
        if !vocabulary.isEmpty {
            try Task.checkCancellation()
            await boosting.configure(manager, vocabulary: vocabulary)
        }
        try Task.checkCancellation()
        let result = try await manager.transcribe(samples)
        try Task.checkCancellation()
        return result.text
    }
}
