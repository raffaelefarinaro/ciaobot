import AVFoundation
import CiaobotWidgetData
import os
import Speech

protocol RecordingInput {
    var isVoiceProcessingEnabled: Bool { get }
    func install(format: AVAudioFormat?, block: @escaping @Sendable (AVAudioPCMBuffer) -> Void) throws
}

extension AVAudioInputNode: RecordingInput {
    func install(format: AVAudioFormat?, block: @escaping @Sendable (AVAudioPCMBuffer) -> Void) throws {
        #if compiler(>=6.4)
        if #available(macOS 27, *) {
            try installAudioTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
                block(AVAudioPCMBuffer(copying: buffer))
            }
            return
        }
        #endif
        installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in block(buffer) }
    }
}

@MainActor
protocol VoiceRecording {
    /// Called on the main actor just before opening a delayed input tap.
    var mayStart: (() -> Bool)? { get set }
    func rearm(after end: Double?)
    func finish()
    func cancel()
}

/// Apple can deliver a final after the speaker has already resumed. Keep
/// at most one pause of PCM so the next request receives that onset too.
final class RecognitionInput: @unchecked Sendable {
    private let lock = NSLock()
    private var analyzer: LiveSpeechAnalyzer?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var tail: [(start: Double, buffer: AVAudioPCMBuffer)] = []
    private var elapsed = 0.0

    func append(_ buffer: AVAudioPCMBuffer) {
        lock.withLock {
            if let analyzer { analyzer.append(buffer); return }
            guard let request else { return }
            request.append(buffer)
            // Tap buffers may be reused as soon as the callback returns.
            if let copy = buffer.copy() as? AVAudioPCMBuffer {
                tail.append((elapsed, copy))
            }
            elapsed += Double(buffer.frameLength) / buffer.format.sampleRate
            while let first = tail.first, first.start < elapsed - 2.5 { tail.removeFirst() }
        }
    }

    func connect(_ analyzer: LiveSpeechAnalyzer) {
        lock.withLock { self.analyzer = analyzer }
    }

    func replace(with next: SFSpeechAudioBufferRecognitionRequest?, after end: Double? = nil) {
        lock.withLock {
            analyzer = nil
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
    var mayStart: (() -> Bool)?
    private let result: NativeVoice.RecognitionCallback
    private var work: Task<Void, Never>?
    private var engine: AVAudioEngine?
    private let audio = RecognitionInput()
    private var recognizer: SFSpeechRecognizer?
    private var generation = 0
    private var recognition: SFSpeechRecognitionTask?
    private var analyzer: LiveSpeechAnalyzer?
    private var shared = false

    // A reply can reuse prior permission, never request it. The playback graph
    // supplies the echo reference; refuse to monitor without voice processing.
    init?(language: String, playback: AVAudioEngine, result: @escaping NativeVoice.RecognitionCallback) {
        let locale = language == "auto" ? Locale.current : Locale(identifier: language)
        guard playback.inputNode.isVoiceProcessingEnabled,
              playback.inputNode.outputFormat(forBus: 0).sampleRate > 0,
              playback.inputNode.outputFormat(forBus: 0).channelCount > 0 else { return nil }
        self.result = result
        shared = true
        work = Task { [weak self] in
            await self?.start(locale, engine: playback)
        }
    }

    init(language: String, result: @escaping NativeVoice.RecognitionCallback) {
        self.result = result
        work = Task { [weak self] in
            guard !Task.isCancelled else { return }
            // A bare SwiftPM executable lacks the privacy strings; asking TCC
            // for access in that case would terminate the entire app.
            guard Bundle.main.object(forInfoDictionaryKey: "NSMicrophoneUsageDescription") != nil,
                  Bundle.main.object(forInfoDictionaryKey: "NSSpeechRecognitionUsageDescription") != nil else {
                result(.error(tr("Dictation requires the Ciaobot app bundle.")))
                return
            }
            let locale = language == "auto" ? Locale.current : Locale(identifier: language)
            let status = await withCheckedContinuation { continuation in
                SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
            }
            guard !Task.isCancelled else { return }
            guard status == .authorized else {
                result(.error(tr("Allow Speech Recognition in System Settings.")))
                return
            }
            let allowed = await AVCaptureDevice.requestAccess(for: .audio)
            guard !Task.isCancelled else { return }
            guard allowed else {
                result(.error(tr("Allow Microphone access in System Settings.")))
                return
            }
            await self?.start(locale)
        }
    }

    static func makeRequest() -> SFSpeechAudioBufferRecognitionRequest {
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        return request
    }

    private func start(_ locale: Locale, engine: AVAudioEngine = AVAudioEngine()) async {
        guard !Task.isCancelled else { return }
        let live = await LiveSpeechAnalyzer.start(locale: locale) { [weak self] event in
            switch event {
            case .partial(let text): self?.result(.partial(text))
            case .final(let text): self?.result(.final(text))
            case .error: self?.result(.error(tr("On-device dictation failed.")))
            }
        }
        guard !Task.isCancelled else { live?.cancel(); return }
        // A widget tap may have been revoked while permissions or the model
        // were pending. No suspension between this check and opening input.
        guard mayStart?() != false else {
            live?.cancel()
            result(.error(tr("Voice activation expired. Select the microphone to start again.")))
            return
        }
        mayStart = nil
        if let live {
            analyzer = live
            audio.connect(live)
        } else {
            guard let legacy = SFSpeechRecognizer(locale: locale),
                  legacy.supportsOnDeviceRecognition, legacy.isAvailable else {
                result(.error(tr("On-device dictation is unavailable for this language.")))
                return
            }
            recognizer = legacy
        }
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            result(.error(tr("No microphone is available.")))
            return
        }
        do {
            try Self.installTap(input, append: { [audio] in audio.append($0) }, result: result)
            self.engine = engine
            rearm(after: nil)
            if shared {
                input.isVoiceProcessingInputMuted = false
            } else {
                try engine.start()
                result(.recording)
            }
        } catch {
            cancel()
            result(.error(tr("Could not start the microphone.")))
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
                else if error != nil { self.result(.error(tr("On-device dictation failed."))) }
                else if let hypothesis { self.result(.partial(hypothesis.text, hypothesis)) }
            }
        }
    }

    // The audio thread must not inherit main-actor isolation.
    nonisolated static func installTap(_ input: RecordingInput,
                                       append: @escaping @Sendable (AVAudioPCMBuffer) -> Void,
                                       result: @escaping NativeVoice.RecognitionCallback) throws {
        // A non-nil format attempts SetFormat on the already running playback
        // unit. Keep its native bus and isolate speech from the delivered PCM.
        let duplex = input.isVoiceProcessingEnabled
        let failed = OSAllocatedUnfairLock(initialState: false)
        try input.install(format: nil) { captured in
            guard captured.frameLength > 0, !failed.withLock({ $0 }) else { return }
            let buffer: AVAudioPCMBuffer
            if duplex && captured.format.channelCount > 1 {
                // Assume channel 0 is near-end speech. Apple doesn't specify the
                // order; downmixing risks including playback in barge-in.
                guard captured.format.commonFormat == .pcmFormatFloat32,
                      let source = captured.floatChannelData?[0],
                      let mono = AVAudioFormat(standardFormatWithSampleRate: captured.format.sampleRate, channels: 1),
                      let speech = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: captured.frameLength),
                      let destination = speech.floatChannelData?[0] else {
                    // More callbacks can arrive before the main actor removes the tap.
                    let first = failed.withLock { failed in
                        defer { failed = true }
                        return !failed
                    }
                    if first {
                        DispatchQueue.main.async {
                            result(.error(tr("Could not extract microphone audio for voice monitoring.")))
                        }
                    }
                    return
                }
                speech.frameLength = captured.frameLength
                let stride = captured.stride
                for i in 0..<Int(captured.frameLength) { destination[i] = source[i * stride] }
                buffer = speech
            } else {
                buffer = captured
            }
            append(buffer)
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
        guard recognition != nil || analyzer != nil else {
            cancel()
            result(.final(""))
            return
        }
        guard engine != nil else { return }
        endAudio()
        analyzer?.finish()
        work = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(8)) } catch { return }
            self?.result(.error(tr("Dictation timed out.")))
        }
    }

    func cancel() {
        generation += 1
        endAudio()
        analyzer?.cancel()
        analyzer = nil
        recognition?.cancel()
        recognition = nil
    }
}
