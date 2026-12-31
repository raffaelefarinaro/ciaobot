import AVFoundation
import XCTest
@testable import CiaoPhonon

final class SpeechTests: XCTestCase {
    @MainActor
    func testBuiltInVoiceSwitching() async throws {
        // Exercise the real decoder without downloading an optional checkpoint.
        // Give the bundled model two names with distinct existing LUT conditions.
        let source = try await Assets.directory()
        let fm = FileManager.default
        let directory = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: directory) }
        for file in ["model.q8.gguf", "tokenizer.json"] {
            try fm.createSymbolicLink(at: directory.appendingPathComponent(file),
                                      withDestinationURL: source.appendingPathComponent(file))
        }
        let data = try Data(contentsOf: source.appendingPathComponent("config.json"))
        var config = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        config["voices"] = [
            ["name": "First", "conditions": ["num_speakers": "1"]],
            ["name": "Second", "conditions": ["num_speakers": "2"]],
        ]
        try JSONSerialization.data(withJSONObject: config).write(to: directory.appendingPathComponent("config.json"))

        func samples(_ voice: String?) async throws -> [Float] {
            var pcm = [Float]()
            try await PhononSpeech.render("Hello.", directory: directory, language: "en", voice: voice) { buffer in
                if pcm.isEmpty {
                    pcm = Array(UnsafeBufferPointer(start: buffer.floatChannelData![0], count: Int(buffer.frameLength)))
                }
            }
            return pcm
        }
        let first = try await samples(nil)
        let second = try await samples("Second")
        let restored = try await samples("First")
        XCTAssertFalse(first.isEmpty)
        XCTAssertFalse(second.isEmpty)
        // Parallel floating-point reductions can vary slightly across runs.
        func distance(_ frame: [Float]) -> Float {
            zip(first, frame).reduce(0) { $0 + abs($1.0 - $1.1) }
        }
        XCTAssertEqual(first.count, restored.count)
        XCTAssertLessThan(distance(restored) * 10, distance(second))
        for invalid in ["first", "First\0suffix"] {
            do {
                _ = try await samples(invalid)
                XCTFail("Reused the previous decoder for an invalid voice")
            } catch let error as CocoaError {
                XCTAssertEqual(error.code, .fileReadCorruptFile)
            }
        }
    }

    @MainActor
    func testOptionalCheckpointsAndLanguageSwitching() async throws {
        guard let root = ProcessInfo.processInfo.environment["PHONON_TEST_MODELS"] else {
            throw XCTSkip("Set PHONON_TEST_MODELS to a directory of local Q8 fixtures")
        }
        for (name, language, text) in [
            ("Phonon-13.3M", "en", "Your coffee is ready."),
            ("Phonon-40M-English", "en", "Your coffee is ready."),
            ("Phonon-40M-Multilingual", "fr", "Votre café est prêt."),
            ("Phonon-40M-Multilingual", "es", "Tu café está listo."),
        ] {
            var frames = 0
            var peak: Float = 0
            let directory = URL(fileURLWithPath: root).appendingPathComponent(name)
            try await PhononSpeech.render(text, directory: directory, language: language) { buffer in
                XCTAssertEqual(buffer.format.sampleRate, 24000)
                frames += Int(buffer.frameLength)
                for sample in UnsafeBufferPointer(start: buffer.floatChannelData![0], count: Int(buffer.frameLength)) {
                    peak = max(peak, abs(sample))
                }
            }
            XCTAssertGreaterThan(frames, 12000, name)
            XCTAssertGreaterThan(peak, 0.001, name)
        }
        let multilingual = URL(fileURLWithPath: root).appendingPathComponent("Phonon-40M-Multilingual")
        do {
            try await PhononSpeech.render("Buongiorno.", directory: multilingual, language: "it") { _ in
                XCTFail("Reused the Spanish decoder for an unsupported language")
            }
            XCTFail("Expected the checkpoint to reject Italian")
        } catch let error as CocoaError {
            XCTAssertEqual(error.code, .fileReadCorruptFile)
        }
    }

    @MainActor
    func testRealQ8CancellationAndReuse() async throws {
        var received = 0
        let interrupted = Task { @MainActor in
            try await PhononSpeech.render("Hello, how are you? This should never finish.") { _ in
                received += 1
                withUnsafeCurrentTask { $0?.cancel() }
            }
        }
        do {
            try await interrupted.value
            XCTFail("Expected cancellation")
        } catch is CancellationError {}
        XCTAssertEqual(received, 1)

        var frames = 0
        var previousLength: AVAudioFrameCount?
        var peak: Float = 0
        let start = ContinuousClock.now
        try await PhononSpeech.render("Your coffee is ready. See you tomorrow.") { buffer in
            if frames == 0 { print("First warm frame:", start.duration(to: .now)) }
            XCTAssertEqual(buffer.format.sampleRate, 24000)
            // Only the last decoder buffer may end early after tail trimming.
            if let previousLength { XCTAssertEqual(previousLength, 1920) }
            XCTAssertTrue((1...1920).contains(buffer.frameLength))
            previousLength = buffer.frameLength
            frames += Int(buffer.frameLength)
            for sample in UnsafeBufferPointer(start: buffer.floatChannelData![0], count: Int(buffer.frameLength)) {
                peak = max(peak, abs(sample))
            }
        }
        print("Generated", Double(frames) / 24000, "seconds in", start.duration(to: .now))
        XCTAssertGreaterThan(frames, 24000)
        XCTAssertGreaterThan(peak, 0.001)
    }

    func testShortSentencesShareOnePromptThroughByteLimit() {
        XCTAssertEqual(PhononSpeech.prompts("Ready?\0Go!"), ["Ready? Go!"])
        let tail = String(repeating: "é", count: 156) + "."
        let text = "Ready? " + tail
        XCTAssertEqual(text.utf8.count, 320)
        XCTAssertEqual(PhononSpeech.prompts(text), [text])
        XCTAssertEqual(PhononSpeech.prompts(text + "!"), ["Ready?", tail + "!"])
    }

    func testLeadSentenceAndBoundedRemainder() {
        let tail = String(repeating: "Read this next. ", count: 120)
        let prompts = PhononSpeech.prompts("Dr. Smith is ready! " + tail)
        XCTAssertEqual(prompts.first, "Dr. Smith is ready!")
        XCTAssertEqual(prompts.dropFirst().joined(separator: " "), String(tail.dropLast()))
        XCTAssertTrue(prompts.allSatisfy { $0.utf8.count <= 320 })
        XCTAssertEqual(PhononSpeech.prompts("Keep\0reading"), ["Keep reading"])
        XCTAssertEqual(PhononSpeech.prompts(String(repeating: "é", count: 321)).map(\.utf8.count), [320, 320, 2])
    }
}
