import AVFoundation
import CoreML
import FluidAudio
import os

/// One detector per recording. The tap owns the original PCM only until append returns.
final class VoiceEndpoint: @unchecked Sendable {
    enum Event: String {
        case endpoint, continued, endpointConfirmed, endpointFailed
    }
    private struct Chunk: @unchecked Sendable {
        let buffer: AVAudioPCMBuffer
        let captured = ContinuousClock.now
    }

    enum Failure: Error { case format, model }

    private let input: AsyncStream<Chunk>.Continuation
    private let worker: Task<Void, Never>
    private let stopped = OSAllocatedUnfairLock(initialState: false)
    private let onChange: @MainActor @Sendable (Event) -> Void

    init(onChange: @escaping @MainActor @Sendable (Event) -> Void) {
        self.onChange = onChange
        let (stream, continuation) = AsyncStream.makeStream(
            of: Chunk.self, bufferingPolicy: .bufferingOldest(32))
        input = continuation
        worker = Task.detached(priority: .userInitiated) { [stopped] in
            do {
                var detector = try await Detector(silero: VoiceEndpointAssets.silero,
                                                  smartTurn: VoiceEndpointAssets.smartTurn)
                for await chunk in stream {
                    for change in try await detector.consume(chunk.buffer) {
                        await MainActor.run {
                            // Never start the web grace timer on a stale backlog.
                            guard !stopped.withLock({ $0 }),
                                  change == .continued || chunk.captured.duration(to: .now) < .milliseconds(300)
                            else { return }
                            onChange(change)
                        }
                    }
                }
            } catch {
                continuation.finish()
                await MainActor.run {
                    if Self.stop(stopped) { onChange(.endpointFailed) }
                }
            }
        }
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        guard buffer.frameLength > 0, !stopped.withLock({ $0 }) else { return }
        // At most 32 queued copies of 256 KiB. A gap could conceal resumed speech.
        guard buffer.format.commonFormat == .pcmFormatFloat32,
              Int(buffer.frameCapacity) * Int(buffer.format.channelCount) <= 65_536,
              let copy = buffer.copy() as? AVAudioPCMBuffer,
              case .enqueued = input.yield(Chunk(buffer: copy)) else {
            if Self.stop(stopped) {
                worker.cancel()
                input.finish()
                Task { @MainActor [onChange] in onChange(.endpointFailed) }
            }
            return
        }
    }

    private static func stop(_ flag: OSAllocatedUnfairLock<Bool>) -> Bool {
        flag.withLock { stopped in
            defer { stopped = true }
            return !stopped
        }
    }

    func cancel() {
        _ = Self.stop(stopped)
        worker.cancel()
        input.finish()
    }

    deinit { cancel() }

    /// The models and the gate, without the microphone: saved recordings replay through the same steps.
    struct Detector {
        private let vad: VadManager
        private let turn: MLModel
        private var state: VadStreamState
        private var audio = Audio()
        private var gate = Gate()
        private var history = [Float]()

        init(silero: URL, smartTurn: URL) async throws {
            // Only the preloaded-model initializer bypasses FluidAudio's downloader.
            let config = MLModelConfiguration()
            config.computeUnits = .cpuAndNeuralEngine
            vad = VadManager(vadModel: try MLModel(contentsOf: silero, configuration: config))
            state = await vad.makeStreamState()
            turn = try MLModel(contentsOf: smartTurn, configuration: config)
        }

        mutating func consume(_ buffer: AVAudioPCMBuffer) async throws -> [Event] {
            try Task.checkCancellation()
            var changes = [Event]()
            for frame in try autoreleasepool(invoking: { try audio.consume(buffer) }) {
                try Task.checkCancellation()
                let result = try await vad.processStreamingChunk(frame, state: state)
                state = result.state
                history.append(contentsOf: frame)
                if history.count > VoiceEndpoint.windowSize {
                    history.removeFirst(history.count - VoiceEndpoint.windowSize)
                }
                let change = try gate.observe(speech: result.probability) {
                    try autoreleasepool { try VoiceEndpoint.score(turn, history) }
                }
                if let change { changes.append(change) }
            }
            return changes
        }
    }

    struct Gate {
        private var previous: Float = 0
        private var quiet = 0
        private var armed = false
        private var ready = false

        // Silero emits one probability per 4096 samples (256 ms). Ambiguous
        // frames break silence immediately, but only two in a row with a clear
        // one among them establish speech: a short word rarely fills both.
        mutating func observe(speech: Float, completion: () throws -> Float) throws -> Event? {
            guard (0...1).contains(speech) else { throw Failure.model }
            if speech >= 0.35 {
                quiet = 0
                if previous >= 0.35, max(previous, speech) >= 0.8 { armed = true }
                previous = speech
                if ready {
                    ready = false
                    return .continued
                }
            } else {
                previous = 0
                if ready {
                    // A wall clock cannot tell whether the tap has actually
                    // processed renewed speech. Require five fresh quiet
                    // frames (1.28 s) covering the page's 900 ms grace period.
                    quiet += VadManager.chunkSize
                    if quiet == 5 * VadManager.chunkSize { return .endpointConfirmed }
                    return nil
                }
                guard armed else { return nil }
                quiet += VadManager.chunkSize
                if quiet >= VadManager.sampleRate {
                    // The score moves from frame to frame, so one low result is
                    // not final. Stop after eight quiet frames (2 s), or a long
                    // pause inside a sentence would end up being sent.
                    let probability = try completion()
                    guard (0...1).contains(probability) else { throw Failure.model }
                    armed = probability < 0.8 && quiet < 8 * VadManager.chunkSize
                    if probability >= 0.8 {
                        ready = true
                        quiet = 0
                        return .endpoint
                    }
                }
            }
            return nil
        }
    }

    static let windowSize = 128_000

    static func window(_ history: [Float]) throws -> MLMultiArray {
        let input = try MLMultiArray(shape: [1, NSNumber(value: windowSize)], dataType: .float32)
        let tail = history.suffix(windowSize)
        let padding = windowSize - tail.count
        input.withUnsafeMutableBufferPointer(ofType: Float.self) { samples, _ in
            samples.baseAddress!.update(repeating: 0, count: padding)
            tail.withUnsafeBufferPointer { source in
                if let base = source.baseAddress {
                    samples.baseAddress!.advanced(by: padding).update(from: base, count: source.count)
                }
            }
        }
        return input
    }

    private static func score(_ model: MLModel, _ history: [Float]) throws -> Float {
        let features = try MLDictionaryFeatureProvider(dictionary: ["audio": window(history)])
        let output = try model.prediction(from: features)
        guard let value = output.featureValue(for: "probability")?.multiArrayValue,
              value.count == 1 else { throw Failure.model }
        return value[0].floatValue
    }

    struct Audio {
        private var converter: AVAudioConverter?
        private var pending = [Float]()

        mutating func consume(_ input: AVAudioPCMBuffer) throws -> [[Float]] {
            if converter == nil {
                guard input.format.sampleRate >= 8_000,
                      let target = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)
                else { throw Failure.format }
                converter = AVAudioConverter(from: input.format, to: target)
                converter?.downmix = true
            }
            guard let converter, converter.inputFormat == input.format,
                  let output = AVAudioPCMBuffer(pcmFormat: converter.outputFormat,
                                                frameCapacity: AVAudioFrameCount(VadManager.chunkSize))
            else { throw Failure.format }
            var frames = [[Float]]()
            var supplied = false
            while true {
                var error: NSError?
                let status = converter.convert(to: output, error: &error) { _, status in
                    guard !supplied else { status.pointee = .noDataNow; return nil }
                    supplied = true
                    status.pointee = .haveData
                    return input
                }
                guard status != .error, error == nil, let data = output.floatChannelData?[0]
                else { throw Failure.format }
                let samples = UnsafeBufferPointer(start: data, count: Int(output.frameLength))
                guard samples.allSatisfy(\.isFinite) else { throw Failure.format }
                pending.append(contentsOf: samples)
                if pending.count >= VadManager.chunkSize {
                    frames.append(Array(pending.prefix(VadManager.chunkSize)))
                    pending.removeFirst(VadManager.chunkSize)
                }
                if status != .haveData { return frames }
                guard !samples.isEmpty else { throw Failure.format }
            }
        }
    }
}
