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
    private var model: OpaquePointer?

    public static func supports(language: String) -> Bool {
        #if arch(arm64) && !targetEnvironment(simulator)
        let locale = language == "auto" ? Locale.current : Locale(identifier: language)
        return locale.language.languageCode?.identifier == "en"
        #else
        return false
        #endif
    }

    public static func render(_ text: String,
                              onBuffer: @escaping @MainActor (AVAudioPCMBuffer) -> Void) async throws {
        try await shared.enqueue(text, onBuffer: onBuffer)
    }

    // Serialize whole utterances, even across actor suspension during delivery.
    private func enqueue(_ text: String,
                         onBuffer: @escaping @MainActor (AVAudioPCMBuffer) -> Void) async throws {
        let job = Task { [previous] in
            _ = await previous?.result
            try Task.checkCancellation()
            try await self.generate(text, onBuffer: onBuffer)
        }
        previous = job
        try await withTaskCancellationHandler(operation: { try await job.value }, onCancel: { job.cancel() })
    }

    private func generate(_ text: String,
                          onBuffer: @escaping @MainActor (AVAudioPCMBuffer) -> Void) async throws {
        #if targetEnvironment(simulator)
        throw CocoaError(.featureUnsupported)
        #else
        if model == nil {
            let directory = try await Assets.directory()
            try Task.checkCancellation()
            model = toby_load(directory.path)
        }
        guard let decoder = model,
              let format = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1)
        else { throw CocoaError(.fileReadCorruptFile) }
        do {
            var delivered = false
            for prompt in Self.prompts(text) {
                try Task.checkCancellation()
                guard let stream = toby_start(decoder, prompt) else { throw CocoaError(.fileReadCorruptFile) }
                defer { toby_stop(stream) }
                while true {
                    try Task.checkCancellation()
                    guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1920),
                          let channel = buffer.floatChannelData?[0] else { throw CocoaError(.fileReadCorruptFile) }
                    let frames = toby_next(stream, channel, buffer.frameCapacity)
                    try Task.checkCancellation()
                    guard frames >= 0 else { throw CocoaError(.fileReadCorruptFile) }
                    if frames == 0 { break }
                    buffer.frameLength = AVAudioFrameCount(frames)
                    // Schedule, don't wait for playback. The mixer owns tempo.
                    await onBuffer(buffer)
                    delivered = true
                }
            }
            if !delivered { throw CocoaError(.fileReadCorruptFile) }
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

    static func prompts(_ text: String) -> [String] {
        // The C ABI uses NUL-terminated UTF-8. Don't truncate a pasted reply.
        let text = text.replacingOccurrences(of: "\0", with: " ")
        let tokenizer = NLTokenizer(unit: .sentence)
        tokenizer.setLanguage(.english)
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
            if !chunk.isEmpty && chunk.utf8.count + 1 + word.utf8.count > 320 {
                result.append(chunk)
                chunk = ""
            }
            if !chunk.isEmpty { chunk.append(" ") }
            for scalar in word.unicodeScalars {
                if chunk.utf8.count + scalar.utf8.count > 320 {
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
