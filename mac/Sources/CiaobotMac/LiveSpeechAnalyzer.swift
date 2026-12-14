import AVFoundation
import Speech

/// The progressive transcriber revises the current phrase. Its leading
/// whitespace belongs to the phrase boundary, including before punctuation.
struct LiveCaptions {
    private var confirmed = ""
    var settled: String { confirmed.trimmingCharacters(in: .whitespacesAndNewlines) }

    mutating func update(_ phrase: String, final: Bool) -> String {
        let caption = confirmed + phrase
        if final { confirmed = caption }
        return caption.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

// The tap owns its buffers only until it returns. Only the stream's
// single consumer ever reads the copy.
#if compiler(>=6.2)
nonisolated private struct SpeechPCM: @unchecked Sendable {
    let buffer: AVAudioPCMBuffer
}
#else
private struct SpeechPCM: @unchecked Sendable {
    let buffer: AVAudioPCMBuffer
}
#endif

/// One continuous utterance. Phrase finals are still live captions until the
/// owner ends the audio stream; only then may a caller submit the transcript.
@MainActor
final class LiveSpeechAnalyzer {
    enum Event {
        case partial(String), final(String), error
    }

    private nonisolated let input: AsyncStream<SpeechPCM>.Continuation
    private var work: Task<Void, Never>?

    private init(input: AsyncStream<SpeechPCM>.Continuation) {
        self.input = input
    }

    static func start(locale: Locale, result: @escaping @MainActor (Event) -> Void) async -> LiveSpeechAnalyzer? {
        #if compiler(>=6.2)
        guard #available(macOS 26, iOS 26, *), SpeechTranscriber.isAvailable,
              let supported = await SpeechTranscriber.supportedLocale(equivalentTo: locale),
              // Inventory status can say .supported for installed, unreserved
              // locales (e.g. Italian). Check the transcriber's local models.
              await SpeechTranscriber.installedLocales.contains(supported),
              !Task.isCancelled else { return nil }
        let module = SpeechTranscriber(locale: supported, preset: .progressiveTranscription)
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [module]),
              !Task.isCancelled else { return nil }
        let analyzer = SpeechAnalyzer(modules: [module])
        do {
            try await analyzer.prepareToAnalyze(in: format)
            try Task.checkCancellation()
        } catch {
            await analyzer.cancelAndFinishNow()
            return nil
        }
        let (stream, input) = AsyncStream.makeStream(of: SpeechPCM.self)
        let session = LiveSpeechAnalyzer(input: input)
        session.work = Task {
            await withTaskCancellationHandler {
                do {
                    let converter = SpeechConverter(format: format)
                    let sequence = stream.map { try converter.convert($0.buffer) }
                    async let analysis: Void = analyze(sequence, with: analyzer)
                    var captions = LiveCaptions()
                    var previous = ""
                    for try await phrase in module.results {
                        try Task.checkCancellation()
                        let text = captions.update(String(phrase.text.characters), final: phrase.isFinal)
                        if !text.isEmpty, text != previous {
                            previous = text
                            result(.partial(text))
                        }
                    }
                    try await analysis
                    guard !Task.isCancelled else { return }
                    result(captions.settled.isEmpty && !previous.isEmpty ? .error : .final(captions.settled))
                } catch {
                    if !Task.isCancelled { result(.error) }
                }
            } onCancel: {
                Task { await analyzer.cancelAndFinishNow() }
            }
        }
        return session
        #else
        return nil
        #endif
    }

    #if compiler(>=6.2)
    @available(macOS 26, iOS 26, *)
    private nonisolated static func analyze<S: AsyncSequence & Sendable>(
        _ sequence: S, with analyzer: SpeechAnalyzer
    ) async throws where S.Element == AnalyzerInput {
        do {
            // Wait for all queued buffers, including the final tap, before
            // asking for final results. start(inputSequence:) returns early.
            if let end = try await analyzer.analyzeSequence(sequence) {
                try await analyzer.finalizeAndFinish(through: end)
            } else {
                await analyzer.cancelAndFinishNow()
            }
        } catch {
            await analyzer.cancelAndFinishNow()
            throw error
        }
    }
    #endif

    nonisolated func append(_ buffer: AVAudioPCMBuffer) {
        if let copy = buffer.copy() as? AVAudioPCMBuffer {
            input.yield(SpeechPCM(buffer: copy))
        }
    }

    func finish() { input.finish() }

    func cancel() {
        work?.cancel()
        input.finish()
    }

    deinit {
        work?.cancel()
        input.finish()
    }
}

#if compiler(>=6.2)
/// Used serially by the input sequence, off the microphone and main threads.
@available(macOS 26, iOS 26, *)
nonisolated private final class SpeechConverter: @unchecked Sendable {
    private let format: AVAudioFormat
    private var converter: AVAudioConverter?

    init(format: AVAudioFormat) { self.format = format }

    func convert(_ buffer: AVAudioPCMBuffer) throws -> AnalyzerInput {
        if buffer.format == format { return AnalyzerInput(buffer: buffer) }
        if converter?.inputFormat != buffer.format {
            converter = AVAudioConverter(from: buffer.format, to: format)
            converter?.primeMethod = .none
        }
        let frames = ceil(Double(buffer.frameLength) * format.sampleRate / buffer.format.sampleRate)
        guard let converter,
              let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames))
        else { throw CocoaError(.fileReadUnknown) }
        var supplied = false
        var error: NSError?
        let status = converter.convert(to: output, error: &error) { _, status in
            if supplied { status.pointee = .noDataNow; return nil }
            supplied = true
            status.pointee = .haveData
            return buffer
        }
        if let error { throw error }
        guard status != .error else { throw CocoaError(.fileReadUnknown) }
        return AnalyzerInput(buffer: output)
    }
}
#endif
