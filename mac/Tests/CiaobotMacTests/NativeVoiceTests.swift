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

    private final class DuplexInput: RecordingInput {
        var isVoiceProcessingEnabled = true
        let format = AVAudioFormat(standardFormatWithSampleRate: 44100,
                                   channelLayout: AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_DiscreteInOrder | 3)!)
        var tap: (@Sendable (AVAudioPCMBuffer) -> Void)?
        var reject = false
        func install(format: AVAudioFormat?, block: @escaping @Sendable (AVAudioPCMBuffer) -> Void) throws {
            // Running VoiceProcessingIO rejects a client SetFormat.
            if reject || format != nil { throw NSError(domain: NSOSStatusErrorDomain, code: -10865) }
            tap = block
        }
    }

    func testDuplexTapKeepsRunningFormatAndExcludesPlaybackReferences() async throws {
        let input = DuplexInput()
        let pcm = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: input.format, frameCapacity: 441))
        pcm.frameLength = 441
        let channels = try XCTUnwrap(pcm.floatChannelData)
        for i in 0..<441 {
            channels[0][i] = 0.001
            channels[1][i] = 1
            channels[2][i] = 1
        }
        let meter = expectation(description: "Only microphone energy")
        let appended = expectation(description: "Only microphone audio")
        try AppleRecording.installTap(input, append: { buffer in
            XCTAssertEqual(buffer.format.channelCount, 1)
            XCTAssertEqual(buffer.format.sampleRate, 44100)
            XCTAssertEqual(buffer.frameLength, 441)
            XCTAssertEqual(buffer.floatChannelData?[0][440], 0.001)
            appended.fulfill()
        }, result: { event in
            if case let .level(level, seconds) = event {
                XCTAssertLessThan(level, VoiceMeter.speechLevel)
                XCTAssertEqual(seconds, 0.01, accuracy: 0.00001)
                meter.fulfill()
            }
        })
        try XCTUnwrap(input.tap)(pcm)
        await fulfillment(of: [appended, meter], timeout: 1)
    }

    func testDuplexExtractionFailureEndsTapWithOneError() async throws {
        let input = DuplexInput()
        let format = try XCTUnwrap(AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 44100,
                                                 channels: 2, interleaved: false))
        let pcm = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1))
        let later = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: input.format, frameCapacity: 1))
        later.frameLength = 1
        for channel in 0..<3 { later.floatChannelData?[channel][0] = 0 }
        var errors: [String] = []
        try AppleRecording.installTap(input, append: { _ in XCTFail("Unexpected audio") }, result: { event in
            guard case .error(let message) = event else { return XCTFail("Unexpected meter event") }
            errors.append(message)
        })
        let tap = try XCTUnwrap(input.tap)
        tap(pcm)
        await withCheckedContinuation { done in DispatchQueue.main.async { done.resume() } }
        XCTAssertTrue(errors.isEmpty)
        pcm.frameLength = 1
        tap(pcm)
        tap(pcm)
        tap(later)
        await withCheckedContinuation { done in DispatchQueue.main.async { done.resume() } }
        XCTAssertEqual(errors, ["Could not extract microphone audio for voice monitoring."])
    }

    func testCapturePropagatesTapRejection() {
        let input = DuplexInput()
        input.reject = true
        XCTAssertThrowsError(try AppleRecording.installTap(input, append: { _ in XCTFail() }, result: { _ in XCTFail() })) {
            XCTAssertEqual(($0 as NSError).code, -10865)
        }
        XCTAssertNil(input.tap)
    }

    func testStandaloneCapturePreservesChannels() throws {
        let input = DuplexInput()
        input.isVoiceProcessingEnabled = false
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

    func testDuplexPlaybackStartsOnCurrentAudioRoute() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["TEST_DUPLEX_AUDIO"] == "1",
                          "Requires a Mac with an input and output device")
        for alreadyPlaying in [false, true] {
            let engine = AVAudioEngine()
            let player = AVAudioPlayerNode()
            let speech = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 22050, channels: 1))
            func connectPlayer() {
                engine.attach(player)
                engine.connect(player, to: engine.mainMixerNode, format: speech)
            }
            if alreadyPlaying {
                connectPlayer()
                try engine.start()
                engine.stop()
            }
            try ApplePlayback.configureDuplex(engine)
            XCTAssertTrue(engine.inputNode.isVoiceProcessingInputMuted)
            let audio = RecognitionInput()
            audio.replace(with: AppleRecording.makeRequest())
            if !alreadyPlaying { connectPlayer() }
            engine.mainMixerNode.installTap(onBus: 0, bufferSize: 1024, format: nil) { @Sendable _, _ in }
            defer {
                engine.stop()
                engine.mainMixerNode.removeTap(onBus: 0)
            }
            XCTAssertEqual(engine.inputNode.outputFormat(forBus: 0).sampleRate,
                           engine.outputNode.inputFormat(forBus: 0).sampleRate)
            try engine.start()
            XCTAssertTrue(engine.isRunning)
            // Recognition becomes ready asynchronously, after playback starts.
            let nativeFormat = engine.inputNode.outputFormat(forBus: 0)
            try AppleRecording.installTap(engine.inputNode, append: { audio.append($0) }, result: { _ in })
            defer { engine.inputNode.removeTap(onBus: 0) }
            XCTAssertEqual(engine.inputNode.outputFormat(forBus: 0), nativeFormat)
        }
    }

    func testPlaybackNeedsRecentTranscriptNotJustAClick() {
        var gate = VoiceActivation()
        let now = Date()
        gate.record(now: now)
        XCTAssertFalse(gate.canMonitor(now: now))
        gate.completed("final", text: "hello", now: now)
        XCTAssertTrue(gate.canMonitor(now: now))
        XCTAssertFalse(gate.canMonitor(now: now.addingTimeInterval(301)))
        gate.completed("interrupt", now: now)
        XCTAssertFalse(gate.consume(now: now.addingTimeInterval(2)))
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

    func testNoiseEchoAndSeparatedBurstsDoNotInterrupt() {
        var gate = BargeIn(reply: "This is my answer.")
        for _ in 0..<20 { gate.sample(level: 0.7, seconds: 0.1) }
        XCTAssertNil(gate.confirm("this is my answer"))
        for _ in 0..<4 { gate.sample(level: 0, seconds: 0.1) }
        for _ in 0..<6 { gate.sample(level: 0.6, seconds: 0.1) }
        XCTAssertNil(gate.confirm("wait"))
        for _ in 0..<4 { gate.sample(level: 0, seconds: 0.1) }
        for _ in 0..<6 { gate.sample(level: 0.6, seconds: 0.1) }
        XCTAssertNil(gate.confirm("wait please"))
        for _ in 0..<5 { gate.sample(level: 0.6, seconds: 0.1) }
        XCTAssertEqual(gate.confirm("wait please stop"), "wait please stop")
    }

    func testEchoWithRecognitionEditsCannotInterruptOrSupplyTheFirstSecond() {
        var gate = BargeIn(reply: "I heard 4 words. Try speaking over me for a second.")
        gate.sample(level: 0.6, seconds: 1.2)
        XCTAssertNil(gate.confirm("I heard four words"))
        XCTAssertNil(gate.confirm("I heard four words try speak"))
        XCTAssertNil(gate.confirm("I heard four words try speaking for a second"))
        XCTAssertNil(gate.confirm("I heard four words try speaking for a second actually wait"))
        XCTAssertNil(gate.sample(level: 0.6, seconds: 0.7))
        XCTAssertNil(gate.confirm("I heard four words try speaking for a second actually wait please"))
        XCTAssertEqual(gate.sample(level: 0.6, seconds: 0.31), "actually wait please")
    }

    func testEchoWithMisheardOpeningAndPartialLastWord() {
        var gate = BargeIn(reply: "Try speaking over me for a second.")
        gate.sample(level: 0.6, seconds: 1.3)
        XCTAssertNil(gate.confirm("dry speaking over me for a sec"))
    }

    func testEchoPrefixIsRemovedFromPromotedRequestThroughFinal() {
        let playback = Playback()
        var events = [[String: String]]()
        let voice = NativeVoice(emit: { events.append($0) }, playback: { playback })
        voice.receive(["op": "speak", "id": "r", "language": "auto", "monitor": true,
                       "text": "I heard 4 words. Try speaking over me."], activated: true)
        let receive = playback.callbacks[0]
        receive(.level(0.45, 1.2))
        receive(.partial("I heard four words"))
        XCTAssertFalse(playback.stopped)
        receive(.level(0.45, 1.1))
        receive(.partial("I heard four words actually wait"))
        receive(.final("I heard four words actually wait for me"))
        XCTAssertEqual(events.first { $0["type"] == "interrupt" }?["text"], "actually wait")
        XCTAssertEqual(events.last?["text"], "actually wait for me")
    }

    func testBargeInRequiresAtLeastOneSecondOfVoicedInput() {
        var gate = BargeIn(reply: "Welcome")
        gate.sample(level: 0.7, seconds: 0.75)
        XCTAssertNil(gate.confirm("please stop"))
        XCTAssertNil(gate.sample(level: 0.7, seconds: 0.24))
        XCTAssertNil(gate.confirm("please stop now"), "0.99 seconds is too early")
        XCTAssertEqual(gate.sample(level: 0.7, seconds: 0.01), "please stop now")
        XCTAssertEqual(gate.confirm("please stop now"), "please stop now")
    }

    func testRecentSpeechCanCrossThresholdBetweenRecognitionUpdates() {
        var gate = BargeIn(reply: "Hello there")
        for _ in 0..<8 { gate.sample(level: 0.7, seconds: 0.1) }
        XCTAssertNil(gate.confirm("can we pause"))
        XCTAssertEqual(gate.sample(level: 0.7, seconds: 0.2), "can we pause")
        var stale = BargeIn(reply: "Welcome")
        XCTAssertNil(stale.confirm("hmm"))
        for _ in 0..<12 { XCTAssertNil(stale.sample(level: 0.7, seconds: 0.1)) }
    }

    func testQuietSpeechWithWordGapsAndDelayedRecognitionCanInterrupt() {
        var gate = BargeIn(reply: "Let me finish the answer.")
        gate.sample(level: 0.15, seconds: 0.38)
        gate.sample(level: 0, seconds: 0.18)
        XCTAssertNil(gate.confirm("actually wait"))
        XCTAssertNil(gate.sample(level: 0.16, seconds: 0.42))
        XCTAssertEqual(gate.sample(level: 0.15, seconds: 0.06), "actually wait")
        var late = BargeIn(reply: "All done.")
        late.sample(level: 0.5, seconds: 1.15)
        late.sample(level: 0, seconds: 0.42)
        XCTAssertEqual(late.confirm("change my order"), "change my order")
    }

    func testBackgroundNoiseAndOneBriefWordCannotAccumulateIntoSpeech() {
        var gate = BargeIn(reply: "Here is your reply")
        for _ in 0..<15 { XCTAssertNil(gate.sample(level: 0.07, seconds: 0.1)) }
        XCTAssertNil(gate.confirm("hey"))
        gate.sample(level: 0.6, seconds: 0.2)
        gate.sample(level: 0, seconds: 0.5)
        for _ in 0..<15 { XCTAssertNil(gate.sample(level: 0.3, seconds: 0.1)) }
    }
    func testInterruptionRevokesFollowUpButPreservesOnlyAFreshGesture() {
        let now = Date()
        var gate = VoiceActivation()
        for op in ["stop", "cancel"] {
            gate.completed("final", text: "hello", now: now)
            gate.record(now: now)
            gate.interrupt(op)
            XCTAssertTrue(gate.consume(now: now), op)
            XCTAssertFalse(gate.consume(now: now), op)

            gate.completed("final", text: "hello", now: now)
            gate.record(now: now)
            gate.interrupt(op)
            gate.completed("end", now: now)
            XCTAssertFalse(gate.consume(now: now.addingTimeInterval(2)), op)
        }
        gate.record(now: now)
        gate.completed("final", text: "hello", now: now)
        gate.clear()
        XCTAssertFalse(gate.consume(now: now))
    }

    func testFollowUpRequiresVoiceTurnAndSurvivesLongPlaybackOnlyOnce() {
        let start = Date()
        let end = start.addingTimeInterval(600)
        var gate = VoiceActivation()
        gate.completed("end", now: start)
        XCTAssertFalse(gate.consume(now: start), "Read-aloud alone cannot enable recording")
        gate.record(now: start)
        XCTAssertTrue(gate.consume(now: start))
        gate.completed("final", text: "open this chat", now: start)
        gate.beginPlayback(conversational: true, now: start)
        gate.completed("end", now: end)
        XCTAssertTrue(gate.consume(now: end))
        XCTAssertFalse(gate.consume(now: end))
        gate.completed("final", text: "another turn", now: end)
        gate.clear()
        gate.completed("end", now: end)
        XCTAssertFalse(gate.consume(now: end), "End must revoke pending follow-up")
        gate.completed("final", text: "open chat", now: start)
        XCTAssertTrue(gate.consume(now: start.addingTimeInterval(5)), "A silent reply can also resume")
        gate.completed("final", text: "long reply", now: start)
        gate.beginPlayback(conversational: true, now: start)
        gate.completed("end", now: end)
        gate.beginPlayback(conversational: true, now: end)
        gate.completed("end", now: end.addingTimeInterval(20))
        XCTAssertTrue(gate.consume(now: end.addingTimeInterval(22)), "Resume after the last speech chunk")
    }

    func testStandaloneAndLatePlaybackCannotRenewExpiredMicPermission() {
        let now = Date()
        for conversational in [false, true] {
            var gate = VoiceActivation()
            gate.completed("final", text: "hello", now: now)
            gate.beginPlayback(conversational: conversational, now: now.addingTimeInterval(conversational ? 301 : 1))
            gate.completed("end", now: now.addingTimeInterval(310))
            XCTAssertFalse(gate.consume(now: now.addingTimeInterval(311)))
        }
    }

    private final class Recording: VoiceRecording {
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
        var callbacks = [NativeVoice.RecognitionCallback]()
        var recordings = [Recording]()
        var output: ((PlaybackEvent) -> Void)?
        var chosen: String?
        var preparing = false
        var speech: SpeechPlan?
        func start(_ speech: SpeechPlan, language: String, rate: Float, output: String, event: @escaping @MainActor (PlaybackEvent) -> Void) {
            self.speech = speech
            chosen = output
            self.output = event
            event(preparing ? .loading : .ready)
        }
        func monitor(language: String, result: @escaping NativeVoice.RecognitionCallback) -> VoiceRecording? {
            callbacks.append(result)
            let recording = Recording()
            recordings.append(recording)
            return recording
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
        XCTAssertTrue(player.callbacks.isEmpty)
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
        for enabled in [false, true] {
            var reply: [String: Any] = read
            reply["monitor"] = enabled
            for activated in [false, true] {
                voice.receive(reply, activated: activated)
                voice.receive(["op": "pause", "id": "r"], activated: true)
                playback.output?(.ready)
                voice.receive(["op": "resume", "id": "r"], activated: true)
            }
        }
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
        voice.receive(["op": "speak", "id": "r", "language": "auto", "text": "Plain reply",
                       "monitor": false], activated: true)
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

    func testNativeOutputSelectionDoesNotArmStandaloneListen() {
        let playback = Playback()
        let voice = NativeVoice(emit: { _ in }, playback: { playback })
        for output in ["phonon", "apple"] {
            voice.receive(["op": "speak", "id": "a", "language": "en-US", "text": "Hello",
                           "output": output], activated: true)
            XCTAssertEqual(playback.chosen, output)
            XCTAssertTrue(playback.recordings.isEmpty)
        }
        voice.receive(["op": "speak", "id": "b", "language": "auto", "text": "Hello",
                       "monitor": true], activated: true)
        XCTAssertEqual(playback.chosen, "phonon")
        XCTAssertEqual(playback.recordings.count, 1)
    }

    func testModelPreparationHonorsMuteAndStopBeforeFirstBuffer() {
        let playback = Playback()
        playback.preparing = true
        var events = [[String: String]]()
        let voice = NativeVoice(emit: { events.append($0) }, playback: { playback })
        let speak: [String: Any] = ["op": "speak", "id": "r", "language": "en-US",
                                    "text": "Hello", "monitor": true, "output": "phonon"]
        voice.receive(speak, activated: true)
        XCTAssertEqual(events.last?["type"], "loading")
        XCTAssertTrue(playback.recordings.isEmpty)
        voice.receive(["op": "monitor", "id": "r", "enabled": false], activated: false)
        playback.output?(.ready)
        XCTAssertTrue(playback.recordings.isEmpty)
        voice.receive(speak, activated: true)
        voice.receive(["op": "stop", "id": "r"], activated: false)
        playback.output?(.ready)
        XCTAssertTrue(playback.recordings.isEmpty)
        XCTAssertEqual(events.last?["type"], "loading")
    }

    func testStopOrMuteRacingWithInterruptReleasesCapture() {
        for op in ["stop", "monitor"] {
            var events = [[String: String]]()
            let playback = Playback()
            let voice = NativeVoice(emit: { events.append($0) }, playback: { playback })
            voice.receive(["op": "speak", "id": "a", "language": "auto", "text": "Hello", "monitor": true], activated: true)
            let callback = playback.callbacks[0]
            for _ in 0..<11 { callback(.level(0.6, 0.1)) }
            callback(.partial("one more thing"))
            var message: [String: Any] = ["op": op, "id": "a"]
            if op == "monitor" { message["enabled"] = false }
            voice.receive(message, activated: false)
            callback(.final("late"))
            XCTAssertTrue(playback.recordings[0].cancelled)
            XCTAssertEqual(events.last?["type"], op == "stop" ? "silence" : "end")
        }
    }

    func testMutedReplyCanUnmuteAndRefreshAnExpiredRecognizerWithoutEndingAudio() {
        let playback = Playback()
        let voice = NativeVoice(emit: { _ in }, playback: { playback })
        voice.receive(["op": "speak", "id": "a", "language": "auto", "text": "Hello", "monitor": false], activated: true)
        let enable: [String: Any] = ["op": "monitor", "id": "a", "enabled": true]
        voice.receive(enable, activated: false)
        XCTAssertTrue(playback.callbacks.isEmpty)
        voice.receive(enable, activated: true)
        playback.callbacks[0](.limit)
        XCTAssertTrue(playback.recordings[0].cancelled)
        XCTAssertEqual(playback.callbacks.count, 2)
        XCTAssertFalse(playback.stopped)
        playback.output?(.end)
        XCTAssertTrue(playback.recordings[1].cancelled)
    }

    func testMonitoredPlaybackKeepsRecognitionAndSuppressesLateEnd() {
        var events = [[String: String]]()
        let playback = Playback()
        let voice = NativeVoice(emit: { events.append($0) }, playback: { playback })
        var speak: [String: Any] = ["op": "speak", "id": "a", "language": "auto", "text": "Welcome"]
        let enable: [String: Any] = ["op": "monitor", "id": "a", "enabled": true]
        voice.receive(speak, activated: true)
        voice.receive(enable, activated: true)
        XCTAssertTrue(playback.callbacks.isEmpty)
        speak["monitor"] = true
        voice.receive(speak, activated: false)
        XCTAssertTrue(playback.callbacks.isEmpty)
        voice.receive(speak, activated: true)
        playback.stopped = false
        playback.output?(.level(0.5))
        XCTAssertEqual(events.last?["output"], "0.5")
        voice.receive(["op": "monitor", "id": "a", "enabled": false], activated: false)
        XCTAssertTrue(playback.recordings[0].cancelled)
        voice.receive(enable, activated: true)
        playback.callbacks[0](.final("late"))
        let callback = playback.callbacks[1]
        for _ in 0..<11 { callback(.level(0.6, 0.1)) }
        XCTAssertEqual(events.last?["mic"], "0.6")
        callback(.partial("welcome"))
        voice.receive(["op": "extend", "id": "a"], activated: false)
        XCTAssertFalse(events.contains { $0["type"] == "silence" })
        XCTAssertFalse(playback.stopped)
        callback(.level(0.6, 1.05))
        callback(.partial("please change"))
        XCTAssertTrue(playback.stopped)
        XCTAssertFalse(playback.recordings[1].cancelled)
        voice.receive(["op": "extend", "id": "a"], activated: false)
        playback.output?(.end)
        voice.receive(["op": "finish", "id": "a"], activated: false)
        callback(.final("please change it"))
        XCTAssertEqual(events.suffix(6), [
            ["id": "a", "type": "interrupt", "text": "please change"],
            ["id": "a", "type": "partial", "text": "please change"],
            ["id": "a", "type": "silence", "text": "3350"],
            ["id": "a", "type": "silence", "text": "3350"],
            ["id": "a", "type": "silence", "text": "0"],
            ["id": "a", "type": "final", "text": "please change it"]
        ])
    }

    func testRejectedFinalDoesNotDisarmTheRemainderOfPlayback() {
        let playback = Playback()
        var events = [[String: String]]()
        let voice = NativeVoice(emit: { events.append($0) }, playback: { playback })
        voice.receive(["op": "speak", "id": "a", "language": "auto", "text": "Welcome",
                       "monitor": true], activated: true)
        playback.callbacks[0](.final("welcome"))
        XCTAssertEqual(playback.callbacks.count, 2)
        let callback = playback.callbacks.last!
        callback(.level(0.45, 1.1))
        callback(.partial("I would like"))
        callback(.final("I would like to interrupt"))
        XCTAssertEqual(events.last?["text"], "I would like to interrupt")
        XCTAssertTrue(playback.stopped)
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

    func testContinuousDictationWaitsForFinishAcrossSegmentsAndRecordingLimit() throws {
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
        voice.receive(["op": "conversation", "active": false], activated: false)
        receive(.limit)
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
        callback?(.partial("next turn"))
        XCTAssertEqual(events.last, ["id": "b", "type": "silence", "text": "3350"])
        voice.reset()
    }

    func testContinuousAndManualSelectFluidAndCancellationDropsPendingFinal() throws {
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
        voice.receive(["op": "listen", "id": "a", "language": "auto"], activated: true)
        voice.receive(["op": "listen", "id": "a", "language": "tr-TR", "continuous": true], activated: true)
        let listen: [String: Any] = ["op": "listen", "id": "a", "language": "it-IT", "continuous": true]
        voice.receive(listen, activated: true, mayStart: { false })
        XCTAssertEqual(recorder.mayStart?(), false)
        let callback = try XCTUnwrap(fluidResults.first)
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
        fluidResults.last?(.limit)
        XCTAssertEqual(recorder.finishes, 1)
        voice.receive(["op": "finish", "id": "a"], activated: false)
        fluidResults.last?(.final("Ciao"))
        fluidResults.last?(.final("duplicate"))
        XCTAssertEqual(apple, ["auto", "tr-TR"])
        XCTAssertEqual(fluidResults.count, 2)
        XCTAssertTrue(FluidSpeech.supports("auto"))
        XCTAssertEqual(events.compactMap { $0["type"] },
                       ["preparing", "preparing", "recording", "level", "preparing", "recording", "final"])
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

    func testContinuousDictationRequiresBooleanAndActivation() {
        var events = [[String: String]]()
        let voice = NativeVoice(emit: { events.append($0) }, listen: { _, _ in
            XCTFail("Invalid request opened the microphone")
            return Recording()
        })
        for value: Any in [1, "true", NSNull()] {
            voice.receive(["op": "listen", "id": "a", "language": "auto", "continuous": value], activated: true)
        }
        voice.receive(["op": "listen", "id": "a", "language": "auto", "continuous": true], activated: false)
        XCTAssertEqual(events.compactMap { $0["reason"] }, ["activation"])
    }

    func testEarlyAppleFinalKeepsTurnAndCorrectionsAcrossFreshTimebase() {
        let recording = Recording()
        var callback: NativeVoice.RecognitionCallback!
        var events = [[String: String]]()
        let voice = NativeVoice(emit: { events.append($0) }, listen: { _, handler in
            callback = handler
            return recording
        })
        voice.receive(["op": "listen", "id": "a", "language": "auto"], activated: true)
        callback(.final("Book a train", .init(text: "Book a train", start: 0, end: 2, settled: true)))
        XCTAssertFalse(recording.cancelled)
        XCTAssertEqual(recording.rearms, 1)
        XCTAssertEqual(events.last?["type"], "silence")
        callback(.partial("to Paris", .init(text: "to Paris", start: 0, end: 1, settled: false)))
        XCTAssertEqual(events.last?["text"], "Book a train to Paris")
        callback(.final("to Zurich", .init(text: "to Zurich", start: 0, end: 1, settled: true)))
        XCTAssertEqual(events.last?["text"], "Book a train to Zurich")
        XCTAssertFalse(events.contains { $0["type"] == "final" })
        callback(.limit)
        callback(.error("No speech detected"))
        XCTAssertEqual(recording.finishes, 1)
        XCTAssertEqual(events.last, ["id": "a", "type": "final", "text": "Book a train to Zurich"])
    }

    func testQuietResumptionBuysTimeForDelayedRecognition() async throws {
        let recording = Recording()
        var callback: NativeVoice.RecognitionCallback!
        var events = [[String: String]]()
        let voice = NativeVoice(emit: { events.append($0) }, listen: { _, handler in
            callback = handler
            return recording
        })
        voice.receive(["op": "listen", "id": "a", "language": "auto"], activated: true)
        callback(.partial("one"))
        callback(.final("one"))
        XCTAssertEqual(recording.rearms, 1)
        try await Task.sleep(for: .milliseconds(2900))
        callback(.level(0.15, 0.1))
        try await Task.sleep(for: .milliseconds(700))
        XCTAssertEqual(recording.finishes, 0)
        callback(.partial("two"))
        voice.receive(["op": "finish", "id": "a"], activated: false)
        callback(.final("two three"))
        XCTAssertEqual(events.last?["text"], "one two three")
        XCTAssertEqual(recording.rearms, 1)
    }

    func testUnchangedFinalDoesNotRestartQuietCountdown() async throws {
        let recording = Recording()
        var callback: NativeVoice.RecognitionCallback!
        var events = [[String: String]]()
        let voice = NativeVoice(emit: { events.append($0) }, listen: { _, handler in
            callback = handler
            return recording
        })
        voice.receive(["op": "listen", "id": "a", "language": "auto"], activated: true)
        callback(.partial("finished"))
        try await Task.sleep(for: .seconds(1))
        callback(.final("finished"))
        callback(.level(0.07, 0.1))
        try await Task.sleep(for: .milliseconds(2700))
        XCTAssertEqual(recording.finishes, 1)
        XCTAssertEqual(events.last, ["id": "a", "type": "silence", "text": "0"])
        callback(.final(""))
        XCTAssertEqual(events.last, ["id": "a", "type": "final", "text": "finished"])
    }

    func testFinalOnlyIncludesCurrentTurnAndSurvivesAPause() async throws {
        var callback: NativeVoice.RecognitionCallback?
        var events = [[String: String]]()
        let recording = Recording()
        let voice = NativeVoice(emit: { events.append($0) }, listen: { _, handler in
            callback = handler
            return recording
        })
        let listen = ["op": "listen", "id": "turn", "language": "auto"]
        voice.receive(listen, activated: true)
        callback?(.partial("One sentence", .init(text: "One sentence", start: 0, end: 2, settled: true)))
        try await Task.sleep(for: .milliseconds(2850))
        voice.receive(["op": "extend", "id": "turn"], activated: false)
        XCTAssertEqual(events.last, ["id": "turn", "type": "silence", "text": "3350"])
        try await Task.sleep(for: .milliseconds(900))
        XCTAssertEqual(recording.finishes, 0)
        voice.receive(["op": "finish", "id": "turn"], activated: false)
        callback?(.final("Another sentence", .init(text: "Another sentence", start: 3, end: 5, settled: true)))
        XCTAssertEqual(events.last?["text"], "One sentence Another sentence")
        voice.receive(listen, activated: true)
        voice.receive(["op": "finish", "id": "turn"], activated: false)
        callback?(.final("New message", .init(text: "New message", start: 7, end: 9, settled: true)))
        XCTAssertEqual(events.last?["text"], "New message")
    }

    func testSilenceCoalescesActivityAndOnlyExtendsActiveSpeech() async throws {
        let recording = Recording()
        var callbacks = [NativeVoice.RecognitionCallback]()
        var updates = [String]()
        let coalesced = expectation(description: "Coalesced silence update")
        let voice = NativeVoice(emit: {
            guard $0["type"] == "silence" else { return }
            updates.append($0["text"] ?? "")
            if updates.count == 2 { coalesced.fulfill() }
        }, listen: { _, callback in
            callbacks.append(callback)
            return recording
        })
        let extend = ["op": "extend", "id": "a"]
        voice.receive(extend, activated: true)
        XCTAssertTrue(callbacks.isEmpty)
        voice.receive(["op": "listen", "language": "auto", "id": "a"], activated: true)
        let callback = try XCTUnwrap(callbacks.first)
        callback(.partial(" "))
        callback(.level(0.8, 0.1))
        voice.receive(extend, activated: false)
        XCTAssertTrue(updates.isEmpty)
        callback(.partial("hello"))
        voice.receive(["op": "extend", "id": "other"], activated: true)
        voice.receive(["op": "extend", "id": "a", "language": "auto"], activated: true)
        for _ in 0..<20 { callback(.level(0.7, 0.01)) }
        XCTAssertEqual(updates, ["3350"])
        await fulfillment(of: [coalesced], timeout: 2)
        XCTAssertEqual(updates.count, 2)
        XCTAssertTrue((1..<3350).contains(Int(updates.last ?? "") ?? 0))
        callback(.level(0.1, 0.1))
        callback(.limit)
        voice.receive(extend, activated: true)
        XCTAssertEqual(recording.finishes, 1)
        XCTAssertEqual(updates.count, 3)
        XCTAssertEqual(updates.last, "0")
        XCTAssertEqual(callbacks.count, 1)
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
        })
        func send(_ op: String, id: String = "a") {
            voice.receive(["op": op, "id": id, "language": "en-US"], activated: true)
        }
        send("listen")
        send("cancel", id: "other")
        XCTAssertFalse(recordings[0].cancelled)
        send("cancel")
        XCTAssertTrue(recordings[0].cancelled)
        send("listen")
        callbacks[0](.final("stale"))
        callbacks[1](.partial("one"))
        send("finish")
        send("finish")
        XCTAssertEqual(recordings[1].finishes, 1)
        callbacks[1](.final("one two"))
        callbacks[1](.error("late"))
        XCTAssertEqual(events, [
            ["id": "a", "type": "partial", "text": "one"],
            ["id": "a", "type": "silence", "text": "3350"],
            ["id": "a", "type": "silence", "text": "0"],
            ["id": "a", "type": "final", "text": "one two"]
        ])
        XCTAssertTrue(recordings[1].cancelled)
    }

    func testRefusalsNeverStartCaptureAndResetSilencesPendingPermission() {
        let recording = Recording()
        var callback: NativeVoice.RecognitionCallback?
        var events = [[String: String]]()
        let voice = NativeVoice(emit: { events.append($0) }, listen: { _, result in
            callback = result
            return recording
        })
        let listen = ["op": "listen", "id": "a", "language": "auto"]
        voice.receive(listen, activated: false)
        voice.receive(["op": "listen", "id": "", "language": "auto"], activated: true)
        voice.receive(["op": "listen", "id": "a", "language": "auto", "cloud": true], activated: true)
        XCTAssertNil(callback)
        XCTAssertEqual(events.first?["type"], "error")
        voice.receive(listen, activated: true)
        voice.reset()
        XCTAssertTrue(recording.cancelled)
        let count = events.count
        callback?(.partial("late"))
        XCTAssertEqual(events.count, count)
    }
}
