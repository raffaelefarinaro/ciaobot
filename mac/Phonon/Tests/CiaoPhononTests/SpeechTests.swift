import XCTest
@testable import CiaoPhonon

final class SpeechTests: XCTestCase {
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
        var peak: Float = 0
        let start = ContinuousClock.now
        try await PhononSpeech.render("Your coffee is ready. See you tomorrow.") { buffer in
            if frames == 0 { print("First warm frame:", start.duration(to: .now)) }
            XCTAssertEqual(buffer.format.sampleRate, 24000)
            XCTAssertEqual(buffer.frameLength, 1920)
            frames += Int(buffer.frameLength)
            for sample in UnsafeBufferPointer(start: buffer.floatChannelData![0], count: Int(buffer.frameLength)) {
                peak = max(peak, abs(sample))
            }
        }
        print("Generated", Double(frames) / 24000, "seconds in", start.duration(to: .now))
        XCTAssertGreaterThan(frames, 24000)
        XCTAssertGreaterThan(peak, 0.001)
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
