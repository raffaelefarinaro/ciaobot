import AVFoundation
import WebKit
import XCTest
@testable import Ciaobot

final class VoiceTests: XCTestCase {
    @MainActor
    func testFluidCapabilitiesOnlyInMainFrameAtDocumentStart() {
        let controller = WKUserContentController()
        VoiceBridge.installCapabilities(in: controller)
        guard FluidSpeech.available() else {
            XCTAssertTrue(controller.userScripts.isEmpty)
            return
        }
        XCTAssertEqual(controller.userScripts.count, 1)
        let script = controller.userScripts.first
        XCTAssertEqual(script?.injectionTime, .atDocumentStart)
        XCTAssertEqual(script?.isForMainFrameOnly, true)
        XCTAssertEqual(script?.source.contains("window.ciaoFluidSpeechPro = true"), true)
        XCTAssertEqual(script?.source.contains("window.ciaoVoiceTextProcessing = true"), true)
        #if DEBUG
        XCTAssertEqual(script?.source.contains("window.ciaoVoiceBoosting = true"), false)
        #else
        XCTAssertEqual(script?.source.contains("window.ciaoVoiceBoosting = true"), VoiceBoosting.available())
        #endif
    }

    @MainActor
    func testInstalledFluidSpeechPro() async throws {
        guard let url = Bundle(for: VoiceTests.self).url(forResource: "fluid-smoke", withExtension: "aiff") else {
            throw XCTSkip("Requires local model and TEST_FLUID_SPEECH=YES")
        }
        XCTAssertTrue(FluidSpeech.available())
        let file = try AVAudioFile(forReading: url)
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat,
                                                    frameCapacity: AVAudioFrameCount(file.length)))
        try file.read(into: buffer)
        let input = DictationInput(capture: true) { _ in }
        input.append(buffer)
        let audio = try XCTUnwrap(input.takeCapture())
        let decoder = FluidFinal()
        var final = ""
        let task = decoder.start(audio, aliases: ["tomorrow": "Wednesday"], vocabulary: ["meeting"]) {
            final = $0 ?? ""
        }
        await task.value
        XCTAssertTrue(final.localizedCaseInsensitiveContains("meeting for Wednesday"), final)
    }

    @MainActor
    func testFluidAppliesSpokenEditsAndAliasesOnlyToValidFinal() async {
        let decoder = FluidFinal()
        var results: [String?] = []
        for raw in ["  ", "Old. Scratch that.", "Old. Scratch that. Hello there."] {
            let task = decoder.start(VoiceSamples(), aliases: ["there": "Raffa"], vocabulary: ["Raffa"],
                                     transcribe: { _, terms in
                XCTAssertEqual(terms, ["Raffa"])
                return raw
            }) {
                results.append($0)
            }
            await task.value
        }
        XCTAssertEqual(results, [nil, "", "Hello Raffa."])
    }

    func testFluidOptionsBoundAliases() throws {
        let key = String(repeating: "a", count: 100)
        var pairs = Dictionary(uniqueKeysWithValues: (0..<63).map { ("key\($0)", "value") })
        pairs[key] = key
        let options = try XCTUnwrap(FluidOptions(["recognizer": "fluid", "aliases": pairs]))
        XCTAssertTrue(options.requested)
        XCTAssertEqual(options.aliases, pairs)
        XCTAssertEqual(FluidOptions([:])?.requested, false)
        XCTAssertNil(FluidOptions(["aliases": ["a": "b"]]))
        XCTAssertNil(FluidOptions(["recognizer": "fluid", "aliases": ["x": 1]]))
        XCTAssertNil(FluidOptions(["recognizer": "fluid", "aliases": ["": key]]))
        XCTAssertNil(FluidOptions(["recognizer": "fluid", "aliases": [key: ""]]))
        XCTAssertNil(FluidOptions(["recognizer": "fluid", "aliases": [key + "x": key]]))
        XCTAssertNil(FluidOptions(["recognizer": "fluid", "aliases": [key: key + "x"]]))
        pairs["extra"] = "too many"
        XCTAssertNil(FluidOptions(["recognizer": "fluid", "aliases": pairs]))
        XCTAssertNil(FluidOptions(["recognizer": "cloud"]))
    }

    func testFluidVocabularyIsOptionalAndBounded() throws {
        let term = String(repeating: "x", count: 100)
        let terms = Array(repeating: term, count: 128)
        let options = try XCTUnwrap(FluidOptions(["recognizer": "fluid", "vocabulary": terms]))
        XCTAssertEqual(options.vocabulary, terms)
        for language in ["auto", "en", "en-GB", "it-IT", "de", "eng"] {
            let parsed = try XCTUnwrap(FluidOptions(["recognizer": "fluid", "language": language,
                                                     "vocabulary": terms, "aliases": ["a": "b"]]))
            XCTAssertEqual(parsed.vocabulary, ["auto", "en", "en-GB"].contains(language) ? terms : [])
            XCTAssertTrue(parsed.requested)
            XCTAssertEqual(parsed.aliases, ["a": "b"])
        }
        XCTAssertNil(FluidOptions(["recognizer": "apple", "vocabulary": terms]))
        for invalid in [terms + ["extra"], [""], [term + "x"]] {
            XCTAssertNil(FluidOptions(["recognizer": "fluid", "vocabulary": invalid]))
        }
    }

    @MainActor
    func testFluidTimeoutAndCancellationDiscardLateDecode() async {
        for cancel in [true, false] {
            let decoder = FluidFinal()
            var results: [String?] = []
            let task = decoder.start(VoiceSamples(), aliases: [:], timeout: .zero, transcribe: { _, _ in
                try? await Task.sleep(for: .seconds(1))
                return "late"
            }) { results.append($0) }
            if cancel { decoder.cancel() }
            await task.value
            XCTAssertEqual(results, cancel ? [] : [nil])
        }
    }

    @MainActor
    func testReplacementIgnoresNoncooperativePriorDecoder() async {
        let decoder = FluidFinal()
        let started = expectation(description: "Prior decoder started")
        var resume: CheckedContinuation<String, Never>?
        var results: [String?] = []
        let old = decoder.start(VoiceSamples(), aliases: [:], transcribe: { _, _ in
            await withCheckedContinuation {
                resume = $0
                started.fulfill()
            }
        }) { results.append($0) }
        await fulfillment(of: [started], timeout: 2)
        let current = decoder.start(VoiceSamples(), aliases: [:], transcribe: { _, _ in "new" }) {
            results.append($0)
        }
        resume?.resume(returning: "old")
        await old.value
        await current.value
        XCTAssertEqual(results, ["new"])
    }

    func testFluidInvalidatesEntireCaptureOnRateChange() {
        let input = DictationInput(capture: true) { _ in }
        for rate in [24000.0, 48000, 24000] {
            let format = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1)!
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1)!
            buffer.frameLength = 1
            input.append(buffer)
        }
        XCTAssertNil(input.takeCapture())
    }

    func testPhononSelectionAndSpeed() {
        #if targetEnvironment(simulator)
        XCTAssertFalse(PhononPlayback.supports(language: "en-US"))
        #endif
        XCTAssertFalse(PhononPlayback.supports(language: "it-IT"))
        XCTAssertEqual(PhononPlayback.rate(output: nil, speed: 3, supported: true), 2)
        XCTAssertEqual(PhononPlayback.rate(output: "phonon", speed: 0.1, supported: true), 0.5)
        XCTAssertNil(PhononPlayback.rate(output: "apple", speed: 1, supported: true))
        XCTAssertNil(PhononPlayback.rate(output: nil, speed: 1, supported: false))
    }

    @MainActor
    func testPhononFallsBackOnlyBeforeAudio() async {
        let format = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1)!
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1)!
        for frames: AVAudioFrameCount in [0, 1] {
            buffer.frameLength = frames
            var received = 0
            let result = await PhononPlayback.stream { send in
                send(buffer)
                throw CocoaError(.fileReadCorruptFile)
            } receive: { _ in received += 1 }
            XCTAssertEqual(received, Int(frames))
            XCTAssertEqual(result, frames == 0 ? .fallback : .finish)
        }
    }

    @MainActor
    func testCancelledPhononIgnoresLateAudioAndErrors() async {
        let task = Task { @MainActor in
            await PhononPlayback.stream { send in
                withUnsafeCurrentTask { $0?.cancel() }
                let format = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1)!
                let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1)!
                buffer.frameLength = 1
                send(buffer)
                throw CancellationError()
            } receive: { _ in XCTFail("Played after stop") }
        }
        let result = await task.value
        XCTAssertEqual(result, .cancelled)
    }

    func testPlaybackControlsDuringInterruptDelivery() {
        let promoted = PlaybackPhase(speaking: false, conversational: true)
        XCTAssertEqual(promoted.control("stop"), .end)
        XCTAssertEqual(promoted.control("monitor", enabled: false), .end)
        XCTAssertNil(promoted.control("monitor", enabled: true))
        let speaking = PlaybackPhase(speaking: true, conversational: true)
        XCTAssertEqual(speaking.control("monitor", enabled: false), .monitor(false))
        XCTAssertEqual(speaking.control("monitor", enabled: true), .monitor(true))
        let standalone = PlaybackPhase(speaking: true, conversational: false)
        XCTAssertNil(standalone.control("monitor", enabled: true))
        XCTAssertNil(standalone.control("monitor", enabled: false))
        XCTAssertEqual(standalone.control("stop"), .end)
        let dictating = PlaybackPhase(speaking: false, conversational: false)
        XCTAssertNil(dictating.control("monitor", enabled: false))
        XCTAssertNil(dictating.control("stop"))
    }

    @MainActor
    func testRejectedFinalAndTransientErrorRearmUntilRetryLimit() async {
        let recovery = MonitorRecovery()
        var starts = 0
        recovery.restart(failed: false) { starts += 1 }
        XCTAssertEqual(starts, 1)
        let retry = recovery.restart(failed: true) { starts += 1 }
        XCTAssertEqual(starts, 1)
        await retry?.value
        XCTAssertEqual(starts, 2)
        for _ in 0..<5 { recovery.restart(failed: false) { starts += 1 } }
        XCTAssertEqual(starts, 3)
        recovery.reset()
        recovery.restart(failed: false) { starts += 1 }
        XCTAssertEqual(starts, 4)
    }

    @MainActor
    func testMuteOrPlaybackEndCancelsPendingRestart() async {
        let recovery = MonitorRecovery()
        let retry = recovery.restart(failed: true) { XCTFail("Opened mic after stop") }
        recovery.reset()
        await retry?.value
        XCTAssertTrue(retry?.isCancelled == true)
    }

    func testInterruptionRequiresOneFullSecond() {
        var gate = SpeechGate(spoken: "Your answer")
        gate.heard("wait please")
        gate.sample(level: 0.5, seconds: 0.99)
        XCTAssertNil(gate.interruption)
        gate.sample(level: 0.5, seconds: 0.01)
        XCTAssertEqual(gate.interruption, "wait please")
    }

    func testQuietSpeechBridgesOnlyInternalWordGaps() {
        var gate = SpeechGate(spoken: "Your answer")
        gate.sample(level: 0.10, seconds: 0.38)
        gate.sample(level: 0, seconds: 0.18)
        gate.heard("actually wait")
        gate.sample(level: 0.10, seconds: 0.42)
        XCTAssertNil(gate.interruption)
        gate.sample(level: 0.10, seconds: 0.06)
        XCTAssertEqual(gate.interruption, "actually wait")
    }

    func testTrailingSilenceAndSparseNoiseDoNotCompleteASecond() {
        var gate = SpeechGate(spoken: "Your answer")
        gate.sample(level: 0.5, seconds: 0.85)
        gate.sample(level: 0, seconds: 0.2)
        gate.heard("actually wait")
        XCTAssertNil(gate.interruption)
        gate.sample(level: 0, seconds: 0.5)
        for _ in 0..<4 {
            gate.sample(level: 0.5, seconds: 0.1)
            gate.sample(level: 0, seconds: 0.25)
        }
        gate.heard("please stop")
        XCTAssertNil(gate.interruption)
    }

    func testRecognitionLagDoesNotJoinSeparateBursts() {
        var gate = SpeechGate(spoken: "Your answer")
        gate.sample(level: 0.5, seconds: 1.1)
        gate.sample(level: 0, seconds: 0.42)
        gate.heard("change my order")
        XCTAssertEqual(gate.interruption, "change my order")
        gate.sample(level: 0, seconds: 0.3)
        gate.heard("change my order please")
        XCTAssertNil(gate.interruption)
        gate.sample(level: 0.5, seconds: 0.6)
        gate.heard("change my order please wait a second")
        XCTAssertNil(gate.interruption)
        gate.sample(level: 0.5, seconds: 0.4)
        XCTAssertEqual(gate.interruption, "wait a second")
    }

    func testStaleWordsAndLowNoiseCannotInterrupt() {
        var gate = SpeechGate(spoken: "Your answer")
        gate.sample(level: 0.07, seconds: 2)
        gate.heard("wait please")
        XCTAssertNil(gate.interruption)
        gate.sample(level: 0.5, seconds: 1.2)
        XCTAssertNil(gate.interruption)
    }

    func testBriefWordFollowedByContinuousNoiseCannotInterrupt() {
        var gate = SpeechGate(spoken: "Your answer")
        gate.sample(level: 0.5, seconds: 0.2)
        gate.heard("hey")
        for _ in 0..<20 { gate.sample(level: 0.6, seconds: 0.1) }
        XCTAssertNil(gate.interruption)
    }

    func testLevelsReflectActualAudio() {
        let format = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1)!
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 256)!
        buffer.frameLength = 256
        func level(_ amplitude: Float) -> Float {
            buffer.floatChannelData![0].update(repeating: amplitude, count: 256)
            return VoiceMeter.level(buffer)
        }
        XCTAssertEqual(level(0), 0)
        XCTAssertLessThan(level(0.01), level(0.1))
        XCTAssertEqual(level(1), 1)
        var gate = SpeechGate(spoken: "Your answer")
        for _ in 0..<10 { gate.sample(level: level(0.002), seconds: 0.1) }
        gate.heard("please stop")
        XCTAssertEqual(gate.interruption, "please stop")
    }

    func testContinuousEchoCannotFundAnInterruption() {
        var gate = SpeechGate(spoken: "Here is your answer.")
        gate.sample(level: 0.6, seconds: 1.2)
        gate.heard("Here is your answer")
        XCTAssertNil(gate.interruption)
        gate.heard("Here is your answer please change the topic")
        gate.sample(level: 0.6, seconds: 0.99)
        XCTAssertNil(gate.interruption)
        gate.heard("Here is your answer please change the topic now")
        gate.sample(level: 0.6, seconds: 0.01)
        XCTAssertEqual(gate.interruption, "please change the topic now")
        XCTAssertEqual(gate.transcript("Here is your answer. Please change the topic now."), "Please change the topic now.")
    }

    func testLateUserTranscriptAfterEchoAndSilenceKeepsFreshAudio() {
        var gate = SpeechGate(spoken: "Here is your answer.")
        gate.heard("Here is your answer")
        gate.sample(level: 0, seconds: 0.4)
        gate.sample(level: 0.6, seconds: 1)
        gate.heard("Here is your answer please stop")
        XCTAssertEqual(gate.interruption, "please stop")
    }

    func testFirstMixedHypothesisDropsAudioAndExtendsDiscardedPrefix() {
        var gate = SpeechGate(spoken: "Here is your answer.")
        gate.heard("old words")
        gate.sample(level: 0, seconds: 0.7)
        gate.sample(level: 0.6, seconds: 1.4)
        gate.heard("old words Here is your answer tell me about tomorrow")
        XCTAssertNil(gate.interruption)
        gate.sample(level: 0.6, seconds: 1)
        XCTAssertEqual(gate.interruption, "tell me about tomorrow")
        XCTAssertEqual(gate.transcript("old words Here is your answer tell me about next week"), "tell me about next week")
    }

    func testNoiseEchoAndShortSpeechCannotInterrupt() {
        var gate = SpeechGate(spoken: "Here is your answer.")
        for _ in 0..<15 { gate.sample(level: 0.7, seconds: 0.1) }
        XCTAssertNil(gate.interruption)
        gate.heard("Here is your answer")
        XCTAssertNil(gate.interruption)
        gate.sample(level: 0, seconds: 0.5)
        gate.heard("wait please")
        for _ in 0..<5 { gate.sample(level: 0.7, seconds: 0.1) }
        XCTAssertNil(gate.interruption)
        gate.sample(level: 0, seconds: 0.5)
        for _ in 0..<15 { gate.sample(level: 0.7, seconds: 0.1) }
        XCTAssertNil(gate.interruption)
    }

    func testSustainedSpeechPreservesOpeningWordsAcrossBriefPause() {
        var gate = SpeechGate(spoken: "Here is your answer.")
        for _ in 0..<5 { gate.sample(level: 0.5, seconds: 0.1) }
        gate.heard("Actually")
        gate.sample(level: 0, seconds: 0.15)
        gate.heard("Actually I meant")
        XCTAssertNil(gate.interruption)
        for _ in 0..<6 { gate.sample(level: 0.5, seconds: 0.1) }
        XCTAssertEqual(gate.interruption, "Actually I meant")
    }

    func testFinishDuringPermissionDoesNotWaitForAudio() {
        var phase = DictationPhase.authorizing
        XCTAssertEqual(phase.finish(at: .now), .completeEmpty)
    }

    func testRepeatedFinishPreservesPendingTranscript() {
        let start = ContinuousClock.now
        var phase = DictationPhase.recording(started: start)
        XCTAssertEqual(phase.finish(at: start), .endAudio)
        XCTAssertEqual(phase.finish(at: start + .seconds(3)), .waitForResult)
        XCTAssertNil(phase.partial("late", at: start + .seconds(4)))
        XCTAssertEqual(phase.deadline, start + .seconds(8))
    }

    func testSilenceResetsWithoutExtendingRecordingLimit() {
        let start = ContinuousClock.now
        var phase = DictationPhase.recording(started: start)
        XCTAssertEqual(phase.deadline, start + .seconds(60))
        XCTAssertEqual(phase.partial("one", at: start), start + .milliseconds(3350))
        XCTAssertEqual(phase.partial("one two", at: start + .seconds(1)), start + .milliseconds(4350))
        XCTAssertNil(phase.partial("", at: start + .seconds(2)))
        XCTAssertEqual(phase.deadline, start + .milliseconds(4350))
        XCTAssertEqual(phase.partial("last", at: start + .seconds(59)), start + .seconds(60))
    }

    func testSilenceReportsOnlyChangedDeadlinesAndClearsOnce() {
        let start = ContinuousClock.now
        var phase = DictationPhase.recording(started: start)
        var progress = SilenceProgress()
        XCTAssertNil(progress.update(phase, at: start))
        _ = phase.partial("one", at: start)
        XCTAssertEqual(progress.update(phase, at: start), "3350")
        phase.sample(level: 0.5, at: start + .milliseconds(30))
        XCTAssertEqual(progress.update(phase, at: start + .milliseconds(40)), "3340")
        XCTAssertNil(progress.update(phase, at: start + .seconds(1)))
        _ = phase.finish(at: start + .seconds(1))
        XCTAssertEqual(progress.update(phase, at: start + .seconds(1)), "0")
        XCTAssertNil(progress.update(nil, at: start + .seconds(2)))
    }

    func testExtendRequiresWordsAndResetsIdleLimitButNotRecordingLimit() {
        let start = ContinuousClock.now
        var phase = DictationPhase.authorizing
        XCTAssertFalse(phase.extend(at: start))
        phase = .recording(started: start)
        XCTAssertFalse(phase.extend(at: start))
        _ = phase.partial("one", at: start)
        phase.sample(level: 0.5, at: start + .seconds(2))
        phase.sample(level: 0.5, at: start + .seconds(4))
        XCTAssertTrue(phase.extend(at: start + .seconds(5)))
        XCTAssertEqual(phase.deadline, start + .milliseconds(8350))
        XCTAssertNil(phase.partial("one", at: start + .seconds(6)))
        phase.sample(level: 0.5, at: start + .seconds(7))
        XCTAssertEqual(phase.deadline, start + .milliseconds(10350))
        _ = phase.finish(at: start + .seconds(8))
        XCTAssertFalse(phase.extend(at: start + .seconds(9)))

        phase = .recording(started: start)
        _ = phase.partial("last", at: start + .seconds(57))
        XCTAssertTrue(phase.extend(at: start + .seconds(59)))
        XCTAssertEqual(phase.deadline, start + .seconds(60))
        var progress = SilenceProgress()
        XCTAssertEqual(progress.update(phase, at: start + .seconds(59)), "1000")
    }

    func testQuietResumptionBeforeExpiryBridgesDelayedWords() {
        let start = ContinuousClock.now
        var phase = DictationPhase.recording(started: start)
        _ = phase.partial("one", at: start)
        phase.sample(level: 0.10, at: start + .milliseconds(3200))
        XCTAssertEqual(phase.deadline, start + .seconds(6))
        XCTAssertEqual(phase.partial("one two", at: start + .seconds(4)), start + .milliseconds(7350))
    }

    func testEarlyFinalStartsNewTimelineWithoutResettingSilenceOrCap() {
        let start = ContinuousClock.now
        var phase = DictationPhase.recording(started: start)
        var words = DictationWords()
        let first = VoiceTranscript.Hypothesis(text: "one", start: 0, end: 1, settled: true)
        _ = phase.partial(words.update(first), at: start)
        XCTAssertEqual(words.terminal(final: true, phase: phase, at: start + .seconds(1)), .rearm("one"))
        XCTAssertNil(phase.partial(words.text, at: start + .seconds(1)))
        XCTAssertEqual(words.terminal(final: true, phase: phase, at: start + .seconds(2)), .rearm("one"))
        XCTAssertEqual(phase.deadline, start + .milliseconds(3350))
        for tick in 1...73 {
            XCTAssertTrue(phase.extend(at: start + .milliseconds(800 * tick)))
        }
        XCTAssertEqual(words.update(.init(text: "to", start: 0, end: 0.4, settled: false)), "one to")
        XCTAssertEqual(words.update(.init(text: "two", start: 0, end: 0.6, settled: true)), "one two")
        XCTAssertEqual(words.terminal(final: true, phase: phase, at: start + .seconds(59)), .rearm("one two"))
        XCTAssertEqual(phase.deadline, start + .seconds(60))
        XCTAssertEqual(words.terminal(final: true, phase: phase, at: start + .seconds(60)), .finish("one two"))
    }

    func testTaskSwapReplaysOnlyUnrecognizedTailBeforeLiveAudio() {
        let format = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1)!
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 2400)!
        buffer.frameLength = 2400
        var samples: [Float] = []
        let input = DictationInput(capture: true) { _ in }
        for value in 1...10 {
            buffer.floatChannelData![0][0] = Float(value)
            input.append(buffer)
        }
        input.replace(after: 0.79) { samples.append($0.floatChannelData![0][0]) }
        buffer.floatChannelData![0][0] = 11
        input.append(buffer)
        XCTAssertEqual(samples, [9, 10, 11])
        let audio = input.takeCapture()
        XCTAssertEqual(audio?.samples.count, 11 * 2400)
        XCTAssertEqual(audio?.samples[2400 * 8], 9)
        XCTAssertNil(input.takeCapture())
    }

    func testManualFinishAndSilentReplacementKeepPromotedOpening() {
        var phase = DictationPhase.recording(started: .now)
        var words = DictationWords()
        _ = words.update(.init(text: "echo wait", start: 0, end: 2, settled: true), text: "wait")
        XCTAssertEqual(words.terminal(final: true, phase: phase, at: .now), .rearm("wait"))
        XCTAssertEqual(phase.finish(at: .now), .endAudio)
        XCTAssertEqual(words.terminal(final: false, phase: phase, at: .now), .finish("wait"))
        XCTAssertEqual(words.update(.init(text: "please", start: 0, end: 1, settled: true)), "wait please")
        XCTAssertEqual(words.terminal(final: true, phase: phase, at: .now), .finish("wait please"))
    }

    func testSpeechBridgesRecognitionLagButNoiseCannotHoldTheMicOpen() {
        let start = ContinuousClock.now
        var phase = DictationPhase.recording(started: start)
        phase.sample(level: 0.5, at: start)
        XCTAssertEqual(phase.deadline, start + .seconds(60))
        _ = phase.partial("one", at: start)
        phase.sample(level: 0.05, at: start + .seconds(1))
        XCTAssertEqual(phase.deadline, start + .milliseconds(3350))
        phase.sample(level: 0.5, at: start + .seconds(2))
        XCTAssertEqual(phase.deadline, start + .milliseconds(5350))
        phase.sample(level: 0.5, at: start + .seconds(4))
        XCTAssertNil(phase.partial("one", at: start + .seconds(4)))
        XCTAssertEqual(phase.deadline, start + .seconds(6))
        _ = phase.partial("one two", at: start + .seconds(4))
        XCTAssertEqual(phase.deadline, start + .milliseconds(7350))
        XCTAssertEqual(phase.finish(at: start + .seconds(4)), .endAudio)
        phase.sample(level: 0.5, at: start + .seconds(5))
        XCTAssertEqual(phase.deadline, start + .seconds(12))
    }

    func testPromotedWordsSurviveRecognitionResetWithoutPlaybackEcho() throws {
        var gate = SpeechGate(spoken: "Here is your answer.")
        gate.heard("Here is your answer wait please")
        gate.sample(level: 0.5, seconds: 1)
        var transcript = VoiceTranscript()
        let first = try XCTUnwrap(gate.interruption)
        XCTAssertEqual(transcript.update(first, start: 0, end: 2), "wait please")
        XCTAssertEqual(transcript.update(gate.transcript("Change the topic."), start: 3, end: 4),
                       "wait please Change the topic.")
    }

    func testOnlyPairedMainFrameCanUseVoice() {
        let server = ServerOrigin("https://mac.local:8443")!
        func allowed(_ scheme: String, _ host: String, _ port: Int, main: Bool = true) -> Bool {
            server.allowsVoice(mainFrame: main, scheme: scheme, host: host, port: port)
        }
        XCTAssertTrue(allowed("https", "MAC.local", 8443))
        XCTAssertFalse(allowed("https", "mac.local", 8443, main: false))
        XCTAssertFalse(allowed("http", "mac.local", 8443))
        XCTAssertFalse(allowed("https", "mac.local", 0))
        XCTAssertFalse(allowed("https", "mac.local.example", 8443))
        let secure = ServerOrigin("https://mac.local")!
        for port in [0, 443] {
            XCTAssertTrue(secure.allowsVoice(mainFrame: true, scheme: "https", host: "mac.local", port: port))
        }
    }

    @MainActor
    func testDictationRequiresLocalRecognition() {
        let request = VoiceBridge.dictationRequest()
        XCTAssertTrue(request.requiresOnDeviceRecognition)
        XCTAssertTrue(request.shouldReportPartialResults)
    }
}
