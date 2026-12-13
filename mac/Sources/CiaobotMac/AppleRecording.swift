import AVFoundation
import Speech

@MainActor
protocol VoiceRecording {
    var audio: RecognitionInput { get }
    func rearm(after end: Double?)
    func finish()
    func cancel()
}

/// Apple can deliver a final after the speaker has already resumed. Keep
/// at most one pause of PCM so the next request receives that onset too.
final class RecognitionInput: @unchecked Sendable {
    private let lock = NSLock()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var tail: [(start: Double, buffer: AVAudioPCMBuffer)] = []
    private var elapsed = 0.0
    private var capture: VoiceSamples?

    var capturing: Bool { lock.withLock { capture != nil } }

    func startCapture() {
        lock.withLock { capture = VoiceSamples() }
    }

    func takeCapture() -> VoiceSamples? {
        lock.withLock {
            defer { capture = nil }
            return capture
        }
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        lock.withLock {
            guard let request else { return }
            request.append(buffer)
            // Replay goes directly to the next Apple request, never through here.
            if capture?.append(buffer) == false { capture = nil }
            // Tap buffers may be reused as soon as the callback returns.
            if let copy = buffer.copy() as? AVAudioPCMBuffer {
                tail.append((elapsed, copy))
            }
            elapsed += Double(buffer.frameLength) / buffer.format.sampleRate
            while let first = tail.first, first.start < elapsed - 2.5 { tail.removeFirst() }
        }
    }

    func replace(with next: SFSpeechAudioBufferRecognitionRequest?, after end: Double? = nil) {
        lock.withLock {
            request?.endAudio()
            request = next
            // Don't guess at an overlap when Apple supplies no word timings.
            if let next, let end, end > 0 {
                // Keep the straddling buffer: the next word may already
                // have started in the same tap as the end of the last.
                tail.removeAll {
                    $0.start + Double($0.buffer.frameLength) / $0.buffer.format.sampleRate <= end
                }
                let origin = tail.first?.start ?? elapsed
                for index in tail.indices {
                    tail[index].start -= origin
                    next.append(tail[index].buffer)
                }
                elapsed -= origin
            } else {
                tail.removeAll()
                elapsed = 0
            }
        }
    }
}

/// One permission sequence, audio tap and timeout per listen. Cancellation
/// also invalidates permission replies: a system prompt can outlive the page.
@MainActor
final class AppleRecording: VoiceRecording {
    private let result: NativeVoice.RecognitionCallback
    private var work: Task<Void, Never>?
    private var engine: AVAudioEngine?
    let audio = RecognitionInput()
    private var recognizer: SFSpeechRecognizer?
    private var generation = 0
    private var recognition: SFSpeechRecognitionTask?
    private var shared = false

    // A reply can reuse prior permission, never request it. The playback graph
    // supplies the echo reference; refuse to monitor without voice processing.
    init?(language: String, playback: AVAudioEngine, result: @escaping NativeVoice.RecognitionCallback) {
        let locale = language == "auto" ? Locale.current : Locale(identifier: language)
        guard let recognizer = SFSpeechRecognizer(locale: locale),
              recognizer.supportsOnDeviceRecognition, recognizer.isAvailable,
              playback.inputNode.isVoiceProcessingEnabled,
              playback.inputNode.outputFormat(forBus: 0).sampleRate > 0,
              playback.inputNode.outputFormat(forBus: 0).channelCount > 0 else { return nil }
        self.result = result
        shared = true
        start(recognizer, engine: playback)
    }

    init(language: String, result: @escaping NativeVoice.RecognitionCallback) {
        self.result = result
        work = Task { [weak self] in
            guard !Task.isCancelled else { return }
            // A bare SwiftPM executable lacks the privacy strings; asking TCC
            // for access in that case would terminate the entire app.
            guard Bundle.main.object(forInfoDictionaryKey: "NSMicrophoneUsageDescription") != nil,
                  Bundle.main.object(forInfoDictionaryKey: "NSSpeechRecognitionUsageDescription") != nil else {
                result(.error("Dictation requires the Ciaobot app bundle."))
                return
            }
            let locale = language == "auto" ? Locale.current : Locale(identifier: language)
            guard let recognizer = SFSpeechRecognizer(locale: locale), recognizer.supportsOnDeviceRecognition else {
                result(.error("On-device dictation is unavailable for this language."))
                return
            }
            let status = await withCheckedContinuation { continuation in
                SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
            }
            guard !Task.isCancelled else { return }
            guard status == .authorized else {
                result(.error("Allow Speech Recognition in System Settings."))
                return
            }
            let allowed = await AVCaptureDevice.requestAccess(for: .audio)
            guard !Task.isCancelled else { return }
            guard allowed else {
                result(.error("Allow Microphone access in System Settings."))
                return
            }
            self?.start(recognizer)
        }
    }

    static func makeRequest() -> SFSpeechAudioBufferRecognitionRequest {
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        return request
    }

    private func start(_ recognizer: SFSpeechRecognizer, engine: AVAudioEngine = AVAudioEngine()) {
        guard recognizer.supportsOnDeviceRecognition, recognizer.isAvailable else {
            result(.error("On-device dictation is unavailable."))
            return
        }
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            result(.error("No microphone is available."))
            return
        }
        self.recognizer = recognizer
        self.engine = engine
        rearm(after: nil)
        if shared { input.isVoiceProcessingInputMuted = false }
        Self.installTap(input, audio: audio, result: result)
        do {
            if !shared { try engine.start() }
        } catch {
            result(.error("Could not start the microphone."))
            return
        }
        work = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(60)) } catch { return }
            self?.result(.limit)
        }
    }

    func rearm(after end: Double?) {
        guard let recognizer, engine != nil else { return }
        generation += 1
        let request = Self.makeRequest()
        audio.replace(with: request, after: end)
        recognition = recognizer.recognitionTask(with: request) { [weak self, generation] response, error in
            let hypothesis = response.map { VoiceTranscript.Hypothesis($0) }
            let final = response?.isFinal == true
            DispatchQueue.main.async {
                guard let self, self.generation == generation else { return }
                if let hypothesis, final { self.result(.final(hypothesis.text, hypothesis)) }
                else if error != nil { self.result(.error("On-device dictation failed.")) }
                else if let hypothesis { self.result(.partial(hypothesis.text, hypothesis)) }
            }
        }
    }

    // The audio thread must not inherit main-actor isolation.
    nonisolated static func installTap(_ input: AVAudioInputNode, audio: RecognitionInput,
                                       result: @escaping NativeVoice.RecognitionCallback) {
        // VoiceProcessingIO can advertise the mic plus two playback reference
        // channels. Ask the voice processor for just its near-end speech.
        let format = input.outputFormat(forBus: 0)
        let mono = input.isVoiceProcessingEnabled && format.channelCount > 1
            ? AVAudioFormat(standardFormatWithSampleRate: format.sampleRate, channels: 1) : nil
        input.installTap(onBus: 0, bufferSize: 1024, format: mono) { buffer, _ in
            audio.append(buffer)
            let level = VoiceMeter.level(buffer)
            let seconds = Double(buffer.frameLength) / buffer.format.sampleRate
            DispatchQueue.main.async { result(.level(level, seconds)) }
        }
    }

    private func endAudio() {
        work?.cancel()
        work = nil
        if shared { engine?.inputNode.isVoiceProcessingInputMuted = true }
        else { engine?.stop() }
        engine?.inputNode.removeTap(onBus: 0)
        engine = nil
        audio.replace(with: nil)
        recognizer = nil
    }

    func finish() {
        guard recognition != nil else {
            cancel()
            result(.final(""))
            return
        }
        guard engine != nil else { return }
        endAudio()
        work = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(8)) } catch { return }
            self?.result(.error("Dictation timed out."))
        }
    }

    func cancel() {
        generation += 1
        endAudio()
        recognition?.cancel()
        recognition = nil
    }
}
