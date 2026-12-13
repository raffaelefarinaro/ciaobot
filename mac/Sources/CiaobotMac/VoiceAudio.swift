import Accelerate
import AVFoundation
import Speech
#if canImport(CiaoPhonon)
import CiaoPhonon
#endif

enum VoiceMeter {
    // Map -60...-6 dBFS to the display range. Engine taps use float PCM.
    static func level(_ buffer: AVAudioPCMBuffer) -> Float {
        guard let channels = buffer.floatChannelData, buffer.frameLength > 0 else { return 0 }
        var peak: Float = 0
        for channel in 0..<Int(buffer.format.channelCount) {
            var rms: Float = 0
            vDSP_rmsqv(channels[channel], vDSP_Stride(buffer.stride), &rms, vDSP_Length(buffer.frameLength))
            if rms.isFinite { peak = max(peak, rms) }
        }
        return min(1, max(0, (20 * log10(max(peak, 0.001)) + 60) / 54))
    }
}

/// Bridge short gaps between recognition updates without counting stale speech.
struct BargeIn {
    private static let minimumVoicedSeconds = 1.0
    private let reply: String
    private var voiced = 0.0
    private var span = 0.0
    private var gap = 0.0
    private var candidate: String?
    private var age = 0.0

    init(reply: String) { self.reply = Self.words(reply) }

    private static func words(_ text: String) -> String {
        text.lowercased().split { !$0.isLetter && !$0.isNumber }.joined(separator: " ")
    }

    private var interruption: String? {
        guard span >= Self.minimumVoicedSeconds, voiced >= 0.6 * span,
              gap < 0.65, age < 0.8 else { return nil }
        return candidate
    }

    @discardableResult
    mutating func sample(level: Float, seconds: Double) -> String? {
        age += seconds
        // The processed mic can be much quieter than the raw mic. Count a
        // short word gap only when speech resumes, never as trailing silence.
        if level >= 0.11 {
            if gap >= 0.35 {
                voiced = 0
                span = 0
                candidate = nil
            }
            span += seconds + (voiced > 0 ? gap : 0)
            voiced += seconds
            gap = 0
        } else {
            gap += seconds
            return nil
        }
        return interruption
    }

    mutating func confirm(_ text: String) -> String? {
        let words = Self.words(text)
        candidate = words.isEmpty || reply.contains(words) ? nil : text
        age = 0
        return interruption
    }
}

enum PlaybackEvent {
    case loading, fallback, ready, level(Float), end, error(String)
}

@MainActor
protocol VoicePlayback {
    func start(_ text: String, language: String, rate: Float, output: String, event: @escaping @MainActor (PlaybackEvent) -> Void)
    func monitor(language: String, result: @escaping NativeVoice.RecognitionCallback) -> VoiceRecording?
    func stop()
}

/// Render through the same voice-processing I/O unit that feeds recognition.
/// The mixer tap measures playback, not the synthesizer writing ahead.
@MainActor
final class ApplePlayback: VoicePlayback {
    private let engine = AVAudioEngine()
    private let player = AVAudioPlayerNode()
    private let synthesizer = AVSpeechSynthesizer()
    private var event: (@MainActor (PlaybackEvent) -> Void)?
    private var format: AVAudioFormat?
    private var pending = 0
    private var written = false
    private var generation: Task<Void, Never>?
    private var tempo: Float = 1

    static func configureDuplex(_ engine: AVAudioEngine) throws {
        try engine.inputNode.setVoiceProcessingEnabled(true)
        engine.inputNode.isVoiceProcessingInputMuted = true
        // VoiceProcessingIO rejects differing client rates (-10875). An
        // implicit mixer connection can select 44.1 kHz even on a 48 kHz
        // route. Keep the speaker's channels, not the mic's reference buses.
        let rate = engine.inputNode.outputFormat(forBus: 0).sampleRate
        let output = engine.outputNode
        let channels = output.inputFormat(forBus: 0).channelCount
        guard rate > 0, channels > 0,
              let format = AVAudioFormat(standardFormatWithSampleRate: rate, channels: channels) else {
            try engine.inputNode.setVoiceProcessingEnabled(false)
            throw CocoaError(.featureUnsupported)
        }
        engine.connect(engine.mainMixerNode, to: output, format: format)
    }

    private func installMeter(_ event: @escaping @MainActor (PlaybackEvent) -> Void) {
        engine.mainMixerNode.installTap(onBus: 0, bufferSize: 1024, format: nil) { @Sendable buffer, _ in
            let level = VoiceMeter.level(buffer)
            DispatchQueue.main.async { event(.level(level)) }
        }
    }

    func monitor(language: String, result: @escaping NativeVoice.RecognitionCallback) -> VoiceRecording? {
        guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized,
              SFSpeechRecognizer.authorizationStatus() == .authorized else { return nil }
        if engine.inputNode.isVoiceProcessingEnabled {
            return AppleRecording(language: language, playback: engine, result: result)
        }
        let running = engine.isRunning
        if running {
            player.pause()
            engine.stop()
            engine.mainMixerNode.removeTap(onBus: 0)
        }
        defer {
            if running {
                if let event { installMeter(event) }
                do {
                    try engine.start()
                    player.play()
                } catch {
                    DispatchQueue.main.async { [weak self] in self?.event?(.error("Could not resume playback.")) }
                }
            }
        }
        do {
            try Self.configureDuplex(engine)
        } catch { return nil }
        return AppleRecording(language: language, playback: engine, result: result)
    }

    func start(_ text: String, language: String, rate: Float, output: String, event: @escaping @MainActor (PlaybackEvent) -> Void) {
        self.event = event
        #if canImport(CiaoPhonon)
        if output == "phonon", PhononSpeech.supports(language: language) {
            event(.loading)
            tempo = min(2, max(0.5, rate))
            generation = Task { [weak self] in
                do {
                    try await PhononSpeech.render(text, rate: rate) { [weak self] buffer in
                        self?.enqueue(buffer)
                    }
                    self?.enqueue(nil)
                } catch {
                    guard !Task.isCancelled, let self, let event = self.event else { return }
                    guard self.format == nil else { event(.error("Phonon playback stopped.")); return }
                    self.tempo = 1
                    event(.fallback)
                    self.startApple(text, language: language, rate: rate)
                }
            }
            return
        }
        #endif
        startApple(text, language: language, rate: rate)
    }

    private func startApple(_ text: String, language: String, rate: Float) {
        guard let event else { return }
        let tag = language == "auto" ? AVSpeechSynthesisVoice.currentLanguageCode() : language
        guard let voice = AVSpeechSynthesisVoice(language: tag), voice.identifier.hasPrefix("com.apple.") else {
            event(.error("No Apple voice is available for this language."))
            return
        }
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = voice
        utterance.rate = min(AVSpeechUtteranceMaximumSpeechRate,
                             max(AVSpeechUtteranceMinimumSpeechRate, AVSpeechUtteranceDefaultSpeechRate * rate))
        synthesizer.write(utterance) { @Sendable [weak self] audio in
            DispatchQueue.main.async { [weak self] in self?.enqueue(audio as? AVAudioPCMBuffer) }
        }
    }

    private func enqueue(_ audio: AVAudioPCMBuffer?) {
        guard let event, !written else { return }
        guard let audio, audio.frameLength > 0 else {
            written = true
            if pending == 0 { event(.end) }
            return
        }
        guard let buffer = Self.standardPCM(audio), format == nil || format == buffer.format else {
            event(.error("Unsupported speech audio format."))
            return
        }
        if format == nil {
            event(.ready)
            guard self.event != nil else { return }
            engine.attach(player)
            if tempo == 1 {
                engine.connect(player, to: engine.mainMixerNode, format: buffer.format)
            } else {
                let pitch = AVAudioUnitTimePitch()
                pitch.rate = tempo
                engine.attach(pitch)
                engine.connect(player, to: pitch, format: buffer.format)
                engine.connect(pitch, to: engine.mainMixerNode, format: buffer.format)
            }
            format = buffer.format
            installMeter(event)
            do { try engine.start() }
            catch {
                event(.error("Could not start playback."))
                return
            }
        }
        pending += 1
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { @Sendable [weak self] _ in
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.pending -= 1
                if self.written && self.pending == 0 { self.event?(.end) }
            }
        }
        if !player.isPlaying { player.play() }
    }

    static func standardPCM(_ audio: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        if audio.format.isStandard { return audio }
        guard let format = AVAudioFormat(standardFormatWithSampleRate: audio.format.sampleRate,
                                         channels: audio.format.channelCount),
              let converter = AVAudioConverter(from: audio.format, to: format),
              let converted = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: audio.frameLength) else { return nil }
        do { try converter.convert(to: converted, from: audio) }
        catch { return nil }
        return converted
    }

    func stop() {
        event = nil
        generation?.cancel()
        generation = nil
        synthesizer.stopSpeaking(at: .immediate)
        if format != nil {
            player.stop()
            engine.mainMixerNode.removeTap(onBus: 0)
        }
        // On interruption the recording retains this engine until endAudio.
    }
}
