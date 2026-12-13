import AVFoundation
import XCTest
@testable import CiaobotMac

@MainActor
final class VoiceBoostingTests: XCTestCase {
    func testTermsPreserveSpellingAndUseOnlyThisTurnsCTCTokens() {
        let first = VoiceBoosting.context(["  BlueBird ", "bluebird", "", "unknown"]) {
            $0 == "unknown" ? [] : [10, 12]
        }
        XCTAssertEqual(first?.terms.map(\.text), ["BlueBird"])
        XCTAssertEqual(first?.terms.first?.ctcTokenIds, [10, 12])
        XCTAssertNil(first?.terms.first?.tokenIds)
        XCTAssertGreaterThanOrEqual(first?.minSimilarity ?? 0, 0.60)
        let next = VoiceBoosting.context(["GreenField"]) { _ in [7] }
        XCTAssertEqual(next?.terms.map(\.text), ["GreenField"])
        XCTAssertNil(VoiceBoosting.context([" "]) { _ in [7] })
    }

    func testVocabularyLimits() {
        let limit = String(repeating: "a", count: 100)
        let terms = [limit + "b", limit] + (0..<160).map { "Project\($0)" }
        let context = VoiceBoosting.context(terms) { _ in [1] }
        XCTAssertEqual(context?.terms.first?.text, limit)
        XCTAssertEqual(context?.terms.count, 128)
    }

    #if !DEBUG
    func testInstalledBoostingIsTurnLocal() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let path = env["TEST_FLUID_AUDIO"], let term = env["TEST_FLUID_BOOST"] else {
            throw XCTSkip("Requires a local recording and a term missed by raw Fluid")
        }
        let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat,
                                                    frameCapacity: AVAudioFrameCount(file.length)))
        try file.read(into: buffer)
        var audio = VoiceSamples()
        XCTAssertTrue(audio.append(buffer))
        let speech = FluidSpeech()
        let raw = try await speech.transcribe(audio)
        let boosted = try await speech.transcribe(audio, vocabulary: [term])
        let after = try await speech.transcribe(audio)
        XCTAssertFalse(raw.contains(term))
        XCTAssertTrue(boosted.contains(term))
        XCTAssertTrue(after == raw)
    }
    #endif
}
