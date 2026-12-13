import Accelerate
import AVFoundation
import Speech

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
    private var gap = 0.0
    private var candidate: String?
    private var age = 0.0

    init(reply: String) { self.reply = Self.words(reply) }

    private static func words(_ text: String) -> String {
        text.lowercased().split { !$0.isLetter && !$0.isNumber }.joined(separator: " ")
    }

    @discardableResult
    mutating func sample(level: Float, seconds: Double) -> String? {
        age += seconds
        if level >= 0.24 {
            voiced += seconds
            gap = 0
        } else {
            gap += seconds
            if gap >= 0.3 {
                voiced = 0
                candidate = nil
            }
        }
        return voiced >= Self.minimumVoicedSeconds && age <= 0.4 ? candidate : nil
    }

    mutating func confirm(_ text: String) -> String? {
        let words = Self.words(text)
        candidate = words.isEmpty || reply.contains(words) ? nil : text
        age = 0
        return voiced >= Self.minimumVoicedSeconds ? candidate : nil
    }
}

enum PlaybackEvent {
    case level(Float), end, error(String)
}

@MainActor
protocol VoicePlayback {
    func start(_ text: String, language: String, rate: Float, event: @escaping @MainActor (PlaybackEvent) -> Void)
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

    func start(_ text: String, language: String, rate: Float, event: @escaping @MainActor (PlaybackEvent) -> Void) {
        let tag = language == "auto" ? AVSpeechSynthesisVoice.currentLanguageCode() : language
        guard let voice = AVSpeechSynthesisVoice(language: tag), voice.identifier.hasPrefix("com.apple.") else {
            event(.error("No Apple voice is available for this language."))
            return
        }
        self.event = event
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
            engine.attach(player)
            engine.connect(player, to: engine.mainMixerNode, format: buffer.format)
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
        synthesizer.stopSpeaking(at: .immediate)
        if format != nil {
            player.stop()
            engine.mainMixerNode.removeTap(onBus: 0)
        }
        // On interruption the recording retains this engine until endAudio.
    }
}
