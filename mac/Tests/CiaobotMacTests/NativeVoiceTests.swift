import Speech
import AVFoundation
import WebKit
import XCTest
@testable import CiaobotMac

@MainActor
final class NativeVoiceTests: XCTestCase {
    func testOutputLanguageAndModelRouting() {
        let text = "Questo è un messaggio in italiano per verificare la lingua della risposta."
        let route = SpeechRoute(text: text, language: "auto", output: "phonon") { "phonon-40m-\($0)" }
        XCTAssertEqual(route.code, "it")
        XCTAssertEqual(route.model, "phonon-40m-it")
        let apple = SpeechRoute(text: text, language: "en-GB", output: "apple") { _ in
            XCTFail("Explicit Apple must bypass model selection")
            return "phonon-31m-en"
        }
        XCTAssertEqual(apple.tag, "en-GB")
        XCTAssertEqual(apple.model, "apple")
        let norwegian = SpeechRoute(text: text, language: "nb-NO", output: "phonon") { $0 }
        XCTAssertEqual(norwegian.model, "no")
    }

    func testPreviewOnlyUsesFixedSamplesAndCancelsPlayback() async throws {
        let player = Playback()
        let started = expectation(description: "Preview started")
        let preview = VoiceModelPreview(makePlayer: { model in
            XCTAssertEqual(model, "phonon-40m-it")
            started.fulfill()
            return player
        })
        do {
            try await preview.play(model: "phonon-40m-it", language: "read this text")
            XCTFail("Unexpected sample")
        } catch {}
        XCTAssertNil(player.output)
        let task = Task { try await preview.play(model: "phonon-40m-it", language: "it") }
        await fulfillment(of: [started], timeout: 2)
        XCTAssertEqual(player.chosen, "phonon")
        XCTAssertEqual(player.speech?.parts, ["Ciao, questa è la mia voce."])
        preview.stop()
        XCTAssertTrue(player.stopped)
        do {
            try await task.value
            XCTFail("Expected cancellation")
        } catch is CancellationError {}
    }

    private final class TestInput: RecordingInput {
        let format = AVAudioFormat(standardFormatWithSampleRate: 44100,
                                   channelLayout: AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_DiscreteInOrder | 3)!)
        var tap: (@Sendable (AVAudioPCMBuffer) -> Void)?
        var reject = false
        func install(format: AVAudioFormat?, block: @escaping @Sendable (AVAudioPCMBuffer) -> Void) throws {
            if reject || format != nil { throw NSError(domain: NSOSStatusErrorDomain, code: -10865) }
            tap = block
        }
    }

    func testTapForwardsAudioPreservesChannelsAndReportsLevel() async throws {
        let input = TestInput()
        let pcm = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: input.format, frameCapacity: 441))
        pcm.frameLength = 441
        let channels = try XCTUnwrap(pcm.floatChannelData)
        for i in 0..<441 {
            channels[0][i] = 0.001
            channels[1][i] = 1
            channels[2][i] = 1
        }
        let meter = expectation(description: "Level event")
        let appended = expectation(description: "Captured audio")
        try AppleRecording.installTap(input, append: { buffer in
            XCTAssertEqual(buffer.format.channelCount, 3)
            XCTAssertEqual(buffer.format.sampleRate, 44100)
            XCTAssertEqual(buffer.frameLength, 441)
            XCTAssertEqual(buffer.floatChannelData?[1][440], 1)
            appended.fulfill()
        }, result: { event in
            if case let .level(level, seconds) = event {
                XCTAssertGreaterThan(level, 0)
                XCTAssertEqual(seconds, 0.01, accuracy: 0.00001)
                meter.fulfill()
            }
        })
        try XCTUnwrap(input.tap)(pcm)
        await fulfillment(of: [appended, meter], timeout: 1)
    }

    func testCapturePropagatesTapRejection() {
        let input = TestInput()
        input.reject = true
        XCTAssertThrowsError(try AppleRecording.installTap(input, append: { _ in XCTFail() }, result: { _ in XCTFail() })) {
            XCTAssertEqual(($0 as NSError).code, -10865)
        }
        XCTAssertNil(input.tap)
    }

    func testStandaloneCapturePreservesChannels() throws {
        let input = TestInput()
        let pcm = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: input.format, frameCapacity: 1))
        pcm.frameLength = 1
        for channel in 0..<3 { pcm.floatChannelData?[channel][0] = 0 }
        let appended = expectation(description: "Unprocessed input")
        try AppleRecording.installTap(input, append: { buffer in
            XCTAssertEqual(buffer.format.channelCount, 3)
            appended.fulfill()
        }, result: { _ in })
        try XCTUnwrap(input.tap)(pcm)
        wait(for: [appended], timeout: 1)
    }

    func testManualTurnAuthorizationKeepsGestureAndRevokesOnCancel() {
        var activation = VoiceActivation()
        let start = Date()
        activation.record(now: start)
        XCTAssertFalse(activation.canListenAgain(now: start))
        XCTAssertTrue(activation.consume(now: start))
        XCTAssertFalse(activation.consume(now: start))
        activation.manualTurnSent(now: start)
        XCTAssertTrue(activation.canListenAgain(now: start))
        XCTAssertTrue(activation.canListenAgain(now: start.addingTimeInterval(1800)))
        XCTAssertFalse(activation.canListenAgain(now: start.addingTimeInterval(1801)))
        activation.interrupt("stop")
        XCTAssertTrue(activation.canListenAgain(now: start), "stop keeps a manual follow-up")
        activation.interrupt("cancel")
        XCTAssertFalse(activation.canListenAgain(now: start))
        activation.manualTurnSent(now: start)
        activation.endManualTurn()
        XCTAssertFalse(activation.canListenAgain(now: start))
        activation.manualTurnSent(now: start)
        activation.record(now: start)
        XCTAssertTrue(activation.consume(now: start))
        XCTAssertFalse(activation.canListenAgain(now: start), "A gesture clears a pending manual turn")
        activation.manualTurnSent(now: start)
        activation.clear()
        XCTAssertFalse(activation.canListenAgain(now: start))
    }

    func testMeterTracksPCMAndClamps() throws {
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 2))
        buffer.frameLength = 2
        let samples = try XCTUnwrap(buffer.floatChannelData)[0]
        samples[0] = 0
        samples[1] = 0
        XCTAssertEqual(VoiceMeter.level(buffer), 0)
        samples[1] = -0.03
        let quiet = VoiceMeter.level(buffer)
        XCTAssertGreaterThan(quiet, 0)
        samples[1] = 2
        XCTAssertGreaterThan(VoiceMeter.level(buffer), quiet)
        XCTAssertEqual(VoiceMeter.level(buffer), 1)
    }

    private final class Recording: VoiceRecording {
        var endpoint: VoiceEndpoint?
        var mayStart: (() -> Bool)?
        var finishes = 0
        var rearms = 0
        func rearm(after end: Double?) { rearms += 1 }
        var cancelled = false
        func finish() { finishes += 1 }
        func cancel() { cancelled = true }
    }

    private final class Playback: VoicePlayback {
        var pauses = [Bool]()
        func setPaused(_ paused: Bool) { pauses.append(paused) }
        var stopped = false
        var output: ((PlaybackEvent) -> Void)?
        var chosen: String?
        var preparing = false
        var speech: SpeechPlan?
        var starts = 0
        func start(_ speech: SpeechPlan, language: String, rate: Float, output: String, event: @escaping @MainActor (PlaybackEvent) -> Void) {
            starts += 1
            self.speech = speech
            chosen = output
            self.output = event
            event(preparing ? .loading : .ready)
        }
        func stop() { stopped = true }
    }

    func testBackgroundReadingRequiresStandaloneOptInAndTracksBothControls() throws {
        let player = Playback()
        player.preparing = true
        var events = [[String: String]]()
        let voice = NativeVoice(emit: { events.append($0) }, playback: { player })
        var read: [String: Any] = ["op": "speak", "id": "r", "language": "auto", "text": "Hello"]
        voice.receive(read, activated: true)
        XCTAssertNil(voice.backgroundID)
        voice.backgroundStop()
        XCTAssertFalse(player.stopped)
        let first = try XCTUnwrap(player.output)
        read["id"] = "next"
        read["previousId"] = "r"
        read["background"] = true
        voice.receive(read, activated: false)
        first(.end)
        XCTAssertEqual(voice.backgroundID, "next")
        XCTAssertFalse(voice.backgroundDictating)
        XCTAssertTrue(voice.backgroundCanPause)
        voice.backgroundToggle()
        XCTAssertEqual(events.last, ["id": "next", "type": "paused"])
        voice.revealReading()
        XCTAssertEqual(events.last, ["id": "next", "type": "revealReading"])
        XCTAssertTrue(voice.backgroundPaused)
        player.output?(.ready)
        voice.receive(["op": "resume", "id": "next"], activated: false)
        XCTAssertFalse(voice.backgroundPaused)
        voice.receive(["op": "pause", "id": "next"], activated: false)
        XCTAssertTrue(voice.backgroundPaused)
        voice.backgroundToggle()
        XCTAssertEqual(events.last, ["id": "next", "type": "resumed"])
        XCTAssertEqual(player.pauses, [true, false, true, false])
        player.stopped = false
        for enabled in [false, true] {
            read["monitor"] = enabled
            voice.receive(read, activated: true)
            XCTAssertEqual(events.last?["type"], "error")
        }
        read["monitor"] = nil
        read["background"] = 1
        voice.receive(read, activated: true)
        XCTAssertEqual(events.last?["type"], "error")
        XCTAssertFalse(player.stopped)
        voice.backgroundStop()
        player.output?(.end)
        XCTAssertTrue(player.stopped)
        XCTAssertNil(voice.backgroundID)
        XCTAssertEqual(events.last, ["id": "next", "type": "stopped"])
    }

    func testPauseOnlyControlsCurrentStandaloneReadingEvenDuringLoading() {
        let playback = Playback()
        playback.preparing = true
        var events = [[String: String]]()
        let voice = NativeVoice(emit: { events.append($0) }, playback: { playback })
        let read = ["op": "speak", "id": "r", "language": "auto", "text": "Hello."]
        voice.receive(read, activated: false)
        voice.receive(["op": "pause", "id": "old"], activated: true)
        voice.receive(["op": "pause", "id": "r", "extra": "x"], activated: true)
        voice.receive(["op": "pause", "id": "r"], activated: false)
        playback.output?(.ready)
        voice.receive(["op": "resume", "id": "old"], activated: true)
        voice.receive(["op": "resume", "id": "r"], activated: false)
        XCTAssertEqual(playback.pauses, [true, false])
        XCTAssertEqual(events.compactMap { $0["type"] }, ["loading", "ready"])
        voice.receive(["op": "pause", "id": "r"], activated: false)
        voice.receive(["op": "stop", "id": "r"], activated: false)
        voice.receive(["op": "resume", "id": "r"], activated: false)
        XCTAssertTrue(playback.stopped)
        XCTAssertFalse(voice.isLive)
        XCTAssertEqual(playback.pauses, [true, false, true])
        voice.reset()
    }

    func testPausedQueueDefersFirstBufferAndRacingBoundaryUntilResume() {
        var queue = SpeechQueue()
        XCTAssertNil(queue.setPaused(true))
        XCTAssertNil(queue.schedule(phrase: 0))
        XCTAssertNil(queue.schedule(phrase: 1))
        XCTAssertFalse(queue.canPlay)
        XCTAssertEqual(queue.setPaused(false), 0)
        XCTAssertTrue(queue.canPlay)
        XCTAssertNil(queue.setPaused(true))
        XCTAssertNil(queue.played())
        XCTAssertNil(queue.schedule(phrase: 2))
        XCTAssertFalse(queue.canPlay)
        XCTAssertEqual(queue.setPaused(false), 1)
        XCTAssertNil(queue.setPaused(false))
        XCTAssertEqual(queue.played(), 2)
        XCTAssertNil(queue.played())
        XCTAssertFalse(queue.canPlay)
    }

    func testListenPhrasesFollowPlaybackAndIgnoreReplacedCallbacks() throws {
        let playback = Playback()
        var events = [[String: String]]()
        let voice = NativeVoice(emit: { events.append($0) }, playback: { playback })
        let parts = ["Hello.", "Again!"]
        voice.receive(["op": "speak", "id": "r", "language": "auto", "text": "Hello. Again!",
                       "phrases": parts], activated: false)
        XCTAssertEqual(playback.speech?.parts, parts)
        XCTAssertEqual(events.map { $0["type"] }, ["ready"])
        let first = try XCTUnwrap(playback.output)
        first(.phrase(0))
        XCTAssertEqual(events.last, ["id": "r", "type": "phrase", "text": "0"])
        voice.receive(["op": "speak", "id": "r", "language": "auto", "text": "Plain reply"], activated: true)
        XCTAssertEqual(playback.speech?.parts, ["Plain reply"])
        XCTAssertEqual(playback.speech?.indexed, false)
        first(.phrase(1))
        XCTAssertEqual(events.count, 3)
    }

    func testInvalidPhrasesCannotReplacePlayback() {
        let playback = Playback()
        var events = [[String: String]]()
        let voice = NativeVoice(emit: { events.append($0) }, playback: { playback })
        let limit = String(repeating: "😀", count: 1000)
        func send(_ text: String, _ phrases: Any) {
            voice.receive(["op": "speak", "id": "r", "language": "auto", "text": text,
                           "phrases": phrases], activated: false)
        }
        send(limit, [limit])
        XCTAssertEqual(playback.speech?.indexed, true)
        send(limit + "a", [limit + "a"])
        send("a ", ["a", ""])
        send("a b", ["a", "c"])
        send("a", "a")
        send("é", ["e\u{301}"])
        XCTAssertEqual(events.compactMap { $0["type"] }, ["ready"] + Array(repeating: "error", count: 5))
        XCTAssertFalse(playback.stopped)
    }

    func testPhraseBoundariesWaitForPriorAudioAndHandleUnderrun() {
        var queue = SpeechQueue()
        XCTAssertEqual(queue.schedule(phrase: 0), 0)
        XCTAssertNil(queue.schedule(phrase: 0))
        XCTAssertNil(queue.schedule(phrase: 1))
        XCTAssertNil(queue.schedule(phrase: 2))
        XCTAssertNil(queue.played())
        XCTAssertEqual(queue.played(), 1)
        XCTAssertEqual(queue.played(), 2)
        XCTAssertNil(queue.played())
        XCTAssertNil(queue.schedule(phrase: 2))
        XCTAssertNil(queue.played())
        XCTAssertEqual(queue.schedule(phrase: 3), 3)
    }

    func testNativeOutputSelectionNeverStartsInput() {
        let playback = Playback()
        var events = [[String: String]]()
        let voice = NativeVoice(emit: { events.append($0) }, playback: { playback })
        for output in ["phonon", "apple"] {
            voice.receive(["op": "speak", "id": "a", "language": "en-US", "text": "Hello",
                           "output": output], activated: true)
            XCTAssertEqual(playback.chosen, output)
        }
        XCTAssertEqual(playback.starts, 2)
        voice.receive(["op": "speak", "id": "b", "language": "auto", "text": "Hello",
                       "monitor": true], activated: true)
        XCTAssertEqual(events.last?["id"], "b")
        XCTAssertEqual(events.last?["type"], "error")
        XCTAssertEqual(playback.starts, 2)
    }

    func testSpeakRejectsMonitorKeyAndMonitorOpIsRemoved() {
        let playback = Playback()
        var events = [[String: String]]()
        let voice = NativeVoice(emit: { events.append($0) }, playback: { playback })
        let speak: [String: Any] = ["op": "speak", "id": "r", "language": "auto", "text": "Hello"]
        voice.receive(speak, activated: true)
        XCTAssertEqual(events.last?["type"], "ready")
        let count = events.count
        for monitor in [true, false] {
            var reply = speak
            reply["id"] = "r2"
            reply["monitor"] = monitor
            voice.receive(reply, activated: true)
            XCTAssertEqual(events.last?["id"], "r2")
            XCTAssertEqual(events.last?["type"], "error")
        }
        voice.receive(["op": "monitor", "id": "r", "enabled": false], activated: true)
        XCTAssertEqual(events.count, count + 2)
        XCTAssertEqual(playback.starts, 1)
    }

    func testStopBeforeFirstBufferDropsReadyAndEnd() {
        let playback = Playback()
        playback.preparing = true
        var events = [[String: String]]()
        let voice = NativeVoice(emit: { events.append($0) }, playback: { playback })
        let speak: [String: Any] = ["op": "speak", "id": "r", "language": "en-US",
                                    "text": "Hello", "output": "phonon"]
        voice.receive(speak, activated: true)
        XCTAssertEqual(events.map { $0["type"] }, ["loading"])
        let output = playback.output
        voice.receive(["op": "stop", "id": "r"], activated: false)
        output?(.ready)
        output?(.end)
        XCTAssertTrue(playback.stopped)
        XCTAssertEqual(events.map { $0["type"] }, ["loading"])
    }

    func testOneListenRetainsSentencesButReplacesCorrections() {
        var transcript = VoiceTranscript()
        XCTAssertEqual(transcript.update("Book a flight", start: 0.2, end: 1), "Book a flight")
        XCTAssertEqual(transcript.update("Book a train", start: 0.22, end: 1.2), "Book a train")
        XCTAssertEqual(transcript.update("To Paris", start: 2, end: 3), "Book a train To Paris")
        XCTAssertEqual(transcript.update("to Zurich", start: 2, end: 3.5), "Book a train to Zurich")
        XCTAssertEqual(transcript.update("And at this point", start: 5, end: 7), "Book a train to Zurich And at this point")
        XCTAssertEqual(transcript.update("Book a train to Zurich, and at this point.", start: 0.2, end: 7),
                       "Book a train to Zurich, and at this point.")
    }

    func testLateFinalReplaysOnlyUnrecognizedAudioBeforeNewSamples() throws {
        final class Request: SFSpeechAudioBufferRecognitionRequest {
            var samples = [Float]()
            override func append(_ buffer: AVAudioPCMBuffer) {
                samples.append(buffer.floatChannelData![0][0])
            }
        }
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16000, channels: 1))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4000))
        buffer.frameLength = 4000
        let audio = RecognitionInput()
        audio.replace(with: Request())
        for n in 1...6 {
            buffer.floatChannelData![0][0] = Float(n)
            audio.append(buffer)
        }
        let next = Request()
        audio.replace(with: next, after: 1.05)
        buffer.floatChannelData![0][0] = 7
        audio.append(buffer)
        XCTAssertEqual(next.samples, [5, 6, 7])
        let last = Request()
        audio.replace(with: last, after: 0.5)
        XCTAssertEqual(last.samples, [7])
        audio.replace(with: nil)
        audio.append(buffer)
        XCTAssertEqual(last.samples, [7])
    }

    func testBackgroundDictationRetainsSegmentsAndRequiresFreshResumeForBothEngines() {
        for useFluid in [false, true] {
            var events = [[String: String]]()
            var callbacks = [NativeVoice.RecognitionCallback]()
            var recordings = [Recording]()
            let capture: NativeVoice.Listen = { language, callback in
                XCTAssertEqual(language, "it-IT")
                callbacks.append(callback)
                let recorder = Recording()
                recordings.append(recorder)
                return recorder
            }
            let voice = NativeVoice(emit: { events.append($0) }, listen: { language, callback in
                XCTAssertFalse(useFluid)
                return capture(language, callback)
            }, fluid: { language, callback in useFluid ? capture(language, callback) : nil })
            voice.receive(["op": "listen", "id": "d", "language": "it-IT", "continuous": true], activated: true)
            XCTAssertEqual(voice.backgroundID, "d")
            XCTAssertTrue(voice.backgroundDictating)
            XCTAssertFalse(voice.backgroundCanPause)
            callbacks[0](.recording)
            if !useFluid { callbacks[0](.final("Prima")) }
            voice.backgroundToggle()
            XCTAssertTrue(voice.backgroundPaused)
            XCTAssertFalse(voice.backgroundCanPause)
            XCTAssertEqual(recordings[0].finishes, 1)
            let resume = ["op": "resume", "id": "d"]
            voice.receive(resume, activated: true)
            callbacks[0](.final("parte"))
            XCTAssertEqual(events.last, ["id": "d", "type": "paused"])
            XCTAssertTrue(recordings[0].cancelled)
            XCTAssertTrue(voice.isLive)
            XCTAssertTrue(voice.backgroundCanPause)
            XCTAssertFalse(events.contains { $0["type"] == "final" })
            voice.receive(resume, activated: false)
            voice.receive(["op": "resume", "id": "old"], activated: true)
            XCTAssertEqual(recordings.count, 1)
            XCTAssertTrue(voice.backgroundPaused)
            voice.backgroundToggle()
            XCTAssertFalse(voice.backgroundPaused)
            XCTAssertEqual(events.last, ["id": "d", "type": "resumed"])
            XCTAssertEqual(recordings.count, 2)
            callbacks[0](.final("stale"))
            callbacks[0](.error("late"))
            callbacks[1](.recording)
            voice.receive(["op": "pause", "id": "d"], activated: false)
            XCTAssertTrue(voice.backgroundPaused)
            callbacks[1](.final("seconda"))
            voice.receive(resume, activated: true)
            XCTAssertFalse(voice.backgroundPaused)
            XCTAssertEqual(events.last, ["id": "d", "type": "resumed"])
            callbacks[2](.recording)
            voice.backgroundStop()
            voice.receive(["op": "finish", "id": "d"], activated: false)
            XCTAssertEqual(voice.backgroundID, "d")
            XCTAssertFalse(voice.backgroundCanPause)
            XCTAssertEqual(recordings[2].finishes, 1)
            callbacks[2](.final("terza"))
            XCTAssertEqual(events.suffix(2), [
                ["id": "d", "type": "finishDraft"],
                ["id": "d", "type": "final", "text": useFluid ? "parte seconda terza" : "Prima parte seconda terza"]
            ])
            XCTAssertNil(voice.backgroundID)
        }
    }

    func testFailedResumeFinalizesTheRetainedDraft() {
        var events = [[String: String]]()
        var callback: NativeVoice.RecognitionCallback?
        let voice = NativeVoice(emit: { events.append($0) }, fluid: { _, result in
            callback = result
            return Recording()
        })
        voice.receive(["op": "listen", "id": "d", "language": "auto", "continuous": true], activated: true)
        callback?(.recording)
        voice.backgroundToggle()
        callback?(.final("kept"))
        voice.backgroundToggle()
        callback?(.error("No input device"))
        XCTAssertEqual(events.suffix(2), [
            ["id": "d", "type": "finishDraft"], ["id": "d", "type": "final", "text": "kept"]
        ])
        XCTAssertFalse(voice.isLive)
    }

    func testStopPausedDraftBeforeAndAfterDecoderReturns() {
        for pending in [false, true] {
            var events = [[String: String]]()
            var callback: NativeVoice.RecognitionCallback?
            let recorder = Recording()
            let voice = NativeVoice(emit: { events.append($0) }, fluid: { _, result in
                callback = result
                return recorder
            })
            voice.receive(["op": "listen", "id": "d", "language": "auto", "continuous": true], activated: true)
            callback?(.recording)
            voice.backgroundToggle()
            if !pending { callback?(.final("kept")) }
            voice.backgroundStop()
            voice.backgroundStop()
            voice.receive(["op": "finish", "id": "d"], activated: false)
            if pending { callback?(.final("kept")) }
            callback?(.error("late"))
            XCTAssertEqual(recorder.finishes, 1)
            XCTAssertEqual(events.filter { $0["type"] == "finishDraft" }.count, 1)
            XCTAssertEqual(events.last, ["id": "d", "type": "final", "text": "kept"])
            XCTAssertFalse(voice.isLive)
        }
    }

    func testCancelPausedDraftDiscardsWordsAndManualTurnsNeverExposeControls() {
        var events = [[String: String]]()
        var callbacks = [NativeVoice.RecognitionCallback]()
        let voice = NativeVoice(emit: { events.append($0) }, fluid: { _, result in
            callbacks.append(result)
            return Recording()
        })
        voice.receive(["op": "listen", "id": "d", "language": "auto", "continuous": true], activated: true)
        callbacks[0](.recording)
        voice.backgroundToggle()
        callbacks[0](.final("discarded"))
        voice.receive(["op": "cancel", "id": "d"], activated: false)
        voice.receive(["op": "resume", "id": "d"], activated: true)
        XCTAssertFalse(voice.isLive)
        XCTAssertEqual(callbacks.count, 1)
        voice.receive(["op": "listen", "id": "d", "language": "auto", "manual": true], activated: true)
        voice.leaveConversation()
        callbacks[1](.recording)
        XCTAssertNil(voice.backgroundID)
        voice.backgroundToggle()
        voice.backgroundStop()
        voice.receive(["op": "finish", "id": "d"], activated: false)
        callbacks[1](.final("new"))
        XCTAssertEqual(events.last?["text"], "new")
    }

    func testContinuousDictationWaitsForFinishAcrossSegments() throws {
        let recording = Recording()
        var callback: NativeVoice.RecognitionCallback?
        var events = [[String: String]]()
        let voice = NativeVoice(emit: { events.append($0) }, listen: { _, handler in
            callback = handler
            return recording
        }, fluid: { _, _ in nil })
        voice.receive(["op": "listen", "id": "a", "language": "auto", "continuous": true], activated: true)
        let receive = try XCTUnwrap(callback)
        receive(.recording)
        receive(.final(""))
        receive(.partial("Book"))
        receive(.level(0.4, 0.1))
        receive(.final("Book a train"))
        receive(.final("to Zurich"))
        XCTAssertEqual(recording.rearms, 3)
        XCTAssertEqual(recording.finishes, 0)
        XCTAssertFalse(recording.cancelled)
        XCTAssertEqual(events.compactMap { $0["type"] }, ["preparing", "recording", "level"])

        voice.receive(["op": "finish", "id": "a"], activated: false)
        XCTAssertEqual(recording.finishes, 1)
        receive(.partial("tom"))
        receive(.final("tomorrow"))
        receive(.final("duplicate"))
        XCTAssertEqual(events.count, 4)
        XCTAssertEqual(events.last, ["id": "a", "type": "final", "text": "Book a train to Zurich tomorrow"])

        voice.receive(["op": "listen", "id": "b", "language": "auto"], activated: true)
        receive(.partial("next turn"))
        XCTAssertEqual(events.count, 4)
        voice.reset()
    }

    func testManualAndDictationSelectFluidAndCancellationDropsPendingFinal() throws {
        var events = [[String: String]]()
        var fluidResults = [NativeVoice.RecognitionCallback]()
        var apple = [String]()
        let recorder = Recording()
        let voice = NativeVoice(emit: { events.append($0) }, listen: { language, _ in
            apple.append(language)
            return Recording()
        }, fluid: { language, callback in
            guard FluidSpeech.supports(language) else { return nil }
            fluidResults.append(callback)
            return recorder
        })
        voice.receive(["op": "listen", "id": "a", "language": "auto", "manual": true], activated: true)
        voice.receive(["op": "listen", "id": "a", "language": "tr-TR", "continuous": true], activated: true)
        let listen: [String: Any] = ["op": "listen", "id": "a", "language": "it-IT", "continuous": true]
        voice.receive(listen, activated: true, mayStart: { false })
        XCTAssertEqual(recorder.mayStart?(), false)
        let callback = try XCTUnwrap(fluidResults.last)
        callback(.recording)
        callback(.level(0.5, 0.1))
        for _ in 0..<2 { voice.receive(["op": "finish", "id": "a"], activated: false) }
        XCTAssertEqual(recorder.finishes, 1)
        voice.receive(["op": "cancel", "id": "a"], activated: false)
        XCTAssertTrue(recorder.cancelled)
        voice.receive(["op": "listen", "id": "a", "language": "it-IT", "manual": true], activated: true)
        callback(.final("stale"))
        fluidResults.last?(.recording)
        fluidResults.last?(.partial("private"))
        XCTAssertEqual(recorder.finishes, 1)
        voice.receive(["op": "finish", "id": "a"], activated: false)
        fluidResults.last?(.final("Ciao"))
        fluidResults.last?(.final("duplicate"))
        XCTAssertEqual(apple, ["tr-TR"])
        XCTAssertEqual(fluidResults.count, 3)
        XCTAssertTrue(FluidSpeech.supports("auto"))
        for (language, fluid, nano) in [("it-IT", true, true), ("ja-JP", false, true), ("ru-RU", true, false), ("tr-TR", false, false)] {
            XCTAssertEqual(FluidSpeech.supports(language, model: .fluid), fluid, language)
            XCTAssertEqual(FluidSpeech.supports(language, model: .nano), nano, language)
        }
        XCTAssertEqual(events.compactMap { $0["type"] },
                       ["preparing", "preparing", "preparing", "recording", "level",
                        "preparing", "recording", "final"])
        XCTAssertEqual(events.last?["text"], "Ciao")
    }

    func testEarlyFinishWhilePreparingCancelsAndReportsError() {
        let recorder = Recording()
        var callback: NativeVoice.RecognitionCallback?
        var events = [[String: String]]()
        let voice = NativeVoice(emit: { events.append($0) }, fluid: { _, receive in
            callback = receive
            return recorder
        })
        voice.receive(["op": "listen", "id": "a", "language": "auto", "continuous": true], activated: true)
        voice.receive(["op": "finish", "id": "a"], activated: false)
        callback?(.recording)
        callback?(.final(""))
        XCTAssertTrue(recorder.cancelled)
        XCTAssertEqual(events.compactMap { $0["type"] }, ["preparing", "error"])
    }

    func testListenRequiresExactlyOneModeAndActivation() {
        var events = [[String: String]]()
        var captures = 0
        let voice = NativeVoice(emit: { events.append($0) }, listen: { _, _ in
            XCTFail("Invalid request opened the microphone")
            return Recording()
        }, fluid: { _, _ in
            captures += 1
            return Recording()
        })
        let invalid: [[String: Any]] = [
            ["op": "listen", "id": "a", "language": "auto"],
            ["op": "listen", "id": "a", "language": "auto", "continuous": false],
            ["op": "listen", "id": "a", "language": "auto", "manual": false],
            ["op": "listen", "id": "a", "language": "auto", "manual": false, "continuous": false],
            ["op": "listen", "id": "a", "language": "auto", "manual": true, "continuous": true],
        ]
        for body in invalid { voice.receive(body, activated: true) }
        for value: Any in [1, "true", NSNull()] {
            voice.receive(["op": "listen", "id": "a", "language": "auto", "continuous": value], activated: true)
            voice.receive(["op": "listen", "id": "a", "language": "auto", "manual": value], activated: true)
        }
        XCTAssertEqual(captures, 0)
        XCTAssertTrue(events.isEmpty)
        voice.receive(["op": "listen", "id": "a", "language": "auto", "continuous": true], activated: false)
        voice.receive(["op": "listen", "id": "a", "language": "auto", "manual": true], activated: false)
        XCTAssertEqual(captures, 0)
        XCTAssertEqual(events.compactMap { $0["reason"] }, ["activation", "activation"])
    }

    func testManualEarlyFinalKeepsTurnAndCorrectionsAcrossFreshTimebase() {
        let recording = Recording()
        var callback: NativeVoice.RecognitionCallback!
        var events = [[String: String]]()
        let voice = NativeVoice(emit: { events.append($0) }, listen: { _, handler in
            callback = handler
            return recording
        }, fluid: { _, _ in nil })
        voice.receive(["op": "listen", "id": "a", "language": "auto", "manual": true], activated: true)
        callback(.recording)
        callback(.final("Book a train", .init(text: "Book a train", start: 0, end: 2, settled: true)))
        XCTAssertFalse(recording.cancelled)
        XCTAssertEqual(recording.rearms, 1)
        XCTAssertEqual(events.compactMap { $0["type"] }, ["preparing", "recording"])
        callback(.partial("to Paris", .init(text: "to Paris", start: 0, end: 1, settled: false)))
        callback(.final("to Zurich", .init(text: "to Zurich", start: 0, end: 1, settled: true)))
        XCTAssertFalse(events.contains { $0["type"] == "final" })
        voice.receive(["op": "finish", "id": "a"], activated: false)
        XCTAssertEqual(recording.finishes, 1)
        callback(.error("No speech detected"))
        XCTAssertEqual(recording.finishes, 1)
        XCTAssertEqual(events.last, ["id": "a", "type": "final", "text": "Book a train to Zurich"])
        XCTAssertEqual(events.compactMap { $0["type"] }, ["preparing", "recording", "final"])
    }

    func testManualRecordingWaitsForFinishWithoutSilenceDeadline() async throws {
        let recording = Recording()
        var callback: NativeVoice.RecognitionCallback!
        var events = [[String: String]]()
        let voice = NativeVoice(emit: { events.append($0) }, listen: { _, handler in
            callback = handler
            return recording
        }, fluid: { _, _ in nil })
        voice.receive(["op": "listen", "id": "a", "language": "auto", "manual": true], activated: true)
        callback(.recording)
        callback(.partial("one"))
        callback(.final("one"))
        XCTAssertEqual(recording.rearms, 1)
        try await Task.sleep(for: .milliseconds(3500))
        callback(.level(0.15, 0.1))
        XCTAssertEqual(recording.finishes, 0)
        voice.receive(["op": "finish", "id": "a"], activated: false)
        XCTAssertEqual(recording.finishes, 1)
        callback(.final("two three"))
        XCTAssertEqual(events.last?["text"], "one two three")
        XCTAssertEqual(recording.rearms, 1)
        XCTAssertFalse(events.contains { $0["type"] == "silence" || $0["type"] == "partial" })
    }

    func testAutoSendOnlyMonitorsAnOptedInManualCaptureUntilFinishOrReplacement() {
        var events = [[String: String]]()
        var results = [NativeVoice.RecognitionCallback]()
        var changes = [@MainActor @Sendable (VoiceEndpoint.Event) -> Void]()
        var recordings = [Recording]()
        let voice = NativeVoice(emit: { events.append($0) }, fluid: { _, result in
            let recording = Recording()
            recordings.append(recording)
            results.append(result)
            return recording
        }, makeEndpoint: { change in
            changes.append(change)
            return VoiceEndpoint(onChange: change)
        }, playback: { Playback() })
        let listen: [String: Any] = ["op": "listen", "id": "a", "language": "auto", "manual": true, "autoSend": true]
        for invalid in [["manual": false, "continuous": true], ["manual": 1], ["autoSend": 1],
                        ["autoSend": "true"], ["autoSend": false]] as [[String: Any]] {
            voice.receive(listen.merging(invalid) { _, new in new }, activated: true)
        }
        XCTAssertTrue(recordings.isEmpty)
        voice.receive(listen, activated: true)
        results[0](.recording)
        results[0](.final("Book"))
        results[0](.partial("a flight"))
        XCTAssertEqual(events.last, ["id": "a", "type": "hypothesis", "text": "Book a flight"])
        changes[0](.endpoint)
        XCTAssertEqual(events.last, ["id": "a", "type": "endpoint"])
        changes[0](.continued)
        XCTAssertEqual(events.last, ["id": "a", "type": "continued"])
        XCTAssertEqual(recordings[0].finishes, 0)
        voice.receive(["op": "finish", "id": "a"], activated: false)
        XCTAssertEqual(recordings[0].finishes, 1)
        XCTAssertNil(recordings[0].endpoint)
        changes[0](.endpointConfirmed)
        results[0](.partial("a flight to"))
        XCTAssertEqual(events.last?["type"], "continued")
        results[0](.final("a flight to Rome"))
        XCTAssertEqual(events.last?["text"], "Book a flight to Rome")
        voice.receive(listen, activated: true)
        results[1](.recording)
        changes[0](.endpoint)
        XCTAssertEqual(events.last?["type"], "recording")
        voice.receive(["op": "speak", "id": "b", "language": "auto", "text": "Hello"], activated: false)
        XCTAssertNil(recordings[1].endpoint)
        changes[1](.endpoint)
        XCTAssertEqual(events.last?["type"], "ready")
        var manual = listen
        manual["autoSend"] = nil
        voice.receive(manual, activated: true)
        results[2](.recording)
        results[2](.partial("private"))
        XCTAssertEqual(events.last?["type"], "recording")
        XCTAssertEqual(changes.count, 2)
        voice.reset()
    }

    func testFinalOnlyIncludesCurrentTurnAndSurvivesFinish() {
        var callback: NativeVoice.RecognitionCallback?
        var events = [[String: String]]()
        let recording = Recording()
        let voice = NativeVoice(emit: { events.append($0) }, listen: { _, handler in
            callback = handler
            return recording
        }, fluid: { _, _ in nil })
        let listen: [String: Any] = ["op": "listen", "id": "turn", "language": "auto", "manual": true]
        voice.receive(listen, activated: true)
        callback?(.recording)
        callback?(.partial("One sentence", .init(text: "One sentence", start: 0, end: 2, settled: true)))
        voice.receive(["op": "finish", "id": "turn"], activated: false)
        callback?(.final("Another sentence", .init(text: "Another sentence", start: 3, end: 5, settled: true)))
        XCTAssertEqual(events.last?["text"], "One sentence Another sentence")
        voice.receive(listen, activated: true)
        callback?(.recording)
        voice.receive(["op": "finish", "id": "turn"], activated: false)
        callback?(.final("New message", .init(text: "New message", start: 7, end: 9, settled: true)))
        XCTAssertEqual(events.last?["text"], "New message")
    }

    func testUntimedRecognitionBoundaryKeepsEarlierSentences() {
        var transcript = VoiceTranscript()
        _ = transcript.update("Yes", start: 0, end: 0, settled: true)
        XCTAssertEqual(transcript.update("Yes please", start: 0, end: 0), "Yes please")
        _ = transcript.update("Yes please", start: 0, end: 0, settled: true)
        XCTAssertEqual(transcript.update("Next question", start: 0, end: 0), "Yes please Next question")
        XCTAssertEqual(transcript.update("", start: nil, end: nil), "Yes please Next question")
    }

    func testNoCloudRecognitionRequest() {
        let request = AppleRecording.makeRequest()
        XCTAssertTrue(request.requiresOnDeviceRecognition)
        XCTAssertTrue(request.shouldReportPartialResults)
    }

    func testFinishKeepsFinalAndDropsStaleCallbacksEvenForReusedID() {
        var events = [[String: String]]()
        var callbacks = [NativeVoice.RecognitionCallback]()
        var recordings = [Recording]()
        let voice = NativeVoice(emit: { events.append($0) }, listen: { _, callback in
            callbacks.append(callback)
            let recording = Recording()
            recordings.append(recording)
            return recording
        }, fluid: { _, _ in nil })
        func send(_ op: String, id: String = "a") {
            var body: [String: Any] = ["op": op, "id": id, "language": "en-US"]
            if op == "listen" { body["manual"] = true }
            voice.receive(body, activated: true)
        }
        send("listen")
        send("cancel", id: "other")
        XCTAssertFalse(recordings[0].cancelled)
        send("cancel")
        XCTAssertTrue(recordings[0].cancelled)
        send("listen")
        callbacks[0](.final("stale"))
        callbacks[1](.recording)
        callbacks[1](.partial("one"))
        send("finish")
        send("finish")
        XCTAssertEqual(recordings[1].finishes, 1)
        callbacks[1](.final("one two"))
        callbacks[1](.error("late"))
        XCTAssertEqual(events, [
            ["id": "a", "type": "preparing"],
            ["id": "a", "type": "preparing"],
            ["id": "a", "type": "recording"],
            ["id": "a", "type": "final", "text": "one two"]
        ])
        XCTAssertTrue(recordings[1].cancelled)
    }

    func testRefusalsNeverStartCaptureAndResetPendingPermission() {
        let recording = Recording()
        var callback: NativeVoice.RecognitionCallback?
        var events = [[String: String]]()
        let voice = NativeVoice(emit: { events.append($0) }, listen: { _, result in
            callback = result
            return recording
        }, fluid: { _, _ in nil })
        let listen: [String: Any] = ["op": "listen", "id": "a", "language": "auto", "manual": true]
        voice.receive(listen, activated: false)
        voice.receive(["op": "listen", "id": "", "language": "auto", "manual": true], activated: true)
        voice.receive(["op": "listen", "id": "a", "language": "auto", "manual": true, "cloud": true], activated: true)
        voice.receive(["op": "listen", "id": "a", "language": "auto", "manual": true, "continuous": true], activated: true)
        XCTAssertNil(callback)
        XCTAssertEqual(events.compactMap { $0["type"] }, ["error"])
        XCTAssertEqual(events.first?["reason"], "activation")
        voice.receive(listen, activated: true)
        XCTAssertEqual(events.last?["type"], "preparing")
        voice.reset()
        XCTAssertTrue(recording.cancelled)
        let count = events.count
        callback?(.partial("late"))
        callback?(.final("late"))
        XCTAssertEqual(events.count, count)
    }
}
