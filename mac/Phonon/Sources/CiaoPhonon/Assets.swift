import CryptoKit
import Foundation

enum Assets {
    #if !os(iOS)
    static let model = "https://huggingface.co/gradium/phonon-31m-en/resolve/0a1604157a6c659480e779361a61f809451d0d49"
    static let voice = "https://huggingface.co/gradium/phonon-voices/resolve/da6c9ec0d47be8df5c87c730a3aa97187f3229c3/voices/dME3IWyZBvmh1n1q.safetensors"
    #endif
    static let files = [
        "config.json": "b5d0f88353638370d94035b7d73d7d6577c0554d78f8d7ecfd40490aae39ae85",
        "tokenizer.json": "691a00068fa7b989f2f3e5ae5daa2d1a5bb319f2d5360deafcfb19a8bb6e7936",
        "model.q8.gguf": "a7d9aad2cd6dc66473f24a08bc6d2939030ef4d751ef82349361fbef3272dbae",
        "voices/Toby.safetensors": "09ab315c7f4b72b4d71e66cb756184cedfb1f14d222d096e115bf95bfe7b29dc",
        "LICENSE": "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4",
    ]

    static func verified(_ url: URL, digest: String) -> Bool {
        guard let bytes = try? Data(contentsOf: url, options: .mappedIfSafe) else { return false }
        return SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined() == digest
    }

    static func directory(bundled: URL? = Bundle.main.resourceURL?.appendingPathComponent("Phonon")) async throws -> URL {
        if let bundled, files.allSatisfy({ verified(bundled.appendingPathComponent($0.key), digest: $0.value) }) {
            return bundled
        }
        #if os(iOS)
        // The iOS app ships Toby. Never contact a model host during playback.
        throw CocoaError(.fileReadCorruptFile)
        #else
        let fm = FileManager.default
        let folder = try fm.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("Ciaobot/Phonon-0a160415-Q8-Toby")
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
        #endif
    }
}

#if PROVISION
@main
enum Provision {
    static func main() async throws {
        let output = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let source = try await Assets.directory(bundled: output)
        guard source != output else { return }
        try FileManager.default.createDirectory(at: output.appendingPathComponent("voices"), withIntermediateDirectories: true)
        for (name, digest) in Assets.files {
            let destination = output.appendingPathComponent(name)
            let data = try Data(contentsOf: source.appendingPathComponent(name), options: .mappedIfSafe)
            try data.write(to: destination, options: .atomic)
            guard Assets.verified(destination, digest: digest) else { throw CocoaError(.fileReadCorruptFile) }
        }
    }
}
#endif
