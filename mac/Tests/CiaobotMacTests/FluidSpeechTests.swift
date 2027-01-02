import AVFoundation
import XCTest
@testable import CiaobotMac

final class FluidSpeechTests: XCTestCase {
    private final class Recorder: VoiceRecording {
        var endpoint: VoiceEndpoint?
        var mayStart: (() -> Bool)?
        var rearmed: Double?
        var finished = false
        var cancelled = false
        func rearm(after end: Double?) { rearmed = end }
        func finish() { finished = true }
        func cancel() { cancelled = true }
    }

    @MainActor
    func testVerifiedAndMissingAssetsForwardActivationAndRecordingLifecycle() async {
        for available in [true, false] {
            let started = expectation(description: "selected recognizer")
            let recorder = Recorder()
            let pending = PendingDictation(prepare: {
                guard available else { return nil }
                return { _ in "test" }
            }, start: { decoder in
                XCTAssertEqual(decoder != nil, available)
                started.fulfill()
                return recorder
            }, result: { _ in XCTFail("Unexpected early final") })
            var current = true
            pending.mayStart = { current }
            let endpoint = VoiceEndpoint(onChange: { _ in })
            pending.endpoint = endpoint
            await fulfillment(of: [started], timeout: 2)
            XCTAssertTrue(recorder.endpoint === endpoint)
            endpoint.cancel()
            current = false
            XCTAssertEqual(recorder.mayStart?(), false)
            pending.rearm(after: 1.5)
            XCTAssertEqual(recorder.rearmed, 1.5)
            pending.finish()
            XCTAssertTrue(recorder.finished)
            pending.cancel()
            XCTAssertTrue(recorder.cancelled)
        }
    }

    @MainActor
    func testModelLoadFailureSelectsAppleBeforeRecording() async {
        let selected = expectation(description: "Apple fallback")
        let pending = PendingDictation(prepare: {
            throw CocoaError(.fileReadCorruptFile)
        }, start: { decoder in
            XCTAssertNil(decoder)
            selected.fulfill()
            return Recorder()
        }, result: { _ in XCTFail("Should fall back before opening the mic") })
        await fulfillment(of: [selected], timeout: 2)
        pending.cancel()
    }

    @MainActor
    func testSlowModelLoadSelectsAppleInsteadOfWaiting() async {
        let selected = expectation(description: "Apple fallback")
        let pending = PendingDictation(prepare: {
            try await Task.sleep(for: .seconds(60))
            return { _ in "late" }
        }, waitForDeadline: {}, start: { decoder in
            XCTAssertNil(decoder)
            selected.fulfill()
            return Recorder()
        }, result: { _ in XCTFail("Should fall back before opening the mic") })
        await fulfillment(of: [selected], timeout: 2)
        pending.cancel()
    }

    @MainActor
    func testPendingVerificationHonorsFinishAndCancellationBeforeStartingEitherRecognizer() async {
        for cancel in [true, false] {
            let verified = expectation(description: "verification completed")
            var errors = [String]()
            let pending = PendingDictation(prepare: {
                verified.fulfill()
                return nil
            }, start: { _ in
                XCTFail("An ended request must never open the mic")
                return Recorder()
            }, result: { event in
                if case .error(let text) = event { errors.append(text) }
                else { XCTFail("Early finish must not emit an empty final") }
            })
            if cancel { pending.cancel() } else { pending.finish() }
            await fulfillment(of: [verified], timeout: 2)
            XCTAssertEqual(errors.count, cancel ? 0 : 1)
        }
    }

    func testShortSpokenTurnIsPaddedToFluidAudioMinimum() throws {
        let samples = Array(repeating: Float(0.2), count: 4_000)
        let padded = FluidSpeech.prepare(samples)
        XCTAssertEqual(padded.count, 16_000)
        XCTAssertEqual(Array(padded.prefix(samples.count)), samples)
        XCTAssertEqual(padded.last, 0)
    }

    func testSilenceAroundAShortWordIsRemovedForTheSecondTry() throws {
        let noise = { (count: Int) in (0..<count).map { Float($0 % 2 == 0 ? 0.002 : -0.002) } }
        let word = (0..<4_800).map { Float($0 % 2 == 0 ? 0.05 : -0.05) }
        let speech = try XCTUnwrap(FluidSpeech.withoutSilence(noise(16_000) + word + noise(64_000)))
        XCTAssertEqual(speech.count, 8_000 + 4_800 + 8_000)
        XCTAssertEqual(Array(speech[8_000..<12_800]), word)
        XCTAssertNil(FluidSpeech.withoutSilence(noise(6_400) + word + noise(9_600)), "Too little to gain")
        XCTAssertNil(FluidSpeech.withoutSilence(noise(48_000)), "Nothing stands out from the noise")
        XCTAssertNil(FluidSpeech.withoutSilence([]))
    }

    func testInstalledFluidSpeechProWithSyntheticSpeech() async throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["TEST_FLUID_SPEECH"] == "1",
                          "Requires verified local Fluid Speech Pro assets and the Samantha system voice")
        await FluidSpeech.prewarm()
        let ready = try await FluidSpeech.decoder()
        let decode = try XCTUnwrap(ready)
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID()).aiff")
        defer { try? FileManager.default.removeItem(at: url) }
        let say = Process()
        say.executableURL = URL(filePath: "/usr/bin/say")
        say.arguments = ["-v", "Samantha", "-o", url.path, "Please book a train to Zurich tomorrow morning."]
        try say.run()
        say.waitUntilExit()
        XCTAssertEqual(say.terminationStatus, 0)
        let file = try AVAudioFile(forReading: url)
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: 1024))
        let input = FluidInput()
        while file.framePosition < file.length {
            try file.read(into: buffer)
            input.append(buffer)
        }
        let turn = try await input.take()
        let text = try await decode(turn)
        print("Fluid result: \(text)")
        XCTAssertTrue(text.lowercased().contains("train"))
        XCTAssertTrue(text.lowercased().contains("tomorrow"))
    }

    func testCaptureCopiesTapMemoryAndDrainsOnlyOnceAcrossMinuteBoundary() async throws {
        let input = FluidInput()
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 16_000))
        buffer.frameLength = 16_000
        let frames = try XCTUnwrap(buffer.floatChannelData?[0])
        for second in 0...62 {
            frames.update(repeating: Float(second), count: 16_000)
            input.append(buffer)
        }
        let turn = try await input.take()
        XCTAssertEqual(turn.count, 63 * 16_000)
        XCTAssertEqual(turn.first, 0)
        XCTAssertEqual(turn.last, 62)
        input.append(buffer)
        do { _ = try await input.take(); XCTFail("Drained twice") } catch is CancellationError {}
    }

    func testRouteChangeCannotReturnTruncatedAudio() async throws {
        let input = FluidInput()
        for rate in [16_000.0, 48_000.0] {
            let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1))
            let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 32))
            buffer.frameLength = 32
            input.append(buffer)
        }
        do { _ = try await input.take(); XCTFail("Route change must fail") } catch FluidInput.Failure.format {}
    }

    func testSilenceDoesNotNeedModelOrGenerateWords() {
        XCTAssertTrue(FluidSpeech.prepare(Array(repeating: 0, count: 16_000)).isEmpty)
    }

    func testResamplesAndDownmixesSpeechOnlyOnChannelTwo() async throws {
        let input = FluidInput()
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1_024))
        buffer.frameLength = 1_024
        let channels = try XCTUnwrap(buffer.floatChannelData)
        channels[0].update(repeating: 0, count: 1_024)
        channels[1].update(repeating: 0.5, count: 1_024)
        for _ in 0..<48 { input.append(buffer) }
        let samples = try await input.take()
        XCTAssertEqual(samples.count, 16_384, accuracy: 1)
        XCTAssertEqual(samples[samples.count / 2], 0.25, accuracy: 0.01)
    }

    func testOverBudgetFailsImmediatelyAndNeverReturnsATruncatedTurn() async throws {
        let failed = expectation(description: "stop capture")
        let input = FluidInput(maxSamples: 64) { failure in
            XCTAssertEqual(failure, .limit)
            failed.fulfill()
        }
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 64))
        buffer.frameLength = 64
        input.append(buffer)
        input.append(buffer)
        await fulfillment(of: [failed], timeout: 2)
        do { _ = try await input.take(); XCTFail("Returned truncated turn") } catch FluidInput.Failure.limit {}
    }
}
