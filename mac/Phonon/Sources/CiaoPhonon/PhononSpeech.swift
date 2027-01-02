import AVFoundation
import Foundation
import NaturalLanguage
#if !targetEnvironment(simulator)
import CToby
#endif

/// One local decoder shared by Listen and chat across all windows.
public actor PhononSpeech {
    private static let shared = PhononSpeech()
    private var previous: Task<Void, Error>?
    private struct Checkpoint: Equatable {
        let directory: URL?
        let language: String
        let voice: String?
    }
    private var model: (checkpoint: Checkpoint, decoder: OpaquePointer)?

    public static var isAvailable: Bool {
        #if arch(arm64) && !targetEnvironment(simulator)
        return true
        #else
        return false
        #endif
    }

    /// Pass a verified optional checkpoint, or omit it for bundled English Toby.
    public static func render(_ text: String, directory: URL? = nil, language: String = "en",
                              onBuffer: @escaping @MainActor (AVAudioPCMBuffer) -> Void) async throws {
        try await render(text, directory: directory, language: language, voice: nil, onBuffer: onBuffer)
    }

    /// Select an exact built-in voice name, or nil for the checkpoint default.
    public static func render(_ text: String, directory: URL?, language: String, voice: String?,
                              onBuffer: @escaping @MainActor (AVAudioPCMBuffer) -> Void) async throws {
        guard voice?.utf8.contains(0) != true else { throw CocoaError(.fileReadCorruptFile) }
        let checkpoint = Checkpoint(directory: directory, language: language, voice: voice)
        try await shared.enqueue(text, checkpoint: checkpoint, onBuffer: onBuffer)
    }

    // Serialize whole utterances, even across actor suspension during delivery.
    private func enqueue(_ text: String, checkpoint: Checkpoint,
                         onBuffer: @escaping @MainActor (AVAudioPCMBuffer) -> Void) async throws {
        let job = Task { [previous] in
            _ = await previous?.result
            try Task.checkCancellation()
            try await self.generate(text, checkpoint: checkpoint, onBuffer: onBuffer)
        }
        previous = job
        try await withTaskCancellationHandler(operation: { try await job.value }, onCancel: { job.cancel() })
    }

    private func generate(_ text: String, checkpoint: Checkpoint,
                          onBuffer: @escaping @MainActor (AVAudioPCMBuffer) -> Void) async throws {
        #if targetEnvironment(simulator)
        throw CocoaError(.featureUnsupported)
        #else
        if model?.checkpoint != checkpoint {
            if let model { toby_free(model.decoder) }
            model = nil
            let directory: URL
            if let installed = checkpoint.directory { directory = installed }
            else { directory = try await Assets.directory() }
            try Task.checkCancellation()
            guard let decoder = toby_load(directory.path, checkpoint.language,
                                          checkpoint.directory == nil ? 1 : 0, checkpoint.voice)
            else { throw CocoaError(.fileReadCorruptFile) }
            model = (checkpoint, decoder)
        }
        guard let decoder = model?.decoder,
              let format = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1)
        else { throw CocoaError(.fileReadCorruptFile) }
        do {
            var decoded = false
            @MainActor func schedule(_ buffers: [AVAudioPCMBuffer]) throws {
                for buffer in buffers {
                    try Task.checkCancellation()
                    onBuffer(buffer)
                }
                try Task.checkCancellation()
            }
            for prompt in Self.prompts(text, language: checkpoint.language) {
                try Task.checkCancellation()
                guard let stream = toby_start(decoder, prompt) else { throw CocoaError(.fileReadCorruptFile) }
                defer { toby_stop(stream) }
                var trimmer = SilenceTrimmer()
                while true {
                    try Task.checkCancellation()
                    guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1920),
                          let channel = buffer.floatChannelData?[0] else { throw CocoaError(.fileReadCorruptFile) }
                    let frames = toby_next(stream, channel, buffer.frameCapacity)
                    try Task.checkCancellation()
                    guard frames >= 0 else { throw CocoaError(.fileReadCorruptFile) }
                    if frames == 0 { break }
                    buffer.frameLength = AVAudioFrameCount(frames)
                    decoded = true
                    let ready = trimmer.append(buffer)
                    if !ready.isEmpty { try await schedule(ready) }
                }
                try Task.checkCancellation()
                let tail = trimmer.finish()
                if !tail.isEmpty { try await schedule(tail) }
            }
            try Task.checkCancellation()
            if !decoded { throw CocoaError(.fileReadCorruptFile) }
        } catch is CancellationError {
            // Dropping the stream synchronously joins both workers; reuse the weights.
            throw CancellationError()
        } catch {
            toby_free(decoder)
            model = nil
            throw error
        }
        #endif
    }

    private static let maxPromptBytes = 320

    static func prompts(_ text: String, language: String = "en") -> [String] {
        // The C ABI uses NUL-terminated UTF-8. Don't truncate a pasted reply.
        let text = text.replacingOccurrences(of: "\0", with: " ")
        if text.utf8.count <= maxPromptBytes { return bounded(text[...]) }
        let tokenizer = NLTokenizer(unit: .sentence)
        tokenizer.setLanguage(NLLanguage(rawValue: language))
        tokenizer.string = text
        var end = text.endIndex
        tokenizer.enumerateTokens(in: text.startIndex..<text.endIndex) { range, _ in
            end = range.upperBound
            return false
        }
        return bounded(text[..<end]) + bounded(text[end...])
    }

    // Bound the decoder's attention window even for unpunctuated text.
    private static func bounded(_ text: Substring) -> [String] {
        var result = [String]()
        var chunk = ""
        for word in text.split(whereSeparator: \.isWhitespace) {
            if !chunk.isEmpty && chunk.utf8.count + 1 + word.utf8.count > maxPromptBytes {
                result.append(chunk)
                chunk = ""
            }
            if !chunk.isEmpty { chunk.append(" ") }
            for scalar in word.unicodeScalars {
                if chunk.utf8.count + scalar.utf8.count > maxPromptBytes {
                    result.append(chunk)
                    chunk = ""
                }
                chunk.unicodeScalars.append(scalar)
            }
        }
        if !chunk.isEmpty { result.append(chunk) }
        return result
    }
}
