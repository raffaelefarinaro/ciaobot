import AVFoundation
import XCTest
@testable import CiaobotMac

/// Replays saved recordings through the app's own recognizers and pause detector
/// for `python -m evals dictation`, which writes the job and scores the result.
/// Without a job there is nothing to replay and the test is skipped.
final class DictationRecordingsTests: XCTestCase {
    private struct Job: Decodable {
        struct Clip: Decodable { let id: String, wav: String, language: String }
        let clips: [Clip]
        let endpointModels: String
        let out: String
    }

    private struct Row: Encodable {
        struct Pause: Encodable { let t: Double, event: String, heard: String? }
        let id: String, engine: String
        var text = "", error: String?
        var seconds = 0.0
        var pauses = [Pause]()
    }

    @MainActor
    func testReplay() async throws {
        guard let path = ProcessInfo.processInfo.environment["VOICE_EVAL_JOB"] else {
            throw XCTSkip("Run through python -m evals dictation")
        }
        let job = try JSONDecoder().decode(Job.self, from: Data(contentsOf: URL(fileURLWithPath: path)))
        let models = URL(fileURLWithPath: job.endpointModels)
        // Every installed model, whichever one Settings uses.
        var decoders = [String: FluidSpeech.Decoder]()
        for model in FluidSpeechAssets.Model.allCases {
            guard let directory = await Task.detached(operation: { FluidSpeechAssets.installedURL(model) }).value else { continue }
            decoders[model.engine.rawValue] = try await FluidSpeech.load(model, from: directory).decoder()
        }
        var lines = [Data]()
        for clip in job.clips {
            let file = try AVAudioFile(forReading: URL(fileURLWithPath: clip.wav))
            let audio = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat,
                                                       frameCapacity: AVAudioFrameCount(file.length)))
            try file.read(into: audio)
            var detector = try await VoiceEndpoint.Detector(
                silero: models.appendingPathComponent("silero-vad-unified-256ms-v6.0.0.mlmodelc"),
                smartTurn: models.appendingPathComponent("smart_turn.mlmodelc"))
            var events = [(end: AVAudioFrameCount, event: VoiceEndpoint.Event)]()
            var end: AVAudioFrameCount = 0
            for part in try split(audio) { // The size of a microphone tap buffer.
                end += part.frameLength
                for event in try await detector.consume(part) { events.append((end, event)) }
            }
            for engine in ["apple", "fluid", "nano"] {
                var row = Row(id: clip.id, engine: engine)
                let clock = ContinuousClock.now
                do {
                    row.text = engine == "apple" ? try await apple(audio, clip.language) : try await decode(audio, decoders[engine])
                } catch { row.error = "\(error)" }
                row.seconds = clock.duration(to: .now) / .seconds(1)
                for (end, event) in events {
                    // Apple's live words can hold back a send; the downloaded models have none until the end.
                    let heard = engine == "apple" && event == .endpoint
                        ? try? await apple(try XCTUnwrap(copy(audio, from: 0, count: end)), clip.language) : nil
                    row.pauses.append(.init(t: Double(end) / audio.format.sampleRate, event: event.rawValue, heard: heard))
                }
                lines.append(try JSONEncoder().encode(row))
            }
        }
        try Data(lines.joined(separator: Data("\n".utf8))).write(to: URL(fileURLWithPath: job.out))
    }

    private func copy(_ audio: AVAudioPCMBuffer, from start: AVAudioFrameCount, count: AVAudioFrameCount) -> AVAudioPCMBuffer? {
        guard let part = AVAudioPCMBuffer(pcmFormat: audio.format, frameCapacity: count) else { return nil }
        part.frameLength = count
        for channel in 0..<Int(audio.format.channelCount) {
            part.floatChannelData![channel].update(from: audio.floatChannelData![channel] + Int(start), count: Int(count))
        }
        return part
    }

    private func split(_ audio: AVAudioPCMBuffer, _ size: AVAudioFrameCount = 1024) throws -> [AVAudioPCMBuffer] {
        try stride(from: 0, to: audio.frameLength, by: Int(size)).map {
            try XCTUnwrap(copy(audio, from: $0, count: min(size, audio.frameLength - $0)))
        }
    }

    private func decode(_ audio: AVAudioPCMBuffer, _ decoder: FluidSpeech.Decoder?) async throws -> String {
        struct Missing: Error, CustomStringConvertible { let description = "this model is not installed" }
        guard let decoder else { throw Missing() }
        let input = FluidInput()
        // Larger parts than the microphone's: its queue holds 128 and nothing paces this loop.
        for part in try split(audio, 32_768) { input.append(part) }
        let samples = FluidSpeech.prepare(try await input.take())
        return samples.isEmpty ? "" : try await decoder(samples)
    }

    @MainActor
    private func apple(_ audio: AVAudioPCMBuffer, _ language: String) async throws -> String {
        struct Unavailable: Error, CustomStringConvertible {
            let description = "no on-device Apple model for this language on this Mac, or it failed"
        }
        var session: LiveSpeechAnalyzer?
        let (events, output) = AsyncStream.makeStream(of: LiveSpeechAnalyzer.Event.self)
        session = await LiveSpeechAnalyzer.start(locale: Locale(identifier: language)) { output.yield($0) }
        guard let session else { throw Unavailable() }
        for part in try split(audio) { session.append(part) }
        session.finish()
        for await event in events {
            if case .final(let text) = event { return text }
            if case .error = event { break }
        }
        throw Unavailable()
    }
}
