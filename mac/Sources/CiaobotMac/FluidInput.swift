import AVFoundation
import os
#if canImport(CiaobotWidgetData)
import CiaobotWidgetData
#endif

/// Tap buffers are reused. Copy only one bounded buffer on the tap; a single
/// consumer downmixes, resamples and collects the turn off the audio thread.
final class FluidInput: Sendable {
    enum Failure: Error {
        case format, overload, limit

        var message: String {
            switch self {
            case .format: tr("Could not process microphone audio. Check the input device and try again.")
            case .overload: tr("The microphone audio could not be processed in time. Please dictate again.")
            case .limit: tr("Dictation exceeded the 30-minute audio limit. Please record a shorter message.")
            }
        }
    }

    private struct Chunk: @unchecked Sendable {
        let buffer: AVAudioPCMBuffer
    }

    private let input: AsyncThrowingStream<Chunk, Error>.Continuation
    private let worker: Task<[Float], Error>
    private let drained = OSAllocatedUnfairLock(initialState: false)

    // 30 minutes of mono Float32 at 16 kHz (115.2 MB), plus at most
    // 128 * 256 KiB of queued microphone buffers. Never drop audio silently.
    init(maxSamples: Int = 30 * 60 * 16_000,
         onFailure: @escaping @MainActor @Sendable (Failure) -> Void = { _ in }) {
        let (stream, continuation) = AsyncThrowingStream.makeStream(
            of: Chunk.self, bufferingPolicy: .bufferingOldest(128))
        input = continuation
        worker = Task.detached(priority: .userInitiated) {
            do {
                var converter = Converter()
                var samples = [Float]()
                func collect(_ chunk: AVAudioPCMBuffer?) throws {
                    try Task.checkCancellation()
                    try converter.process(chunk) { frames in
                        guard frames.count <= maxSamples - samples.count else { throw Failure.limit }
                        samples.append(contentsOf: frames)
                    }
                }
                for try await chunk in stream {
                    try autoreleasepool { try collect(chunk.buffer) }
                }
                try collect(nil)
                return samples
            } catch let failure as Failure {
                continuation.finish()
                if !Task.isCancelled { await onFailure(failure) }
                throw failure
            }
        }
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        guard buffer.frameLength > 0 else { return }
        guard Int(buffer.frameCapacity) * Int(buffer.format.channelCount) <= 65_536,
              buffer.format.commonFormat == .pcmFormatFloat32,
              let copy = buffer.copy() as? AVAudioPCMBuffer else {
            input.finish(throwing: Failure.format)
            return
        }
        if case .dropped = input.yield(Chunk(buffer: copy)) {
            input.finish(throwing: Failure.overload)
        }
    }

    func take() async throws -> [Float] {
        let first = drained.withLock { used in
            defer { used = true }
            return !used
        }
        guard first else { throw CancellationError() }
        input.finish()
        return try await worker.value
    }

    func cancel() {
        worker.cancel()
        input.finish()
    }

    deinit { cancel() }

    private struct Converter {
        private var source: AVAudioFormat?
        private var converter: AVAudioConverter?

        mutating func process(_ chunk: AVAudioPCMBuffer?,
                              emit: (UnsafeBufferPointer<Float>) throws -> Void) throws {
            if let chunk {
                guard source == nil || source == chunk.format,
                      chunk.format.sampleRate >= 8_000, chunk.format.channelCount > 0 else { throw Failure.format }
                source = chunk.format
            }
            guard let source else { return }
            let mono = try chunk.map { try downmix($0) }
            if source.sampleRate == 16_000 {
                if let mono {
                    try emit(UnsafeBufferPointer(start: mono.floatChannelData![0], count: Int(mono.frameLength)))
                }
                return
            }
            if converter == nil, let mono,
               let target = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1) {
                // Normal priming compensates for the sample-rate converter's
                // filter delay when we flush it at end of stream.
                converter = AVAudioConverter(from: mono.format, to: target)
            }
            guard let converter,
                  let output = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: 4096)
            else { throw Failure.format }
            var supplied = false
            while true {
                var error: NSError?
                let status = converter.convert(to: output, error: &error) { _, status in
                    guard let mono else { status.pointee = .endOfStream; return nil }
                    guard !supplied else { status.pointee = .noDataNow; return nil }
                    supplied = true
                    status.pointee = .haveData
                    return mono
                }
                guard status != .error, error == nil else { throw Failure.format }
                try emit(UnsafeBufferPointer(start: output.floatChannelData![0], count: Int(output.frameLength)))
                if status != .haveData { break }
                guard output.frameLength > 0 else { throw Failure.format }
            }
        }

        private func downmix(_ input: AVAudioPCMBuffer) throws -> AVAudioPCMBuffer {
            guard let channels = input.floatChannelData else { throw Failure.format }
            let count = Int(input.format.channelCount)
            if count == 1 && !input.format.isInterleaved { return input }
            guard let format = AVAudioFormat(standardFormatWithSampleRate: input.format.sampleRate, channels: 1),
                  let mono = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: input.frameLength),
                  let samples = mono.floatChannelData?[0] else { throw Failure.format }
            mono.frameLength = input.frameLength
            for i in 0..<Int(input.frameLength) {
                var sum: Float = 0
                for c in 0..<count { sum += channels[c][i * input.stride] }
                samples[i] = sum / Float(count)
            }
            return mono
        }
    }
}
