import AVFoundation
import CoreML
import XCTest
@testable import CiaobotMac

final class VoiceEndpointTests: XCTestCase {
    func testRequiresSustainedSpeechAndUninterruptedSecondOfQuiet() throws {
        var gate = VoiceEndpoint.Gate()
        for speech: Float in [0, 0.9, 0, 0, 0, 0, 0.9, 0.9, 0, 0, 0, 0.4, 0, 0, 0] {
            XCTAssertNil(try gate.observe(speech: speech) { XCTFail("Premature inference"); return 1 })
        }
        XCTAssertEqual(try gate.observe(speech: 0) { 0.95 }, .endpoint)
        XCTAssertNil(try gate.observe(speech: 0) { XCTFail("Duplicate inference"); return 1 })
        XCTAssertEqual(try gate.observe(speech: 0.5) { 1 }, .continued)
        XCTAssertNil(try gate.observe(speech: 0.9) { 1 })
    }

    func testSoftSpeechNeedsOneClearFrameNextToAnother() throws {
        for (word, heard) in [([0.4, 0.8], true), ([0.8, 0.4], true), ([0.7, 0.7], false),
                              ([0.3, 0.9], false), ([0.9], false)] as [([Float], Bool)] {
            var gate = VoiceEndpoint.Gate()
            var events = [VoiceEndpoint.Event]()
            for speech in word + [0, 0, 0, 0] {
                if let event = try gate.observe(speech: speech, completion: { 1 }) { events.append(event) }
            }
            XCTAssertEqual(events, heard ? [.endpoint] : [], "\(word)")
        }
    }

    func testLowScoreIsCheckedAgainDuringTheSamePause() throws {
        var gate = VoiceEndpoint.Gate()
        for speech: Float in [1, 1, 0, 0, 0, 0] {
            XCTAssertNil(try gate.observe(speech: speech) { 0.77 })
        }
        XCTAssertEqual(try gate.observe(speech: 0) { 0.95 }, .endpoint)
        for _ in 0..<4 { XCTAssertNil(try gate.observe(speech: 0) { XCTFail("Duplicate inference"); return 1 }) }
        XCTAssertEqual(try gate.observe(speech: 0) { 1 }, .endpointConfirmed)
    }

    func testUnfinishedPauseStaysClosedUntilNewSpeech() throws {
        var gate = VoiceEndpoint.Gate()
        var calls = 0
        for speech: Float in [1, 1] + Array(repeating: 0, count: 12) + [1, 1, 0, 0, 0] {
            XCTAssertNil(try gate.observe(speech: speech) { calls += 1; return 0.7 })
        }
        XCTAssertEqual(calls, 5)
        XCTAssertEqual(try gate.observe(speech: 0) { 0.9 }, .endpoint)
        XCTAssertEqual(try gate.observe(speech: 1) { 0 }, .continued)
    }

    func testConfirmationRequiresFiveMoreQuietFramesAndNeverRepeats() throws {
        for resumed in [true, false] {
            var gate = VoiceEndpoint.Gate()
            for value: Float in [1, 1, 0, 0, 0] {
                XCTAssertNil(try gate.observe(speech: value) { 1 })
            }
            XCTAssertEqual(try gate.observe(speech: 0) { 1 }, .endpoint)
            for _ in 0..<4 { XCTAssertNil(try gate.observe(speech: 0) { 1 }) }
            XCTAssertEqual(try gate.observe(speech: resumed ? 0.6 : 0) { 1 },
                           resumed ? .continued : .endpointConfirmed)
            for _ in 0..<6 { XCTAssertNil(try gate.observe(speech: 0) { 1 }) }
        }
    }

    func testInvalidModelOutputsThrow() throws {
        var gate = VoiceEndpoint.Gate()
        XCTAssertThrowsError(try gate.observe(speech: .nan) { 1 })
        for speech: Float in [1, 1, 0, 0, 0] {
            XCTAssertNil(try gate.observe(speech: speech) { 1 })
        }
        XCTAssertThrowsError(try gate.observe(speech: 0) { .infinity })
    }

    func testSmartTurnInputLeftPadsAndKeepsLatestEightSeconds() throws {
        let short = try VoiceEndpoint.window([0.25, -0.5])
        XCTAssertEqual(short.shape, [1, 128_000])
        XCTAssertEqual(short.dataType, .float32)
        XCTAssertEqual(short[0], 0)
        XCTAssertEqual(short[127_997], 0)
        XCTAssertEqual(short[127_998], 0.25)
        XCTAssertEqual(short[127_999], -0.5)
        let long = try VoiceEndpoint.window((0...128_000).map { Float($0) })
        XCTAssertEqual(long[0], 1)
        XCTAssertEqual(long[127_999], 128_000)
    }

    func testStreamingResampleAndChunkBoundaries() throws {
        for rate in [16_000.0, 48_000.0] {
            var audio = VoiceEndpoint.Audio()
            let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: rate, channels: 2))
            let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1000))
            buffer.frameLength = 1000
            for channel in 0..<2 {
                buffer.floatChannelData![channel].update(repeating: 0.25, count: 1000)
            }
            var frames = [[Float]]()
            for _ in 0..<Int(rate / 1000) {
                frames += try audio.consume(buffer)
            }
            XCTAssertEqual(frames.count, 3)
            for frame in frames {
                XCTAssertEqual(frame.count, 4096)
                XCTAssertEqual(frame[100], 0.25, accuracy: 0.01)
            }
        }
    }
}
