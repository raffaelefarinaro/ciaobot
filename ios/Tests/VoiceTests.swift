import AVFoundation
import MediaPlayer
import XCTest
import WebKit
@testable import Ciaobot

final class VoiceTests: XCTestCase {
    private final class ReadingPage: WKWebView {
        var route = URL(string: "https://mac.local/chat")
        override var url: URL? { route }
    }

    @MainActor
    func testSystemListenControlsFollowRoutesAndQueueBackgroundCommands() throws {
        let bridge = VoiceBridge(server: Server(origin: ServerOrigin("https://mac.local")!))
        defer { bridge.stop() }
        let page = ReadingPage()
        let body: [String: Any] = ["op": "speak", "id": "read", "text": "Private text.",
                                   "standalone": true, "output": "apple", "remaining": ["Next."]]
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 2400))
        buffer.frameLength = 2400
        let center = MPNowPlayingInfoCenter.default()
        bridge.handle(body, from: page, foreground: true)
        bridge.enqueue(buffer)
        let reading = try XCTUnwrap(bridge.playbackEvents.reading)
        let info = try XCTUnwrap(center.nowPlayingInfo)
        XCTAssertEqual(info[MPMediaItemPropertyTitle] as? String, "Ciaobot")
        XCTAssertEqual(Set(info.keys), [MPMediaItemPropertyTitle, MPNowPlayingInfoPropertyPlaybackRate])
        bridge.recordActivation()
        page.route = URL(string: "https://mac.local/chat/another")
        bridge.locationChanged(to: page.url)
        XCTAssertTrue(bridge.isRequestActive)
        bridge.handle(["op": "listen", "id": "capture"], from: page, foreground: true)
        XCTAssertEqual(bridge.playbackEvents.reading, reading)
        bridge.handle(["op": "pause", "id": "read"], from: page, foreground: true)
        XCTAssertEqual(center.nowPlayingInfo?[MPNowPlayingInfoPropertyPlaybackRate] as? Double, 0)
        bridge.background()
        let controls = ListenControls.shared
        controls.send(.play, reading: reading)
        XCTAssertFalse(bridge.queue.paused)
        XCTAssertEqual(center.nowPlayingInfo?[MPNowPlayingInfoPropertyPlaybackRate] as? Double, 1)
        bridge.chunkFinished()
        controls.send(.pause, reading: reading)
        controls.send(.pause, reading: reading)
        XCTAssertTrue(bridge.queue.paused)
        controls.send(.toggle, reading: reading)
        controls.send(.stop, reading: reading)
        XCTAssertFalse(bridge.isRequestActive)
        XCTAssertNil(center.nowPlayingInfo)
        page.route = URL(string: "https://mac.local/")
        bridge.locationChanged(to: page.url)
        XCTAssertEqual(bridge.playbackEvents.pending.map { $0["type"] },
                       ["paused", "resumed", "chunk", "paused", "resumed", "stopped"])
        XCTAssertTrue(bridge.playbackEvents.pending.allSatisfy { $0["id"] == "read" })
        bridge.handle(body, from: page, foreground: true)
        bridge.enqueue(buffer)
        controls.send(.stop, reading: reading)
        XCTAssertTrue(bridge.isRequestActive)
        bridge.chunkFinished()
        bridge.chunkFinished()
        XCTAssertNil(center.nowPlayingInfo)
        XCTAssertEqual(bridge.playbackEvents.pending.last?["type"], "end")
        bridge.handle(body, from: page, foreground: true)
        bridge.enqueue(buffer)
        let replaced = try XCTUnwrap(bridge.playbackEvents.reading)
        bridge.stop() // A full navigation can reload the same URL.
        XCTAssertNil(center.nowPlayingInfo)
        XCTAssertTrue(bridge.playbackEvents.pending.isEmpty)
        bridge.setConversation(true, at: page.url)
        bridge.handle(body, from: page, foreground: true)
        bridge.enqueue(buffer)
        XCTAssertNil(bridge.playbackEvents.reading)
        XCTAssertNil(center.nowPlayingInfo)
        controls.send(.pause, reading: replaced)
        XCTAssertFalse(bridge.queue.paused)
    }

    @MainActor
    func testOnlyExplicitUnmonitoredListenSurvivesPairedRouteChange() {
        for extra in [[:], ["standalone": false], ["standalone": true, "monitor": false],
                      ["standalone": true, "monitor": true], ["standalone": true]] {
            let bridge = VoiceBridge(server: Server(origin: ServerOrigin("https://mac.local")!))
            defer { bridge.stop() }
            let page = ReadingPage()
            var body: [String: Any] = ["op": "speak", "id": "read", "text": "One.", "output": "apple"]
            for (key, value) in extra { body[key] = value }
            bridge.handle(body, from: page, foreground: true)
            page.route = URL(string: "https://mac.local/chat/b")
            bridge.locationChanged(to: page.url)
            XCTAssertEqual(bridge.isRequestActive, extra == ["standalone": true])
            page.route = URL(string: "https://other.local/chat/b")
            bridge.locationChanged(to: page.url)
            XCTAssertFalse(bridge.isRequestActive)
            XCTAssertTrue(bridge.playbackEvents.pending.isEmpty)
        }
    }

    @MainActor
    func testBackgroundReadingDrainsOnlyForegroundChunksAndKeepsOneCompletion() throws {
        XCTAssertTrue((Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String])?.contains("audio") == true)
        for monitor in [nil, true] as [Bool?] {
            let bridge = VoiceBridge(server: Server(origin: ServerOrigin("https://mac.local")!))
            defer { bridge.stop() }
            let page = ReadingPage()
            var body: [String: Any] = ["op": "speak", "id": "reply", "text": "First.",
                                       "output": "apple", "remaining": ["Second."]]
            body["monitor"] = monitor
            bridge.handle(body, from: page, foreground: true)
            let append: [String: Any] = ["op": "appendSpeech", "id": "reply", "remaining": ["Third."]]
            bridge.handle(append, from: page, foreground: true)
            bridge.handle(append.merging(["id": "old"]) { _, new in new }, from: page, foreground: true)
            // Drive the graph synchronously before the Apple renderer calls back.
            let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1))
            let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 2400))
            buffer.frameLength = 2400
            bridge.enqueue(buffer)
            bridge.recordActivation()
            bridge.background()
            XCTAssertTrue(bridge.isRequestActive)
            XCTAssertFalse(UIApplication.shared.isIdleTimerDisabled)
            XCTAssertEqual(AVAudioSession.sharedInstance().category, .playback)
            XCTAssertFalse(bridge.activation.canMonitor())
            bridge.handle(append, from: page, foreground: false)
            bridge.handle(["op": "listen", "id": "mic"], from: page, foreground: false)
            bridge.handle(["op": "speak", "id": "other", "text": "No."], from: page, foreground: false)
            bridge.chunkFinished()
            bridge.background() // Between the next render and its first buffer.
            bridge.chunkFinished()
            XCTAssertTrue(bridge.isRequestActive)
            bridge.chunkFinished()
            bridge.chunkFinished()
            XCTAssertFalse(bridge.isRequestActive)
            XCTAssertEqual(bridge.playbackEvents.pending.map { $0["type"] }, ["chunk", "chunk", "end"])
            XCTAssertTrue(bridge.playbackEvents.pending.allSatisfy { $0["id"] == "reply" })
            bridge.locationChanged(to: nil)
            XCTAssertTrue(bridge.playbackEvents.pending.isEmpty)
        }
    }

    @MainActor
    func testBackgroundDoesNotStartPausedOrPreparingSpeech() {
        for paused in [false, true] {
            let bridge = VoiceBridge(server: Server(origin: ServerOrigin("https://mac.local")!))
            let page = ReadingPage()
            bridge.handle(["op": "speak", "id": "read", "text": "One.", "remaining": ["Two."],
                           "output": "apple"], from: page, foreground: true)
            if paused { bridge.handle(["op": "pause", "id": "read"], from: page, foreground: true) }
            bridge.background()
            XCTAssertFalse(bridge.isRequestActive)
            XCTAssertEqual(bridge.playbackEvents.pending, [["type": "end", "id": "read"]])
        }
    }

    func testPlaybackDeliveryRetriesVisibilityRaceAndIgnoresStaleAcknowledgments() throws {
        var events = PlaybackEvents()
        events.append(["type": "chunk"])
        let first = try XCTUnwrap(events.begin(resuming: false))
        XCTAssertNil(events.begin(resuming: true))
        XCTAssertTrue(events.finish(first, accepted: false))
        let retry = try XCTUnwrap(events.begin(resuming: false))
        events.append(["type": "end"])
        XCTAssertTrue(events.finish(retry, accepted: true))
        XCTAssertEqual(events.pending, [["type": "end"]])
        let last = try XCTUnwrap(events.begin(resuming: false))
        XCTAssertFalse(events.finish(last, accepted: false))
        let resumed = try XCTUnwrap(events.begin(resuming: true))
        XCTAssertFalse(events.finish(last, accepted: true))
        XCTAssertEqual(events.pending.count, 1)
        XCTAssertFalse(events.finish(resumed, accepted: true))
        XCTAssertNil(events.begin(resuming: true))
    }

    func testRemainingMarkersAreLocalToEachStandaloneChunk() {
        let body: [String: Any] = ["remaining": ["One. Two.", "Three."],
                                   "remainingPhrases": [["One.", "Two."], ["Other."]]]
        let chunks = VoicePlayback.remaining(body, standalone: true)
        XCTAssertEqual(chunks.map(\.text), ["One. Two.", "Three."])
        XCTAssertEqual(chunks.map(\.phrases), [["One.", "Two."], nil])
        XCTAssertTrue(VoicePlayback.remaining(body, standalone: false).allSatisfy { $0.phrases == nil })
        XCTAssertTrue(VoicePlayback.remaining(["remaining": [String(repeating: "x", count: 2001)]],
                                               standalone: true).isEmpty)
    }

    @MainActor
    func testForegroundWarmsBeforeAnyServerPageAndReusesLoadUntilMemoryWarning() async throws {
        let app = AppDelegate()
        let (gate, release) = AsyncStream<Void>.makeStream()
        defer { release.finish() }
        let cache = FluidSpeech.ModelCache<Int> {
            XCTAssertFalse(Thread.isMainThread)
            for await _ in gate { break }
            try Task.checkCancellation()
            return (1, 42)
        }
        var foregrounds = 0
        app.prewarmDictation = {
            foregrounds += 1
            cache.start(selected: true)
        }
        app.releaseDictation = cache.invalidate
        func enter() {
            NotificationCenter.default.post(name: UIScene.willEnterForegroundNotification, object: nil)
        }
        enter()
        let warm = try XCTUnwrap(cache.cached)
        enter()
        XCTAssertEqual(foregrounds, 2)
        XCTAssertEqual(cache.start(selected: true), warm, "A tap joins the pending foreground load")
        release.yield()
        let weights = try await warm.value
        XCTAssertEqual(weights?.1, 42)
        XCTAssertEqual(cache.start(selected: true), warm)
        app.applicationDidReceiveMemoryWarning(.shared)
        XCTAssertNil(cache.cached)
        enter()
        let replacement = try XCTUnwrap(cache.cached)
        XCTAssertNotEqual(replacement, warm)
        app.applicationDidReceiveMemoryWarning(.shared)
        XCTAssertTrue(replacement.isCancelled)
        XCTAssertNil(cache.cached)
    }

    @MainActor
    func testAppleSkipsAndCancelsPendingFluidLoad() async throws {
        let cache = FluidSpeech.ModelCache<Int> {
            try await Task.sleep(for: .seconds(30))
            return (1, 42)
        }
        XCTAssertNil(cache.start(selected: false))
        let warm = try XCTUnwrap(cache.start(selected: true))
        XCTAssertNil(cache.start(selected: false))
        XCTAssertTrue(warm.isCancelled)
        let next = try XCTUnwrap(cache.start(selected: true))
        defer { cache.invalidate() }
        _ = await warm.result
        XCTAssertEqual(cache.cached, next)
    }

    @MainActor
    func testAbsentOrFailedWarmUpCanRetry() async throws {
        for missing in [true, false] {
            let cache = FluidSpeech.ModelCache<Int> {
                if missing { return nil }
                throw CocoaError(.fileReadCorruptFile)
            }
            let first = try XCTUnwrap(cache.start(selected: true))
            _ = await first.result
            let deadline = ContinuousClock.now + .seconds(2)
            while cache.cached != nil && ContinuousClock.now < deadline { await Task.yield() }
            XCTAssertNil(cache.cached)
            XCTAssertNotEqual(cache.start(selected: true), first)
        }
    }

    @MainActor
    func testBackgroundStopsUnfinishedCaptureAndRevokesActivation() {
        let bridge = VoiceBridge(server: Server(origin: ServerOrigin("https://mac.local")!))
        let page = WKWebView()
        bridge.recordActivation()
        bridge.handle(["op": "listen", "id": "take", "continuous": true], from: page, foreground: true)
        XCTAssertTrue(bridge.isRequestActive)
        bridge.recordActivation()
        bridge.background()
        XCTAssertFalse(bridge.isRequestActive)
        XCTAssertFalse(UIApplication.shared.isIdleTimerDisabled)
        bridge.handle(["op": "listen", "id": "later", "continuous": true], from: page, foreground: true)
        XCTAssertFalse(bridge.isRequestActive)
    }

    @MainActor
    func testFinishedTakeWaitsForVisibilityAndDeliversOnce() async {
        let begun = expectation(description: "inference started")
        let (stream, continuation) = AsyncStream<String>.makeStream()
        var results = [FluidFinalization.Output]()
        let pending = FluidFinalization { results.append($0) }
        pending.start(input: FluidInput()) { _ in
            begun.fulfill()
            for await value in stream {
                return value
            }
            throw CancellationError()
        }
        await fulfillment(of: [begun], timeout: 2)
        pending.background()
        continuation.yield("Ciao")
        continuation.finish()
        await pending.work?.value
        XCTAssertTrue(results.isEmpty)
        pending.resume()
        pending.resume()
        XCTAssertEqual(results, [.transcript("Ciao")])
        // WebKit reported hidden before a pending activation was processed.
        pending.deferred()
        XCTAssertEqual(results, [.transcript("Ciao"), .transcript("Ciao")])
        pending.cancel()
        pending.resume()
        XCTAssertEqual(results.count, 2)
    }

    @MainActor
    func testCancelledSuspendedTakeCannotResumeOnAnotherPage() async {
        let pending = FluidFinalization { _ in XCTFail("Delivered a cancelled take") }
        pending.start(input: FluidInput()) { _ in
            XCTFail("Decoded after cancellation")
            return ""
        }
        pending.background()
        await pending.work?.value
        pending.cancel()
        pending.resume()
        await pending.work?.value
    }

    @MainActor
    func testInterruptedInferenceRetriesOnForegroundWithSameAudio() async throws {
        let begun = expectation(description: "first attempt")
        let delivered = expectation(description: "retried")
        let (stream, continuation) = AsyncStream<Int>.makeStream()
        let input = FluidInput()
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1))
        buffer.frameLength = 1
        buffer.floatChannelData?[0][0] = 0.25
        input.append(buffer)
        let pending = FluidFinalization {
            XCTAssertEqual($0, .transcript("retried"))
            delivered.fulfill()
        }
        pending.start(input: input) { samples in
            XCTAssertEqual(samples, [0.25])
            for await step in stream {
                if step == 0 { begun.fulfill(); continue }
                if step == 1 { throw CocoaError(.fileReadUnknown) }
                return "retried"
            }
            throw CancellationError()
        }
        // Synchronize the first suspension with the decoder, before failing it.
        continuation.yield(0)
        await fulfillment(of: [begun], timeout: 2)
        pending.background()
        continuation.yield(1)
        await pending.work?.value
        continuation.yield(2)
        continuation.finish()
        pending.resume()
        await fulfillment(of: [delivered], timeout: 2)
    }

    @MainActor
    func testStandaloneFluidUsesOnlyMicrophonePermission() async throws {
        for language in ["auto", "it-IT"] {
            let source = try await VoiceRecognition.prepare(
                locale: .current, monitoring: false, modern: false, dictationLanguage: language,
                decoder: { { _ in "Ciao" } },
                microphone: { prompt in XCTAssertTrue(prompt); return true },
                speech: { _ in XCTFail("Unexpected speech access"); return false },
                start: { _, _ in XCTFail("Unexpected analyzer"); return nil }, result: { _ in })
            guard case .fluid(let decode) = source else { return XCTFail("Expected Fluid") }
            let text = try await decode([])
            XCTAssertEqual(text, "Ciao")
        }
    }

    @MainActor
    func testAppleHandlesConversationMonitoringUnsupportedAndUnavailableFluid() async {
        for (language, monitoring, loads) in [(nil as String?, false, false), ("en", true, false),
                                              ("tr-TR", false, false), ("auto", false, true), ("it", false, true)] {
            var attempted = false
            var apple = false
            do {
                _ = try await VoiceRecognition.prepare(
                    locale: .current, monitoring: monitoring, modern: true, dictationLanguage: language,
                    decoder: {
                        attempted = true
                        if language == "it" { throw CocoaError(.fileReadCorruptFile) }
                        return nil
                    },
                    microphone: { prompt in XCTAssertEqual(prompt, !monitoring); return true },
                    speech: { _ in XCTFail("Unexpected speech access"); return false },
                    start: { _, _ in apple = true; return nil }, result: { _ in })
                XCTFail("Expected unavailable Apple model")
            } catch {
                XCTAssertEqual(attempted, loads)
                XCTAssertTrue(apple)
            }
        }
    }

    @MainActor
    func testStalledFluidFallsBackOnceAndIgnoresLateDecoder() async {
        await checkStalledFluid(cancel: false)
    }

    @MainActor
    func testCancellingStalledFluidReturnsBeforeLoadAndNeverStartsApple() async {
        await checkStalledFluid(cancel: true)
    }

    @MainActor
    private func checkStalledFluid(cancel: Bool) async {
        let (clock, expire) = AsyncStream<Void>.makeStream()
        let (gate, release) = AsyncStream<Void>.makeStream()
        // Like the shared model task, this does not stop when its waiter is cancelled.
        let load = Task { for await _ in gate { break } }
        let waiting = expectation(description: "decoder waiting on shared weights")
        let finished = expectation(description: "request finishes while weights are still unavailable")
        let late = expectation(description: "late decoder returns after request ended")
        var appleStarts = 0
        var microphoneRequests = 0
        let request = Task { @MainActor in
            defer { finished.fulfill() }
            do {
                _ = try await VoiceRecognition.prepare(
                    locale: .current, monitoring: false, modern: true, dictationLanguage: "auto",
                    decoder: {
                        waiting.fulfill()
                        await load.value
                        XCTAssertTrue(Task.isCancelled)
                        late.fulfill()
                        return { _ in "late" }
                    },
                    waitForFluidDeadline: { for await _ in clock { break } },
                    microphone: { prompt in
                        XCTAssertTrue(prompt)
                        microphoneRequests += 1
                        return true
                    },
                    speech: { _ in XCTFail("Unexpected legacy prompt"); return false },
                    start: { _, _ in appleStarts += 1; return nil }, result: { _ in })
                XCTFail("Stalled Fluid should not start recording")
            } catch is CancellationError {
                XCTAssertTrue(cancel)
            } catch VoiceRecognition.Failure.unavailable {
                XCTAssertFalse(cancel)
            } catch { XCTFail("Unexpected failure: \(error)") }
        }
        await fulfillment(of: [waiting], timeout: 2)
        if cancel { request.cancel() } else { expire.yield() }
        await fulfillment(of: [finished], timeout: 2)
        XCTAssertFalse(load.isCancelled)
        release.finish()
        expire.finish()
        await fulfillment(of: [late], timeout: 2)
        XCTAssertEqual(microphoneRequests, 1)
        XCTAssertEqual(appleStarts, cancel ? 0 : 1)
    }

    @MainActor
    func testCancelledFluidPreparationDoesNotStartAppleRecognition() async {
        let preparation = Task { @MainActor in
            try await VoiceRecognition.prepare(
                locale: .current, monitoring: false, modern: false, dictationLanguage: "auto",
                decoder: {
                    withUnsafeCurrentTask { $0?.cancel() }
                    return nil
                },
                microphone: { _ in true },
                speech: { _ in XCTFail("Unexpected speech permission prompt"); return false },
                result: { _ in })
        }
        do {
            _ = try await preparation.value
            XCTFail("Expected cancellation")
        } catch {
            XCTAssertTrue(error is CancellationError)
        }
    }

    @MainActor
    func testFluidResourcesAndSimulatorFallback() async throws {
        XCTAssertNotNil(FluidSpeechAssets.manifest)
        XCTAssertNotNil(Bundle.main.url(forResource: "FluidSpeechPro-Attribution", withExtension: "txt"))
        XCTAssertNotNil(Bundle.main.url(forResource: "LICENSE", withExtension: nil,
                                        subdirectory: "ThirdPartyLicenses/FluidAudio"))
        #if targetEnvironment(simulator)
        let decoder = try await FluidSpeech.decoder()
        XCTAssertNil(decoder)
        #else
        let notices = try XCTUnwrap(Bundle.main.url(forResource: "RustNotices", withExtension: "txt",
                                                    subdirectory: "ThirdPartyLicenses"))
        let text = try String(contentsOf: notices, encoding: .utf8)
        XCTAssertTrue(text.contains("UNICODE LICENSE V3"))
        XCTAssertTrue(text.contains("Sun Microsystems"))
        #endif
    }

    @MainActor
    func testMissingModernModelNeverRequestsSpeechOrFallsBack() async {
        for monitoring in [false, true] {
            var attempted = false
            do {
                _ = try await VoiceRecognition.prepare(
                    locale: Locale(identifier: "it-IT"), monitoring: monitoring, modern: true,
                    microphone: { prompt in XCTAssertEqual(prompt, !monitoring); return true },
                    speech: { _ in XCTFail("Legacy authorization"); return true },
                    start: { locale, _ in
                        XCTAssertEqual(locale.identifier, "it-IT")
                        attempted = true
                        return nil
                    }, result: { _ in })
                XCTFail("Expected unavailable language")
            } catch {
                XCTAssertTrue(attempted)
                XCTAssertTrue(error.localizedDescription.contains("it-IT"))
            }
        }
    }

    @MainActor
    func testPlaybackWithoutMicrophoneGrantDoesNotPromptOrStartRecognition() async {
        for modern in [false, true] {
            do {
                _ = try await VoiceRecognition.prepare(
                    locale: .current, monitoring: true, modern: modern,
                    microphone: { prompt in XCTAssertFalse(prompt); return false },
                    speech: { _ in XCTFail("Unexpected speech access"); return false },
                    start: { _, _ in XCTFail("Unexpected analyzer"); return nil }, result: { _ in })
                XCTFail("Expected microphone denial")
            } catch {
                XCTAssertTrue(error.localizedDescription.contains("microphone"))
            }
        }
    }

    @MainActor
    func testLegacySpeechPermissionOnlyPromptsForExplicitCapture() async {
        for monitoring in [false, true] {
            do {
                _ = try await VoiceRecognition.prepare(
                    locale: .current, monitoring: monitoring, modern: false,
                    microphone: { _ in true },
                    speech: { prompt in XCTAssertEqual(prompt, !monitoring); return false },
                    start: { _, _ in XCTFail("Unexpected analyzer"); return nil }, result: { _ in })
                XCTFail("Expected speech denial")
            } catch {
                XCTAssertTrue(error.localizedDescription.contains("speech recognition"))
            }
        }
    }

    func testAnalyzerKeepsPlaybackOutOfRevisedCaptionsAndFinal() {
        var gate = SpeechGate(spoken: "Here is your answer.")
        var captions = LiveCaptions()
        gate.heard(captions.update("Here is your answer.", final: true))
        gate.sample(level: 0.5, seconds: 1)
        XCTAssertNil(gate.interruption)
        gate.heard(captions.update(" Wait please", final: false))
        gate.sample(level: 0.5, seconds: 1)
        XCTAssertEqual(gate.interruption, "Wait please")
        XCTAssertEqual(gate.transcript(captions.update(" Wait please, stop.", final: true)), "Wait please, stop.")
        XCTAssertEqual(gate.transcript(captions.settled), "Wait please, stop.")
    }

    func testListenAcceptsLanguageAndOptionalContinuousFlag() {
        let body: [String: Any] = ["op": "listen", "id": "turn", "language": "it-IT"]
        XCTAssertEqual(VoiceBridge.listenLanguage(body), "it-IT")
        XCTAssertEqual(VoiceBridge.listenLanguage(body.merging(["continuous": true]) { _, new in new }), "it-IT")
        XCTAssertNil(VoiceBridge.listenLanguage(["continuous": "true"]))
        let manual = body.merging(["manual": true]) { _, new in new }
        XCTAssertEqual(VoiceBridge.listenLanguage(manual), "it-IT")
        XCTAssertTrue(VoiceBridge.manual(manual))
        XCTAssertFalse(VoiceBridge.manual(body))
        XCTAssertNil(VoiceBridge.listenLanguage(["manual": "true"]))
        XCTAssertNil(VoiceBridge.listenLanguage(manual.merging(["continuous": true]) { _, new in new }))
        XCTAssertEqual(VoiceBridge.listenLanguage(["op": "listen", "id": "turn"]), "auto")
        XCTAssertNil(VoiceBridge.listenLanguage(body.merging(["recognizer": "apple"]) { _, new in new }))
        XCTAssertNil(VoiceBridge.listenLanguage(["op": "listen", "id": "turn", "language": 1]))
    }

    func testAppleTimeoutNeverPromotesStandalonePartialsToFinal() {
        let now = ContinuousClock.now
        var standalone = DictationPhase.continuous
        XCTAssertEqual(standalone.finish(at: now), .endAudio)
        XCTAssertEqual(standalone.deadline, now + .seconds(8))
        XCTAssertNil(standalone.timeoutTranscript("unfinished replacement"))
        XCTAssertNil(standalone.timeoutTranscript(""))

        var conversation = DictationPhase.recording(started: now)
        XCTAssertEqual(conversation.finish(at: now), .endAudio)
        XCTAssertEqual(conversation.timeoutTranscript("visible caption"), "visible caption")
        XCTAssertNil(conversation.timeoutTranscript(""))
    }

    func testFailedAppleTaskCannotFinalizeAPartialAfterACompletedPhrase() {
        let now = ContinuousClock.now
        var phase = DictationPhase.continuous
        var words = DictationWords()
        _ = words.update(.init(text: "one", start: 0, end: 1, settled: true))
        XCTAssertEqual(words.terminal(final: true, phase: phase, at: now), .rearm("one"))
        XCTAssertEqual(phase.finish(at: now), .endAudio)
        XCTAssertEqual(words.terminal(final: false, phase: phase, at: now, noSpeech: true), .finish("one"))
        XCTAssertEqual(words.terminal(final: false, phase: phase, at: now), .failure)
        XCTAssertEqual(words.update(.init(text: "two", start: 0, end: 1, settled: false)), "one two")
        XCTAssertEqual(words.terminal(final: false, phase: .continuous, at: now, noSpeech: true), .failure)
        XCTAssertEqual(words.terminal(final: false, phase: phase, at: now), .failure)
        XCTAssertEqual(words.terminal(final: false, phase: phase, at: now, noSpeech: true), .failure)
    }

    func testStandaloneKeepsRecordingPastSilenceAndCapUntilFinish() {
        let start = ContinuousClock.now
        var phase = DictationPhase.continuous
        XCTAssertFalse(phase.sharesPartials)
        var words = DictationWords()
        var progress = SilenceProgress()
        _ = words.update(.init(text: "one", start: 0, end: 1, settled: true))
        XCTAssertNil(phase.partial(words.text, at: start))
        phase.sample(level: 0.5, at: start)
        XCTAssertNil(phase.deadline)
        XCTAssertNil(progress.update(phase, at: start))
        let later = start + .seconds(120)
        XCTAssertEqual(words.terminal(final: true, phase: phase, at: later), .rearm("one"))
        XCTAssertEqual(words.terminal(final: false, phase: phase, at: later, noSpeech: true), .rearm("one"))
        XCTAssertEqual(words.update(.init(text: "two", start: 0, end: 1, settled: true)), "one two")
        XCTAssertEqual(phase.finish(at: later), .endAudio)
        XCTAssertFalse(phase.sharesPartials)
        XCTAssertEqual(words.update(.init(text: "two more", start: 0, end: 2, settled: true)), "one two more")
        XCTAssertEqual(phase.deadline, later + .seconds(8))
        XCTAssertEqual(words.terminal(final: true, phase: phase, at: later), .finish("one two more"))
    }

    @MainActor
    func testIdleTimerFollowsCurrentOperationAndIgnoresStaleStops() {
        let bridge = VoiceBridge(server: Server(origin: ServerOrigin("https://mac.local")!))
        defer { bridge.stop() }
        let page = WKWebView()
        func send(_ body: [String: Any], foreground: Bool = true) {
            bridge.handle(body, from: page, foreground: foreground)
        }
        send(["op": "conversation", "active": true], foreground: false)
        XCTAssertFalse(UIApplication.shared.isIdleTimerDisabled)
        bridge.recordActivation()
        send(["op": "listen", "id": "a", "continuous": true])
        XCTAssertTrue(UIApplication.shared.isIdleTimerDisabled)
        send(["op": "cancel", "id": "a"])
        XCTAssertFalse(UIApplication.shared.isIdleTimerDisabled)
        send(["op": "speak", "id": "b", "text": "Hello", "output": "apple"])
        XCTAssertTrue(UIApplication.shared.isIdleTimerDisabled)
        send(["op": "stop", "id": "old"])
        XCTAssertTrue(UIApplication.shared.isIdleTimerDisabled)
        send(["op": "stop", "id": "b"])
        XCTAssertFalse(UIApplication.shared.isIdleTimerDisabled)
        send(["op": "conversation", "active": true])
        bridge.recordActivation()
        send(["op": "listen", "id": "c"])
        send(["op": "finish", "id": "c"])
        XCTAssertTrue(UIApplication.shared.isIdleTimerDisabled)
        send(["op": "conversation", "active": false])
        XCTAssertFalse(UIApplication.shared.isIdleTimerDisabled)
    }

    @MainActor
    func testDirectListenCannotStartWithoutNativeActivation() {
        let bridge = VoiceBridge(server: Server(origin: ServerOrigin("https://mac.local")!))
        let page = WKWebView()
        defer { bridge.stop() }
        bridge.handle(["op": "listen", "id": "forged", "continuous": true], from: page, foreground: true)
        XCTAssertFalse(bridge.isRequestActive)
        bridge.recordActivation()
        bridge.handle(["op": "listen", "id": "trusted", "continuous": true], from: page, foreground: true)
        XCTAssertTrue(bridge.isRequestActive)
    }

    func testInterruptedPlaybackNeedsANewTranscriptBeforeConversationalFollowUp() {
        for monitored in [false, true] {
            var gate = VoiceActivation()
            let chat = URL(string: "https://studio.local/chat/abc")!
            gate.record(.voice, at: chat)
            XCTAssertTrue(gate.consume(at: chat, conversational: true))
            gate.captureStarted()
            gate.completed("final", text: "First question")
            gate.beginPlayback(conversational: monitored)
            gate.completed("interrupt", text: "Wait")
            XCTAssertFalse(gate.canMonitor())
            gate.completed("final", text: "Wait, what about tomorrow?")
            XCTAssertEqual(gate.consume(at: chat, conversational: true), monitored)
            XCTAssertFalse(gate.consume(at: chat, conversational: true))
        }
    }

    func testRefusedListenTellsThePageToAskForATap() {
        let detail = VoiceBridge.refusal("turn")
        XCTAssertEqual(detail["id"], "turn")
        XCTAssertEqual(detail["type"], "error")
        XCTAssertEqual(detail["reason"], "activation")
    }

    func testManualTurnNeverAuthorizesTheNextOneOrASpokenInterruption() {
        let now = Date()
        var gate = VoiceActivation()
        gate.record(now: now)
        // The bridge passes `conversational: false` for a manual turn.
        XCTAssertTrue(gate.consume(conversational: false, now: now))
        gate.completed("final", text: "Hello", now: now)
        XCTAssertFalse(gate.canMonitor(now: now))
        XCTAssertFalse(gate.consume(conversational: false, now: now))
        gate.record(now: now)
        XCTAssertTrue(gate.consume(conversational: false, now: now))
    }

    func testWordsInAManualTurnAllowOneMoreManualRecording() {
        let now = Date()
        var gate = VoiceActivation()
        gate.record(now: now)
        XCTAssertTrue(gate.consume(manual: true, now: now))
        XCTAssertFalse(gate.consume(manual: true, now: now), "Nothing was said yet")
        gate.record(now: now)
        XCTAssertTrue(gate.consume(manual: true, now: now))
        gate.completed("final", text: "", now: now)
        XCTAssertFalse(gate.canListenAgain(now: now))
        gate.record(now: now)
        XCTAssertTrue(gate.consume(manual: true, now: now))
        gate.completed("final", text: "hello", now: now)
        // The answer plays, or is skipped, before the next turn.
        gate.interrupt("stop")
        gate.completed("end", now: now)
        XCTAssertFalse(gate.canMonitor(now: now), "It never allows listening during playback")
        XCTAssertFalse(gate.canListenAgain(now: now.addingTimeInterval(1801)))
        let later = now.addingTimeInterval(1200)
        XCTAssertTrue(gate.consume(manual: true, now: later))
        XCTAssertFalse(gate.consume(manual: true, now: later))
        for revoke in [{ $0.endConversation() }, { $0.clear() }, { $0.interrupt("cancel") }] as [(inout VoiceActivation) -> Void] {
            gate.record(now: now)
            XCTAssertTrue(gate.consume(manual: true, now: now))
            gate.completed("final", text: "hello", now: now)
            revoke(&gate)
            XCTAssertFalse(gate.canListenAgain(now: now))
        }
        gate.record(now: now)
        XCTAssertTrue(gate.consume(manual: true, now: now))
        gate.completed("final", text: "hello", now: now)
        XCTAssertFalse(gate.consume(conversational: true, now: now), "Nor hands-free capture")
    }

    func testVoiceActivationNeedsOneGestureAndARealTranscript() {
        var gate = VoiceActivation()
        let now = Date()
        XCTAssertFalse(gate.consume(now: now))
        gate.record(now: now)
        XCTAssertFalse(gate.canMonitor(now: now))
        XCTAssertTrue(gate.consume(now: now))
        XCTAssertFalse(gate.consume(now: now))
        gate.record(now: now)
        XCTAssertFalse(gate.consume(now: now.addingTimeInterval(2)))
        gate.completed("final", text: "", now: now)
        XCTAssertFalse(gate.canMonitor(now: now))
        gate.record(now: now)
        XCTAssertTrue(gate.consume(conversational: true, now: now))
        gate.completed("final", text: "hello", now: now)
        XCTAssertTrue(gate.canMonitor(now: now))
        XCTAssertTrue(gate.consume(conversational: true, now: now))
        XCTAssertFalse(gate.consume(now: now))
        gate.completed("final", text: "hello", now: now)
        XCTAssertFalse(gate.canMonitor(now: now.addingTimeInterval(301)))
        gate.record(now: now)
        gate.beginPlayback(conversational: true, now: now)
        gate.completed("end", now: now)
        gate.completed("interrupt", now: now)
        XCTAssertFalse(gate.canMonitor(now: now))
    }

    @MainActor
    func testConversationSurvivesTurnGapButNotNavigationOrStop() {
        let bridge = VoiceBridge(server: Server(origin: ServerOrigin("https://mac.local")!))
        let url = URL(string: "https://mac.local/chat")!
        defer { bridge.stop() }
        bridge.setConversation(true, at: url)
        XCTAssertTrue(UIApplication.shared.isIdleTimerDisabled)
        bridge.locationChanged(to: url)
        XCTAssertTrue(UIApplication.shared.isIdleTimerDisabled)
        bridge.locationChanged(to: nil)
        XCTAssertFalse(UIApplication.shared.isIdleTimerDisabled)
        bridge.setConversation(true, at: url)
        bridge.stop()
        XCTAssertFalse(UIApplication.shared.isIdleTimerDisabled)
        bridge.setConversation(true, at: url)
        bridge.setConversation(false, at: url)
        XCTAssertFalse(UIApplication.shared.isIdleTimerDisabled)
    }

    func testMonitorStartFailureRetriesSameAudioWithoutInput() throws {
        var attempts: [Bool] = []
        try VoicePlayback.start(monitored: true) { monitored in
            attempts.append(monitored)
            if monitored { throw CocoaError(.featureUnsupported) }
        }
        XCTAssertEqual(attempts, [true, false])
        XCTAssertThrowsError(try VoicePlayback.start(monitored: false) { _ in
            throw CocoaError(.featureUnsupported)
        })
    }

    func testListenPhrasesMustExactlyReconstructBoundedText() {
        let pair = ["One.", "Two."]
        XCTAssertEqual(VoicePlayback.phrases(pair, text: "One. Two."), pair)
        XCTAssertNil(VoicePlayback.phrases(nil, text: "One. Two."))
        XCTAssertNil(VoicePlayback.phrases([], text: ""))
        XCTAssertNil(VoicePlayback.phrases(["One.", ""], text: "One. "))
        XCTAssertNil(VoicePlayback.phrases(["One.", 2], text: "One. 2"))
        XCTAssertNil(VoicePlayback.phrases(pair, text: "Other."))
        XCTAssertNil(VoicePlayback.phrases(["é"], text: "e\u{301}"))
        let full = String(repeating: "😀", count: 1000)
        XCTAssertEqual(VoicePlayback.phrases([full], text: full), [full])
        XCTAssertNil(VoicePlayback.phrases([full + "!"], text: full + "!"))
    }

    func testPhraseChangesFollowPlayedBuffersIncludingUnderruns() {
        var queue = PlaybackQueue()
        XCTAssertEqual(queue.schedule(phrase: 0), 0)
        XCTAssertNil(queue.schedule(phrase: 0))
        XCTAssertNil(queue.schedule(phrase: 1))
        XCTAssertNil(queue.schedule(phrase: 2))
        XCTAssertNil(queue.played())
        XCTAssertEqual(queue.played(), 1)
        XCTAssertEqual(queue.played(), 2)
        XCTAssertNil(queue.played())
        XCTAssertTrue(queue.isEmpty)
        XCTAssertNil(queue.schedule(phrase: 2))
        XCTAssertNil(queue.played())
        XCTAssertEqual(queue.schedule(phrase: 3), 3)
        queue = PlaybackQueue()
        XCTAssertNil(queue.schedule(phrase: nil))
        XCTAssertNil(queue.played())
    }

    func testPauseDefersLoadingAndInFlightPhraseBoundaries() {
        var queue = PlaybackQueue()
        queue.paused = true
        XCTAssertNil(queue.schedule(phrase: 0))
        XCTAssertNil(queue.schedule(phrase: 1))
        XCTAssertNil(queue.takeBoundary())
        queue.paused = false
        XCTAssertEqual(queue.takeBoundary(), 0)
        XCTAssertNil(queue.takeBoundary())
        queue.paused = true
        XCTAssertNil(queue.played())
        XCTAssertNil(queue.schedule(phrase: 2))
        queue.paused = false
        XCTAssertEqual(queue.takeBoundary(), 1)
        XCTAssertEqual(queue.played(), 2)
        XCTAssertNil(queue.played())
        XCTAssertTrue(queue.isEmpty)
    }

    @MainActor
    func testPauseOnlyControlsCurrentStandaloneReadingAndStopClearsIt() {
        let bridge = VoiceBridge(server: Server(origin: ServerOrigin("https://mac.local")!))
        defer { bridge.stop() }
        let page = WKWebView()
        func send(_ op: String, id: String = "read", foreground: Bool = true, monitor: Bool? = nil) {
            var body: [String: Any] = ["op": op, "id": id, "text": "Hello", "output": "apple"]
            if let monitor { body["monitor"] = monitor }
            bridge.handle(body, from: page, foreground: foreground)
        }
        send("speak")
        send("pause", id: "old")
        send("pause", foreground: false)
        XCTAssertFalse(bridge.queue.paused)
        send("pause")
        send("resume", id: "old")
        XCTAssertTrue(bridge.queue.paused)
        send("resume")
        XCTAssertFalse(bridge.queue.paused)
        send("pause")
        send("stop")
        XCTAssertFalse(bridge.queue.paused)
        XCTAssertTrue(bridge.queue.isEmpty)
        for enabled in [false, true] {
            send("speak", monitor: enabled)
            send("pause")
            XCTAssertFalse(bridge.queue.paused)
            send("stop")
        }
    }

    func testPhononSelectionAndSpeed() {
        #if targetEnvironment(simulator)
        XCTAssertFalse(PhononSpeech.isAvailable)
        #endif
        XCTAssertEqual(PhononPlayback.languageCode("it-IT"), "it")
        XCTAssertEqual(PhononPlayback.languageCode("NB_no"), "no")
        XCTAssertEqual(PhononPlayback.rate(3), 2)
        XCTAssertEqual(PhononPlayback.rate(0.1), 0.5)
    }

    @MainActor
    func testOptionalFailureRetriesOnlyEnglishWithTobyBeforeFirstBuffer() async {
        let folder = URL(fileURLWithPath: "/fixture")
        let format = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1)!
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1)!
        buffer.frameLength = 1
        for (code, started) in [("it", false), ("en", false), ("en", true)] {
            var attempts = [URL?]()
            var delivered = 0
            let result = await PhononPlayback.stream(["Hello."], directory: folder, code: code, voice: "a.x") { _, url, tag, voice, send in
                XCTAssertEqual(voice, url == nil ? nil : "a.x")
                attempts.append(url)
                XCTAssertEqual(tag, code)
                if started || url == nil { send(buffer) }
                if url != nil { throw CocoaError(.fileReadCorruptFile) }
            } receive: { _, _ in delivered += 1 }
            XCTAssertEqual(attempts, code == "en" && !started ? [folder, nil] : [folder])
            XCTAssertEqual(delivered, code == "en" ? 1 : 0)
            XCTAssertEqual(result, code == "en" ? .finish : .fallback)
        }
    }

    @MainActor
    func testPhononRendersInOrderAndDoesNotReplayOnLaterFailure() async {
        let format = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1)!
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1)!
        buffer.frameLength = 1
        var rendered: [String] = []
        var received: [Int] = []
        var late: (@MainActor (AVAudioPCMBuffer) -> Void)?
        let result = await PhononPlayback.stream(["One.", "Two.", "Three."]) { part, send in
            rendered.append(part)
            late?(buffer)
            late = send
            send(buffer)
            if part == "Two." { throw CocoaError(.fileReadCorruptFile) }
        } receive: { index, _ in received.append(index) }
        late?(buffer)
        XCTAssertEqual(rendered, ["One.", "Two."])
        XCTAssertEqual(received, [0, 1])
        XCTAssertEqual(result, .finish)
    }

    @MainActor
    func testPhononFallsBackOnlyBeforeAudio() async {
        let format = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1)!
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1)!
        for frames: AVAudioFrameCount in [0, 1] {
            buffer.frameLength = frames
            var received = 0
            let result = await PhononPlayback.stream(["One.", "Two."]) { _, send in
                send(buffer)
                throw CocoaError(.fileReadCorruptFile)
            } receive: { _, _ in received += 1 }
            XCTAssertEqual(received, Int(frames))
            XCTAssertEqual(result, frames == 0 ? .fallback : .finish)
        }
    }

    @MainActor
    func testCancelledPhononIgnoresLateAudioAndErrors() async {
        let task = Task { @MainActor in
            await PhononPlayback.stream(["One.", "Two."]) { text, send in
                XCTAssertEqual(text, "One.")
                withUnsafeCurrentTask { $0?.cancel() }
                let format = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1)!
                let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1)!
                buffer.frameLength = 1
                send(buffer)
            } receive: { _, _ in XCTFail("Played after stop") }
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
        XCTAssertTrue(phase.sharesPartials)
        XCTAssertEqual(phase.finish(at: start), .endAudio)
        XCTAssertTrue(phase.sharesPartials)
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
        let input = DictationInput { _ in }
        for value in 1...10 {
            buffer.floatChannelData![0][0] = Float(value)
            input.append(buffer)
        }
        input.replace(after: 0.79) { samples.append($0.floatChannelData![0][0]) }
        buffer.floatChannelData![0][0] = 11
        input.append(buffer)
        XCTAssertEqual(samples, [9, 10, 11])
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
            server.allowsBridge(mainFrame: main, scheme: scheme, host: host, port: port)
        }
        XCTAssertTrue(allowed("https", "MAC.local", 8443))
        XCTAssertFalse(allowed("https", "mac.local", 8443, main: false))
        XCTAssertFalse(allowed("http", "mac.local", 8443))
        XCTAssertFalse(allowed("https", "mac.local", 0))
        XCTAssertFalse(allowed("https", "mac.local.example", 8443))
        let secure = ServerOrigin("https://mac.local")!
        for port in [0, 443] {
            XCTAssertTrue(secure.allowsBridge(mainFrame: true, scheme: "https", host: "mac.local", port: port))
        }
    }

    @MainActor
    func testDictationRequiresLocalRecognition() {
        guard #unavailable(iOS 26) else { return }
        let request = VoiceBridge.dictationRequest()
        XCTAssertTrue(request.requiresOnDeviceRecognition)
        XCTAssertTrue(request.shouldReportPartialResults)
    }
}
