import CryptoKit
import Foundation

/// Verify once per process. Start from NativeVoice setup, before the first
/// microphone click. Main-thread callers never wait for the 652 MB read.
enum FluidSpeechAssets {
    private final class Verification: @unchecked Sendable {
        let ready = DispatchGroup()
        private(set) var directory: URL?

        init() {
            ready.enter()
            DispatchQueue.global(qos: .utility).async { [self] in
                defer { ready.leave() }
                guard let manifest = FluidSpeechAssets.manifest else { return }
                let bundled = Bundle.main.resourceURL?.appendingPathComponent("FluidSpeechPro")
                let local = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)
                    .first?.appendingPathComponent("Ciaobot/FluidSpeechPro/fluid-speech-pro-coreml")
                directory = [bundled, local].compactMap { $0 }.first {
                    FluidSpeechAssets.verify($0, manifest: manifest)
                }
            }
        }
    }

    private static let verification = Verification()

    static func prewarm() {
        #if arch(arm64)
        if #available(macOS 15, *) { _ = verification }
        #endif
    }

    static var installedURL: URL? {
        let timeout: DispatchTime = Thread.isMainThread ? .now() : .distantFuture
        guard verification.ready.wait(timeout: timeout) == .success else { return nil }
        return verification.directory
    }

    static var manifest: String? {
        guard let url = AppAssets.imageURL(named: "fluid-speech", fileExtension: "sha256"),
              let bytes = try? Data(contentsOf: url),
              hex(SHA256.hash(data: bytes)) == "7242bd3543f79c8a2097169ed594a0cd77e246ec134006a68eeca54116817ae0"
        else { return nil }
        return String(data: bytes, encoding: .utf8)
    }

    private static func hex(_ digest: SHA256.Digest) -> String {
        digest.map { String(format: "%02x", $0) }.joined()
    }

    static func verify(_ root: URL, manifest: String) -> Bool {
        let files = FileManager.default
        let lines = manifest.split(separator: "\n")
        guard !lines.isEmpty else { return false }
        do {
            for line in lines {
                let fields = line.split(separator: " ")
                guard fields.count == 3, let size = Int(fields[1]) else { return false }
                var file = root
                for component in fields[2].split(separator: "/") {
                    guard try files.attributesOfItem(atPath: file.path)[.type] as? FileAttributeType == .typeDirectory
                    else { return false }
                    file.appendPathComponent(String(component))
                }
                let attributes = try files.attributesOfItem(atPath: file.path)
                guard attributes[.type] as? FileAttributeType == .typeRegular,
                      attributes[.size] as? Int == size else { return false }
                let handle = try FileHandle(forReadingFrom: file)
                defer { try? handle.close() }
                var hash = SHA256()
                while let chunk = try handle.read(upToCount: 1 << 20), !chunk.isEmpty {
                    hash.update(data: chunk)
                }
                guard hex(hash.finalize()) == fields[0] else { return false }
            }
            return true
        } catch {
            return false
        }
    }
}
