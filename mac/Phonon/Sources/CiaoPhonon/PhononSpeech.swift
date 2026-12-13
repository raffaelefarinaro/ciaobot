import AVFoundation
import CryptoKit
import Foundation
import Metal
import MLX
import MLXAudioTTS

/// Local English output. Only model assets are fetched; the text stays on-device.
public actor PhononSpeech {
    private static let shared = PhononSpeech()
    private var model: PocketTTSModel?
    private var previous: Task<Void, Error>?

    public static func supports(language: String) -> Bool {
        #if arch(arm64) && !targetEnvironment(simulator)
        let locale = language == "auto" ? Locale.current : Locale(identifier: language)
        return locale.language.languageCode?.identifier == "en" && MTLCreateSystemDefaultDevice() != nil
        #else
        return false
        #endif
    }

    public static func render(_ text: String, rate: Float,
                              onBuffer: @escaping @MainActor (AVAudioPCMBuffer) -> Void) async throws {
        try await shared.enqueue(text, rate: rate, onBuffer: onBuffer)
    }

    // The decoder caches are mutable across suspension points. Queue whole
    // utterances, including those from different windows.
    private func enqueue(_ text: String, rate: Float,
                         onBuffer: @escaping @MainActor (AVAudioPCMBuffer) -> Void) async throws {
        let job = Task { [previous] in
            _ = await previous?.result
            try Task.checkCancellation()
            try await self.generate(text, rate: rate, onBuffer: onBuffer)
        }
        previous = job
        try await withTaskCancellationHandler(operation: { try await job.value }, onCancel: { job.cancel() })
    }

    private func generate(_ text: String, rate: Float,
                          onBuffer: @escaping @MainActor (AVAudioPCMBuffer) -> Void) async throws {
        if model == nil {
            let directory = try await Assets.directory()
            try Task.checkCancellation()
            model = try await PocketTTSModel.fromModelDirectory(directory)
        }
        guard let decoder = model,
              let format = AVAudioFormat(standardFormatWithSampleRate: Double(decoder.sampleRate), channels: 1)
        else { throw CocoaError(.fileReadCorruptFile) }
        try Task.checkCancellation()
        do {
            var delivered = false
            for prompt in Self.prompts(text) {
                try Task.checkCancellation()
                // Playback handles tempo. Buffer further ahead at higher speeds.
                let stream = decoder.generateStream(text: prompt, voice: "Toby",
                    refAudio: nil, refText: nil, language: nil, generationParameters: decoder.defaultGenerationParameters,
                    streamingInterval: 0.32 * Double(max(1, min(2, rate))))
                for try await event in stream {
                    try Task.checkCancellation()
                    guard case .audio(let audio) = event else { continue }
                    let samples = audio.asArray(Float.self)
                    guard !samples.isEmpty, samples.allSatisfy(\.isFinite),
                          let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)),
                          let channel = buffer.floatChannelData?[0] else { throw CocoaError(.fileReadCorruptFile) }
                    buffer.frameLength = buffer.frameCapacity
                    samples.withUnsafeBufferPointer { channel.update(from: $0.baseAddress!, count: $0.count) }
                    await onBuffer(buffer)
                    delivered = true
                }
            }
            try Task.checkCancellation()
            if !delivered { throw CocoaError(.fileReadCorruptFile) }
        } catch {
            // A cancelled stream can still be unwinding on the MLX worker.
            // Never let the next request race its decoder.
            model = nil
            throw error
        }
    }

    // Bound the decoder's attention window even for unpunctuated text or
    // numbers that expand into many words. Prefer whole words when possible.
    static func prompts(_ text: String) -> [String] {
        var result = [String]()
        var chunk = ""
        for word in spokenText(text).split(whereSeparator: \.isWhitespace) {
            if !chunk.isEmpty && chunk.utf8.count + 1 + word.utf8.count > 320 {
                result.append(chunk)
                chunk = ""
            }
            if !chunk.isEmpty { chunk.append(" ") }
            for scalar in word.unicodeScalars {
                if chunk.utf8.count + scalar.utf8.count > 320 {
                    result.append(chunk)
                    chunk = ""
                }
                chunk.unicodeScalars.append(scalar)
            }
        }
        if !chunk.isEmpty { result.append(chunk) }
        return result
    }

    static func spokenText(_ text: String) -> String {
        let formatter = NumberFormatter()
        formatter.locale = Locale(identifier: "en_US")
        formatter.numberStyle = .spellOut
        return text.replacing(#/\b[0-9]+%?/#) { match in
            let digits = match.output.prefix(while: \.isNumber)
            guard let n = Int(digits), let words = formatter.string(from: NSNumber(value: n)) else {
                return String(match.output)
            }
            return words + (match.output.hasSuffix("%") ? " percent" : "")
        }
    }
}

private enum Assets {
    static let model = "https://huggingface.co/gradium/phonon-31m-en/resolve/0a1604157a6c659480e779361a61f809451d0d49"
    static let voice = "https://huggingface.co/gradium/phonon-voices/resolve/da6c9ec0d47be8df5c87c730a3aa97187f3229c3/voices/dME3IWyZBvmh1n1q.safetensors"
    static let files = [
        "config.json": "b5d0f88353638370d94035b7d73d7d6577c0554d78f8d7ecfd40490aae39ae85",
        "tokenizer.model": "82e4572006d64d483317074c22c368e87779640b6f3a9dcd07b7caae32b030ce",
        "model.safetensors": "8a04cf833cfe69b67c2ec968b2d31244655b9accc84ade9c0ebcc176f2074607",
        "voices/Toby.safetensors": "09ab315c7f4b72b4d71e66cb756184cedfb1f14d222d096e115bf95bfe7b29dc",
        "LICENSE": "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4",
    ]

    static func verified(_ url: URL, digest: String) -> Bool {
        guard let bytes = try? Data(contentsOf: url, options: .mappedIfSafe) else { return false }
        return SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined() == digest
    }

    static func directory() async throws -> URL {
        if let bundled = Bundle.main.resourceURL?.appendingPathComponent("Phonon"),
           files.allSatisfy({ verified(bundled.appendingPathComponent($0.key), digest: $0.value) }) {
            return bundled
        }
        let fm = FileManager.default
        let folder = try fm.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("Ciaobot/Phonon-0a160415-Toby")
        try fm.createDirectory(at: folder.appendingPathComponent("voices"), withIntermediateDirectories: true)
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        for (name, digest) in files.sorted(by: { $0.key < $1.key }) {
            try Task.checkCancellation()
            let file = folder.appendingPathComponent(name)
            if verified(file, digest: digest) { continue }
            let source = name.hasPrefix("voices/") ? voice : "\(model)/\(name)"
            let (temporary, response) = try await session.download(from: URL(string: source)!)
            guard (response as? HTTPURLResponse)?.statusCode == 200, verified(temporary, digest: digest)
            else { throw CocoaError(.fileReadCorruptFile) }
            try Task.checkCancellation()
            if fm.fileExists(atPath: file.path) {
                _ = try fm.replaceItemAt(file, withItemAt: temporary)
            } else {
                try fm.moveItem(at: temporary, to: file)
            }
        }
        return folder
    }
}
