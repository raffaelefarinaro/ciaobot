import AVFoundation
import Speech

@MainActor
protocol VoiceRecording {
    func finish()
    func cancel()
}

/// One permission sequence, audio tap and recognition task per listen. Cancellation
/// also invalidates permission replies: a system prompt can outlive the page.
@MainActor
final class AppleRecording: VoiceRecording {
    private let result: NativeVoice.RecognitionCallback
    private var work: Task<Void, Never>?
    private var engine: AVAudioEngine?
    private var request: SFSpeechAudioBufferRecognitionRequest?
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
        let request = Self.makeRequest()
        self.request = request
        self.engine = engine
        if shared { input.isVoiceProcessingInputMuted = false }
        Self.installTap(input, request: request, result: result)
        do {
            if !shared { try engine.start() }
        } catch {
            result(.error("Could not start the microphone."))
            return
        }
        recognition = recognizer.recognitionTask(with: request) { [weak self] response, error in
            let hypothesis = response.map { VoiceTranscript.Hypothesis($0) }
            let final = response?.isFinal == true
            DispatchQueue.main.async {
                if let hypothesis, final { self?.result(.final(hypothesis.text, hypothesis)) }
                else if error != nil { self?.result(.error("On-device dictation failed.")) }
                else if let hypothesis { self?.result(.partial(hypothesis.text, hypothesis)) }
            }
        }
        work = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(60)) } catch { return }
            self?.result(.limit)
        }
    }

    // The audio thread must not inherit main-actor isolation.
    nonisolated static func installTap(_ input: AVAudioInputNode, request: SFSpeechAudioBufferRecognitionRequest,
                                               result: @escaping NativeVoice.RecognitionCallback) {
        // VoiceProcessingIO can advertise the mic plus two playback reference
        // channels. Ask the voice processor for just its near-end speech.
        let format = input.outputFormat(forBus: 0)
        let mono = input.isVoiceProcessingEnabled && format.channelCount > 1
            ? AVAudioFormat(standardFormatWithSampleRate: format.sampleRate, channels: 1) : nil
        input.installTap(onBus: 0, bufferSize: 1024, format: mono) { buffer, _ in
            request.append(buffer)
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
        request?.endAudio()
        request = nil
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
        endAudio()
        recognition?.cancel()
        recognition = nil
    }
}
