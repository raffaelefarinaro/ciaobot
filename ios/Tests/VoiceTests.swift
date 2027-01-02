import AVFoundation
import MediaPlayer
import XCTest
import WebKit
@testable import Ciaobot

final class VoiceTests: XCTestCase {
    private final class ReadingPage: WKWebView {
        var route = URL(string: "https://mac.local/chat")
        override var url: URL? { route }

        func pushState(_ path: String) {
            willChangeValue(forKey: #keyPath(WKWebView.url))
            route = URL(string: "https://mac.local\(path)")
            didChangeValue(forKey: #keyPath(WKWebView.url))
        }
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
        bridge.handle(["op": "listen", "id": "capture", "continuous": true], from: page, foreground: true)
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
        let bridge = VoiceBridge(server: Server(origin: ServerOrigin("https://mac.local")!))
        defer { bridge.stop() }
        let page = ReadingPage()
        let body: [String: Any] = ["op": "speak", "id": "reply", "text": "First.",
                                   "output": "apple", "remaining": ["Second."]]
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
    func testDictationFluidUsesOnlyMicrophonePermission() async throws {
        for language in ["auto", "it-IT"] {
            let source = try await VoiceRecognition.prepare(
                locale: .current, modern: false, dictationLanguage: language,
                decoder: { { _ in "Ciao" } },
                microphone: { true },
                speech: { XCTFail("Unexpected speech access"); return false },
                start: { _, _ in XCTFail("Unexpected analyzer"); return nil }, result: { _ in })
            guard case .fluid(let decode) = source else { return XCTFail("Expected Fluid") }
            let text = try await decode([])
            XCTAssertEqual(text, "Ciao")
        }
    }

    @MainActor
    func testUnsupportedAndUnavailableFluidFallsBackToApple() async {
        for (language, loads) in [(nil as String?, false), ("tr-TR", false),
                                  ("auto", true), ("it", true)] {
            var attempted = false
            var apple = false
            do {
                _ = try await VoiceRecognition.prepare(
                    locale: .current, modern: true, dictationLanguage: language,
                    decoder: {
                        attempted = true
                        if language == "it" { throw CocoaError(.fileReadCorruptFile) }
                        return nil
                    },
                    microphone: { true },
                    speech: { XCTFail("Unexpected speech access"); return false },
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
                    locale: .current, modern: true, dictationLanguage: "auto",
                    decoder: {
                        waiting.fulfill()
                        await load.value
                        XCTAssertTrue(Task.isCancelled)
                        late.fulfill()
                        return { _ in "late" }
                    },
                    waitForFluidDeadline: { for await _ in clock { break } },
                    microphone: {
                        microphoneRequests += 1
                        return true
                    },
                    speech: { XCTFail("Unexpected legacy prompt"); return false },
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
                locale: .current, modern: false, dictationLanguage: "auto",
                decoder: {
                    withUnsafeCurrentTask { $0?.cancel() }
                    return nil
                },
                microphone: { true },
                speech: { XCTFail("Unexpected speech permission prompt"); return false },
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
        XCTAssertTrue(VoiceEndpointAssets.available)
        XCTAssertNotNil(Bundle.main.url(forResource: "VoiceEndpoint-Licenses", withExtension: "txt",
                                        subdirectory: "ThirdPartyLicenses"))
        for model in FluidSpeechAssets.Model.allCases { XCTAssertNotNil(FluidSpeechAssets.manifest(model)) }
        for notice in ["FluidSpeechPro-Attribution", "CohereNano-Attribution"] {
            XCTAssertNotNil(Bundle.main.url(forResource: notice, withExtension: "txt"))
        }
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
        var attempted = false
        do {
            _ = try await VoiceRecognition.prepare(
                locale: Locale(identifier: "it-IT"), modern: true,
                microphone: { true },
                speech: { XCTFail("Legacy authorization"); return true },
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

    @MainActor
    func testMicrophoneDenialDoesNotRequestSpeechRecognition() async {
        for modern in [false, true] {
            do {
                _ = try await VoiceRecognition.prepare(
                    locale: .current, modern: modern,
                    microphone: { false },
                    speech: { XCTFail("Unexpected speech access"); return false },
                    start: { _, _ in XCTFail("Unexpected analyzer"); return nil }, result: { _ in })
                XCTFail("Expected microphone denial")
            } catch {
                XCTAssertTrue(error.localizedDescription.contains("microphone"))
            }
        }
    }

    @MainActor
    func testLegacySpeechPermissionPromptsForCapture() async {
        do {
            _ = try await VoiceRecognition.prepare(
                locale: .current, modern: false,
                microphone: { true },
                speech: { false },
                start: { _, _ in XCTFail("Unexpected analyzer"); return nil }, result: { _ in })
            XCTFail("Expected speech denial")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("speech recognition"))
        }
    }

    func testListenRequiresExactlyOneOfManualOrContinuous() {
        let continuous: [String: Any] = ["op": "listen", "id": "dictation", "language": "it-IT", "continuous": true]
        XCTAssertEqual(VoiceBridge.listenLanguage(continuous), "it-IT")
        let manual: [String: Any] = ["op": "listen", "id": "turn", "language": "it-IT", "manual": true]
        XCTAssertEqual(VoiceBridge.listenLanguage(manual), "it-IT")
        XCTAssertTrue(VoiceBridge.manual(manual))
        XCTAssertEqual(VoiceBridge.listenLanguage(manual.merging(["autoSend": true]) { _, new in new }), "it-IT")
        XCTAssertNil(VoiceBridge.listenLanguage(continuous.merging(["autoSend": true]) { _, new in new }))
        XCTAssertNil(VoiceBridge.listenLanguage(["manual": 1, "autoSend": true]))
        for invalid: Any in [false, 1, "true", NSNull()] as [Any] {
            XCTAssertNil(VoiceBridge.listenLanguage(manual.merging(["autoSend": invalid]) { _, new in new }))
        }
        XCTAssertFalse(VoiceBridge.manual(continuous))
        XCTAssertEqual(VoiceBridge.listenLanguage(manual.merging(["continuous": false]) { _, new in new }), "it-IT")
        XCTAssertEqual(VoiceBridge.listenLanguage(["op": "listen", "id": "turn", "manual": true]), "auto")
        XCTAssertNil(VoiceBridge.listenLanguage(["op": "listen", "id": "turn"]))
        XCTAssertNil(VoiceBridge.listenLanguage(["op": "listen", "id": "turn", "continuous": false]))
        XCTAssertNil(VoiceBridge.listenLanguage(["op": "listen", "id": "turn", "manual": false]))
        XCTAssertNil(VoiceBridge.listenLanguage(manual.merging(["continuous": true]) { _, new in new }))
        XCTAssertNil(VoiceBridge.listenLanguage(["continuous": "true"]))
        XCTAssertNil(VoiceBridge.listenLanguage(["manual": "true"]))
        XCTAssertNil(VoiceBridge.listenLanguage(continuous.merging(["recognizer": "apple"]) { _, new in new }))
        XCTAssertNil(VoiceBridge.listenLanguage(["op": "listen", "id": "turn", "manual": true, "language": 1]))
    }

    func testStandaloneFinishWaitsEightSecondsForFinalResult() {
        let now = ContinuousClock.now
        var phase = DictationPhase.continuous
        XCTAssertNil(phase.deadline)
        XCTAssertEqual(phase.finish(at: now), .endAudio)
        XCTAssertEqual(phase.deadline, now + .seconds(8))
        XCTAssertEqual(phase.finish(at: now), .waitForResult)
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

    func testStandaloneKeepsRecordingUntilFinish() {
        let start = ContinuousClock.now
        var phase = DictationPhase.continuous
        var words = DictationWords()
        _ = words.update(.init(text: "one", start: 0, end: 1, settled: true))
        XCTAssertNil(phase.deadline)
        let later = start + .seconds(120)
        XCTAssertEqual(words.terminal(final: true, phase: phase, at: later), .rearm("one"))
        XCTAssertEqual(words.terminal(final: false, phase: phase, at: later, noSpeech: true), .rearm("one"))
        XCTAssertEqual(words.update(.init(text: "two", start: 0, end: 1, settled: true)), "one two")
        XCTAssertEqual(phase.finish(at: later), .endAudio)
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
        send(["op": "listen", "id": "c", "manual": true])
        send(["op": "finish", "id": "c"])
        XCTAssertTrue(UIApplication.shared.isIdleTimerDisabled)
        send(["op": "conversation", "active": false])
        XCTAssertFalse(UIApplication.shared.isIdleTimerDisabled)
    }

    @MainActor
    func testHomeVoiceCannotSkipIntermediateChatBeforeDeferredURLObserversRun() async {
        for messageFirst in [true, false] {
            let bridge = VoiceBridge(server: Server(origin: ServerOrigin("https://mac.local")!))
            defer { bridge.stop() }
            let page = ReadingPage()
            page.pushState("/")
            var routes: [String] = []
            let observed = expectation(description: "Both URL changes delivered")
            observed.expectedFulfillmentCount = 2
            let observation = WebViewPool.observeURL(of: page, voice: bridge) { _, route in
                routes.append(route?.path ?? "")
                observed.fulfill()
            }
            defer { observation.invalidate() }
            bridge.recordActivation(homeVoice: true)
            page.pushState("/chat/a")
            page.pushState("/chat/b")
            XCTAssertTrue(routes.isEmpty)
            func request() {
                bridge.handle(["op": "conversation", "active": true], from: page, foreground: true)
                bridge.handle(["op": "listen", "id": "home", "manual": true], from: page, foreground: true)
                XCTAssertFalse(bridge.isRequestActive, "Chat B inherited Home tap; messageFirst=\(messageFirst)")
            }
            if messageFirst { request() }
            await fulfillment(of: [observed], timeout: 2)
            XCTAssertEqual(routes.sorted(), ["/chat/a", "/chat/b"])
            if !messageFirst { request() }
        }
    }

    @MainActor
    func testHomeTapSurvivesOnlyDirectNavigationEvenWhenLatestURLIsFirstChat() {
        for paths in [["/chat/a"], ["/chat/a", "/chat/b", "/chat/a"], ["/settings", "/chat/a"]] {
            let bridge = VoiceBridge(server: Server(origin: ServerOrigin("https://mac.local")!))
            defer { bridge.stop() }
            let page = ReadingPage()
            page.pushState("/")
            let observation = WebViewPool.observeURL(of: page, voice: bridge) { _, _ in }
            defer { observation.invalidate() }
            bridge.recordActivation(homeVoice: true)
            for path in paths { page.pushState(path) }
            bridge.handle(["op": "conversation", "active": true], from: page, foreground: true)
            bridge.handle(["op": "listen", "id": "home", "manual": true], from: page, foreground: true)
            XCTAssertEqual(bridge.isRequestActive, paths.count == 1, "\(paths)")
        }
    }

    @MainActor
    func testHomeVoiceTapStartsManualTurnAfterChatNavigation() {
        for observerFirst in [true, false] {
            let bridge = VoiceBridge(server: Server(origin: ServerOrigin("https://mac.local")!))
            defer { bridge.stop() }
            let page = ReadingPage()
            page.route = URL(string: "https://mac.local/")
            bridge.locationChanged(to: page.url)
            bridge.recordActivation(homeVoice: true)
            page.route = URL(string: "https://mac.local/chat/iphone")
            if observerFirst { bridge.locationChanged(to: page.url) }
            bridge.handle(["op": "conversation", "active": true], from: page, foreground: true)
            bridge.handle(["op": "listen", "id": "home", "manual": true], from: page, foreground: true)
            bridge.locationChanged(to: page.url)
            XCTAssertTrue(bridge.isRequestActive)
        }
    }

    @MainActor
    func testHomeVoiceTransferRequiresFreshVoiceTapAndOnePairedChat() {
        for scenario in ["ordinary", "expired", "dictation", "otherOrigin", "secondChat", "reload", "background"] {
            let bridge = VoiceBridge(server: Server(origin: ServerOrigin("https://mac.local")!))
            defer { bridge.stop() }
            let page = ReadingPage()
            bridge.recordActivation(now: Date().addingTimeInterval(scenario == "expired" ? -2 : 0),
                                    homeVoice: scenario != "ordinary")
            if scenario == "reload" { bridge.stop() }
            if scenario == "background" { bridge.background() }
            if scenario == "secondChat" { bridge.locationChanged(to: URL(string: "https://mac.local/chat/first")) }
            page.route = URL(string: scenario == "otherOrigin" ? "https://other.local/chat/b" : "https://mac.local/chat/b")
            bridge.locationChanged(to: page.url)
            bridge.handle(["op": "conversation", "active": true], from: page, foreground: true)
            bridge.handle(["op": "listen", "id": "home", scenario == "dictation" ? "continuous" : "manual": true],
                          from: page, foreground: true)
            XCTAssertFalse(bridge.isRequestActive, scenario)
        }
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

    func testRefusedListenTellsThePageToAskForATap() {
        let detail = VoiceBridge.refusal("turn")
        XCTAssertEqual(detail["id"], "turn")
        XCTAssertEqual(detail["type"], "error")
        XCTAssertEqual(detail["reason"], "activation")
    }

    func testNonManualCaptureDoesNotAuthorizeAManualFollowUp() {
        let now = Date()
        var gate = VoiceActivation()
        gate.record(now: now)
        XCTAssertTrue(gate.consume(now: now))
        gate.completed("final", text: "Hello", now: now)
        XCTAssertFalse(gate.canListenAgain(now: now))
        XCTAssertFalse(gate.consume(manual: true, now: now))
        gate.record(now: now)
        XCTAssertTrue(gate.consume(now: now))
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
        XCTAssertTrue(gate.canListenAgain(now: now))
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
        XCTAssertFalse(gate.consume(now: now), "Nor continuous capture")
    }

    func testVoiceActivationNeedsOneGestureAndARealTranscript() {
        var gate = VoiceActivation()
        let now = Date()
        XCTAssertFalse(gate.consume(now: now))
        gate.record(now: now)
        XCTAssertTrue(gate.consume(now: now))
        XCTAssertFalse(gate.consume(now: now))
        gate.record(now: now)
        XCTAssertFalse(gate.consume(now: now.addingTimeInterval(2)))
        gate.completed("final", text: "", now: now)
        gate.record(now: now)
        XCTAssertTrue(gate.consume(manual: true, now: now))
        gate.completed("final", text: "hello", now: now)
        XCTAssertTrue(gate.canListenAgain(now: now))
        XCTAssertTrue(gate.consume(manual: true, now: now))
        XCTAssertFalse(gate.consume(manual: true, now: now))
        gate.completed("final", text: "hello", now: now)
        XCTAssertFalse(gate.canListenAgain(now: now.addingTimeInterval(1801)))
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
    func testPauseControlsCurrentPlaybackAndStopClearsIt() {
        let bridge = VoiceBridge(server: Server(origin: ServerOrigin("https://mac.local")!))
        defer { bridge.stop() }
        let page = WKWebView()
        func send(_ op: String, id: String = "read", foreground: Bool = true) {
            bridge.handle(["op": op, "id": id, "text": "Hello", "output": "apple"], from: page, foreground: foreground)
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
        send("speak")
        send("pause")
        XCTAssertTrue(bridge.queue.paused)
        send("stop")
        XCTAssertFalse(bridge.queue.paused)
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
    }

    func testFinishDuringPermissionDoesNotWaitForAudio() {
        var phase = DictationPhase.authorizing
        XCTAssertEqual(phase.finish(at: .now), .completeEmpty)
    }

    func testRepeatedFinishPreservesPendingTranscript() {
        let start = ContinuousClock.now
        var phase = DictationPhase.continuous
        XCTAssertEqual(phase.finish(at: start), .endAudio)
        XCTAssertEqual(phase.finish(at: start + .seconds(3)), .waitForResult)
        XCTAssertEqual(phase.deadline, start + .seconds(8))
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

    func testFinishAndSilentReplacementKeepsCommittedWords() {
        var words = DictationWords()
        _ = words.update(.init(text: "echo wait", start: 0, end: 2, settled: true), text: "wait")
        var phase = DictationPhase.continuous
        XCTAssertEqual(words.terminal(final: true, phase: phase, at: .now), .rearm("wait"))
        XCTAssertEqual(phase.finish(at: .now), .endAudio)
        XCTAssertEqual(words.terminal(final: false, phase: phase, at: .now, noSpeech: true), .finish("wait"))
        XCTAssertEqual(words.update(.init(text: "please", start: 0, end: 1, settled: true)), "wait please")
        XCTAssertEqual(words.terminal(final: true, phase: phase, at: .now), .finish("wait please"))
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
