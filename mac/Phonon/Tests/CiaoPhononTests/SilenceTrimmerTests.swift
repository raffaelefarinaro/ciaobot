import AVFoundation
import XCTest
@testable import CiaoPhonon

final class SilenceTrimmerTests: XCTestCase {
    private let format = AVAudioFormat(standardFormatWithSampleRate: 24_000, channels: 1)!

    private func buffer(_ samples: ArraySlice<Float>) -> AVAudioPCMBuffer {
        let frames = AVAudioFrameCount(samples.count)
        let pcm = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames)!
        pcm.frameLength = frames
        samples.withUnsafeBufferPointer {
            pcm.floatChannelData![0].update(from: $0.baseAddress!, count: $0.count)
        }
        return pcm
    }

    private func render(_ samples: [Float], chunk: Int = 1920) -> [Float] {
        var trim = SilenceTrimmer()
        var output: [AVAudioPCMBuffer] = []
        for start in stride(from: 0, to: samples.count, by: chunk) {
            output += trim.append(buffer(samples[start...].prefix(chunk)))
        }
        output += trim.finish()
        XCTAssertTrue(trim.finish().isEmpty)
        return output.flatMap {
            XCTAssertGreaterThan($0.frameLength, 0)
            return Array(UnsafeBufferPointer(start: $0.floatChannelData![0], count: Int($0.frameLength)))
        }
    }

    func testImmediateSpeechAndBoundedQuietQueue() {
        var trim = SilenceTrimmer()
        let speech = buffer([Float](repeating: 0.2, count: 1920)[...])
        XCTAssertTrue(trim.append(speech).first === speech)
        var emitted = 0
        for _ in 0..<50 {
            emitted += trim.append(buffer([Float](repeating: 0, count: 1920)[...])).count
        }
        XCTAssertEqual(emitted, 37)
        XCTAssertEqual(trim.finish().map(\.frameLength), [960])
    }

    func testPausesAndLeadingQuietSurviveAcrossIrregularBuffers() {
        let quiet = [Float](repeating: 0.0004, count: 36_000)
        let speech = [Float](repeating: -0.15, count: 240)
        let input = quiet + speech + quiet + speech
        XCTAssertEqual(render(input, chunk: 617), input)
        XCTAssertEqual(render(input + quiet), input + quiet.prefix(12_000))
    }

    func testWindowRMSAndPartialFlush() {
        var input = [Float](repeating: 0, count: 240)
        input[0] = 0.016 // RMS above -60 dBFS
        input += [Float](repeating: 0, count: 6_017)
        input[240] = 0.015 // RMS below -60 dBFS
        XCTAssertEqual(render(input, chunk: 113), Array(input.prefix(240 + 2_880)))
        input[input.count - 1] = 0.01 // audible in the last 17 samples
        XCTAssertEqual(render(input, chunk: 113), input)
    }

    func testSilentAndShortInputs() {
        for count in [0, 1, 2_879, 2_880, 2_881, 26_880, 26_881] {
            let input = [Float](repeating: 0, count: count)
            XCTAssertEqual(render(input).count, min(count, max(2_880, count - 24_000)))
        }
    }

    private func speechWindows(_ samples: [Float]) -> [Int] {
        stride(from: 0, to: samples.count, by: 240).filter { start in
            let window = samples[start...].prefix(240)
            return window.reduce(0.0) { $0 + Double($1) * Double($1) } >= Double(window.count) * 1e-6
        }
    }

    @MainActor
    func testTobyTrimsBetweenPrompts() async throws {
        let first = "Your coffee is ready."
        let second = "See you tomorrow."
        // Cross the byte limit without making the decoder read a long fixture.
        let text = first + String(repeating: " ", count: 320) + second
        XCTAssertEqual(PhononSpeech.prompts(text), [first, second])

        var boundary = 0
        try await PhononSpeech.render(first) { boundary += Int($0.frameLength) }
        var samples: [Float] = []
        try await PhononSpeech.render(text) { pcm in
            samples.append(contentsOf: UnsafeBufferPointer(start: pcm.floatChannelData![0],
                                                          count: Int(pcm.frameLength)))
        }
        let windows = speechWindows(samples)
        let end = try XCTUnwrap(windows.last { $0 < boundary }) + 240
        let next = try XCTUnwrap(windows.first { $0 >= boundary })
        print("Toby inter-prompt quiet: \(next - end) samples (\((next - end) / 24) ms)")
        XCTAssertEqual(boundary - end, 2_880)
        XCTAssertEqual(samples.count - (try XCTUnwrap(windows.last) + 240), 2_880)

        // A missing first flush would leave extra decoder padding before prompt two.
        var secondSamples: [Float] = []
        try await PhononSpeech.render(second) { pcm in
            secondSamples.append(contentsOf: UnsafeBufferPointer(start: pcm.floatChannelData![0],
                                                                count: Int(pcm.frameLength)))
        }
        XCTAssertEqual(next - boundary, try XCTUnwrap(speechWindows(secondSamples).first))
    }

    @MainActor
    func testTobyCancellationThenTrimmedPlayback() async throws {
        var callbacks = 0
        do {
            try await PhononSpeech.render("One. Two. Three.") { _ in
                callbacks += 1
                withUnsafeCurrentTask { $0?.cancel() }
            }
            XCTFail("Expected cancellation")
        } catch is CancellationError {}
        XCTAssertEqual(callbacks, 1)

        var samples: [Float] = []
        try await PhononSpeech.render("Your coffee is ready. See you tomorrow.") { pcm in
            samples.append(contentsOf: UnsafeBufferPointer(start: pcm.floatChannelData![0],
                                                          count: Int(pcm.frameLength)))
        }
        let lastSpeech = try XCTUnwrap(speechWindows(samples).last)
        let tail = samples.count - lastSpeech - 240
        print("Toby: \(samples.count / 24) ms, trailing quiet: \(tail / 24) ms")
        XCTAssertEqual(tail, 2_880)
    }
}
