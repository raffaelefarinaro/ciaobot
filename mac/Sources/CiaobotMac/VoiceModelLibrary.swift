import CryptoKit
import Foundation

@MainActor
final class VoiceModelLibrary {
    static let shared = VoiceModelLibrary(root: storage, defaults: .standard, catalog: VoiceModel.catalog,
                                          cli: VoiceModelCLI())
    private nonisolated static let storage = URL.applicationSupportDirectory
        .appendingPathComponent("Ciaobot/VoiceModels")
    private nonisolated static let key = "voiceModelSelections"
    nonisolated static let supportedLanguages = Dictionary(uniqueKeysWithValues: VoiceModel.catalog.map {
        ($0.id, $0.languages)
    })
    private let root: URL
    private let defaults: UserDefaults
    private let catalog: [VoiceModel]
    private let cli: VoiceModelCLI
    private var busy = false
    private var installed: Set<String> = [VoiceModel.bundled]

    init(root: URL, defaults: UserDefaults, catalog: [VoiceModel], cli: VoiceModelCLI) {
        self.root = root
        self.defaults = defaults
        self.catalog = catalog
        self.cli = cli
    }

    nonisolated static func globalChoice(in defaults: UserDefaults) -> String? {
        defaults.object(forKey: key) as? String
    }

    // Playback resolves the directory on its worker queue, never hashing weights on the UI thread.
    nonisolated static func selectedID(language: String, defaults: UserDefaults = .standard) -> String {
        let code = language.lowercased().prefix { $0 != "-" && $0 != "_" }
        let base = code == "nb" ? "no" : String(code)
        // A single write replaces the old dictionary only on an explicit choice or verified download.
        let preference = defaults.object(forKey: key)
        if let id = preference as? String {
            return supportedLanguages[id]?.contains(base) == true ? id : "apple"
        }
        if let id = (preference as? [String: Any])?[base] as? String,
           id == "apple" || supportedLanguages[id]?.contains(base) == true {
            return id
        }
        return base == "en" ? VoiceModel.bundled : "apple"
    }

    nonisolated static func directory(for id: String) -> URL? {
        guard id != VoiceModel.bundled else { return nil }
        return VoiceModel.catalog.first { $0.id == id }?.verifiedDirectory(in: storage)
    }

    func handle(_ request: [String: String]) async -> [String: Any] {
        let action = request["action"]
        let id = request["model"] ?? ""
        let language = request["language"] ?? ""
        let model = catalog.first { $0.id == id }
        // A page may list without a click. Never queue parallel scans of a gigabyte of weights.
        guard !busy else { return snapshot(error: "busy") }
        busy = true
        defer { busy = false }
        var error: String?
        if action == "download" || action == "remove" {
            if let model, id != VoiceModel.bundled {
                error = await Task.detached(priority: .utility) { [root, cli] in
                    action == "download" ? model.install(in: root, cli: cli) : model.remove(from: root)
                }.value
            } else {
                error = "invalid"
            }
        } else if action != "list" && action != "select" && action != "choose" {
            error = "invalid"
        }

        installed = await Task.detached(priority: .utility) { [catalog, root] in
            Set(catalog.filter { $0.id == VoiceModel.bundled || $0.verifiedDirectory(in: root) != nil }.map(\.id))
        }.value
        if error == nil && (action == "choose" || action == "download") {
            if request.count == 2 && (id == "apple" || installed.contains(id)) {
                defaults.set(id, forKey: Self.key)
            } else {
                error = "invalid"
            }
        } else if error == nil && action == "select" {
            if catalog.contains(where: { $0.languages.contains(language) }) && (id == "apple" || id == "default"
                || (installed.contains(id) && model?.languages.contains(language) == true)) {
                var updated = selections
                updated[language] = id == "default" ? nil : id
                defaults.set(updated, forKey: Self.key)
            } else {
                error = "invalid"
            }
        } else if error == nil && action == "remove" {
            if let chosen = defaults.string(forKey: Self.key) {
                if chosen == id { defaults.removeObject(forKey: Self.key) }
            } else {
                defaults.set(selections.filter { $0.value != id }, forKey: Self.key)
            }
        }
        return snapshot(error: error)
    }

    private var selections: [String: String] {
        // Older clients can still edit one language without changing the others.
        if let chosen = defaults.string(forKey: Self.key) {
            let supported = Self.supportedLanguages[chosen] ?? []
            return Set(catalog.flatMap(\.languages)).reduce(into: [:]) { map, code in
                map[code] = supported.contains(code) ? chosen : "apple"
            }
        }
        return (defaults.dictionary(forKey: Self.key) as? [String: String] ?? [:]).filter { code, value in
            catalog.contains { ($0.id == value || value == "apple") && $0.languages.contains(code) }
        }
    }

    private func snapshot(error: String?) -> [String: Any] {
        let rows: [[String: Any]] = catalog.map {
            ["id": $0.id, "languages": $0.languages, "bytes": $0.files.reduce(0) { $0 + $1.size },
             "installed": installed.contains($0.id)]
        }
        let choice = Self.globalChoice(in: defaults)
        let hasLegacy = defaults.dictionary(forKey: Self.key)?.isEmpty == false
        var response: [String: Any] = ["models": rows, "selections": selections,
            "selectedModel": choice ?? (hasLegacy ? "legacy" : VoiceModel.bundled),
            "hasGlobalChoice": choice != nil,
            "cli": error == "login" ? "login" : cli.status, "cliLocation": cli.location]
        response["error"] = error
        return response
    }

}

struct VoiceModelCLI: Sendable {
    let home: URL
    let candidates: [URL]

    init(home: URL = FileManager.default.homeDirectoryForCurrentUser, candidates: [URL]? = nil) {
        self.home = home
        self.candidates = candidates ?? [
            home.appendingPathComponent(".hf-cli/bin/hf"),
            home.appendingPathComponent(".local/bin/hf"), home.appendingPathComponent(".hf/bin/hf"),
            URL(fileURLWithPath: "/opt/homebrew/bin/hf"), URL(fileURLWithPath: "/usr/local/bin/hf"),
        ]
    }

    // Don't search PATH, execute a login shell, inherit endpoint/proxy overrides, or read a token.
    var location: String {
        guard let index = candidateIndex else { return "standalone" }
        return ["standalone", "local", "hf", "brew", "intel"][index]
    }

    private var executable: URL? {
        candidateIndex.map { candidates[$0].resolvingSymlinksInPath() }
    }

    private var candidateIndex: Int? {
        candidates.firstIndex { candidate in
            let url = candidate.resolvingSymlinksInPath()
            var info = stat()
            guard url.lastPathComponent == "hf", lstat(url.path, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
                  info.st_uid == getuid() || info.st_uid == 0, info.st_mode & 0o022 == 0,
                  info.st_size < 65536, FileManager.default.isExecutableFile(atPath: url.path),
                  let script = try? String(contentsOf: url, encoding: .utf8) else { return false }
            // Higgsfield also installs an executable named hf. Identify the Python
            // entry point without invoking unknown binaries, even for --version.
            return script.contains("from huggingface_hub.cli.hf import main")
        }
    }

    private var token: URL { home.appendingPathComponent(".cache/huggingface/token") }

    var status: String {
        guard executable != nil else { return "missing" }
        var info = stat()
        return lstat(token.path, &info) == 0 && info.st_mode & S_IFMT == S_IFREG && info.st_size > 0
            && info.st_uid == getuid() && access(token.path, R_OK) == 0 ? "ready" : "login"
    }

    fileprivate func download(_ model: VoiceModel, to stage: URL) throws -> String? {
        guard let executable else { return "missing" }
        let process = Process()
        process.executableURL = executable
        process.currentDirectoryURL = stage
        process.arguments = ["download", "gradium/\(model.id)"] + model.files.map(\.name)
            + ["--revision", model.revision, "--local-dir", stage.path]
        process.environment = [
            "HOME": home.path, "PATH": "/usr/bin:/bin", "PYTHONNOUSERSITE": "1",
            "HF_ENDPOINT": "https://huggingface.co", "HF_TOKEN_PATH": token.path,
            "HF_HOME": stage.appendingPathComponent(".hf").path, "HF_HUB_DISABLE_XET": "1",
            "HF_HUB_DISABLE_TELEMETRY": "1", "HF_HUB_DISABLE_PROGRESS_BARS": "1",
        ]
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        let pipe = Pipe()
        process.standardError = pipe
        try process.run()
        let timeout = DispatchWorkItem {
            if process.isRunning { kill(process.processIdentifier, SIGKILL) }
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + 300, execute: timeout)
        defer { timeout.cancel() }
        // Drain while running; keep only a small tail for classification, never log or return it.
        var tail = Data()
        while true {
            let chunk = pipe.fileHandleForReading.availableData
            if chunk.isEmpty { break }
            tail = (tail + chunk).suffix(8192)
        }
        process.waitUntilExit()
        if process.terminationStatus == 0 { return nil }
        let diagnostic = String(decoding: tail, as: UTF8.self).lowercased()
        if diagnostic.contains("403") || diagnostic.contains("gated") { return "access" }
        if diagnostic.contains("401") || diagnostic.contains("not logged in") { return "login" }
        return "download"
    }
}

struct VoiceModel: Sendable {
    static let bundled = "phonon-31m-en"
    let id: String
    let languages: [String]
    let revision: String
    let files: [Asset]

    struct Asset: Sendable {
        let name: String
        let size: Int
        let digest: String

        init(_ name: String, _ size: Int, _ digest: String) {
            self.name = name
            self.size = size
            self.digest = digest
        }

        func verified(in folder: URL) -> Bool {
            let fd = open(folder.appendingPathComponent(name).path, O_RDONLY | O_NOFOLLOW_ANY | O_NONBLOCK)
            guard fd >= 0 else { return false }
            let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
            var info = stat()
            guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1,
                  info.st_size == size, let bytes = try? handle.read(upToCount: size + 1),
                  bytes.count == size else { return false }
            // Hub LFS objects use SHA-256. Ordinary Git blob IDs include a type/length header.
            let hash = digest.count == 64 ? Array(SHA256.hash(data: bytes))
                : Array(Insecure.SHA1.hash(data: Data("blob \(size)\0".utf8) + bytes))
            return hash.map { String(format: "%02x", $0) }.joined() == digest
        }
    }

    private func ownedDirectory(_ folder: URL) -> Bool {
        let fd = open(folder.path, O_DIRECTORY | O_RDONLY | O_NOFOLLOW_ANY)
        guard fd >= 0 else { return false }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_uid == getuid(),
              let entries = try? FileManager.default.contentsOfDirectory(atPath: folder.path),
              Set(entries) == Set(files.map(\.name)) else { return false }
        return files.allSatisfy {
            fstatat(fd, $0.name, &info, AT_SYMLINK_NOFOLLOW) == 0 && info.st_mode & S_IFMT == S_IFREG
        }
    }

    fileprivate func verifiedDirectory(in root: URL) -> URL? {
        let folder = root.appendingPathComponent(id)
        guard ownedDirectory(folder), files.allSatisfy({ $0.verified(in: folder) }) else { return nil }
        return folder
    }

    fileprivate func remove(from root: URL) -> String? {
        let folder = root.appendingPathComponent(id)
        guard ownedDirectory(folder) else { return "remove" }
        let fd = open(folder.path, O_DIRECTORY | O_RDONLY | O_NOFOLLOW_ANY)
        guard fd >= 0 else { return "remove" }
        defer { close(fd) }
        // Never recursively delete an entry that has been replaced with a directory.
        for file in files {
            if unlinkat(fd, file.name, 0) != 0 { return "remove" }
        }
        return rmdir(folder.path) == 0 ? nil : "remove"
    }

    fileprivate func install(in root: URL, cli: VoiceModelCLI) -> String? {
        if verifiedDirectory(in: root) != nil { return nil }
        let state = cli.status
        guard state == "ready" else { return state }
        let fm = FileManager.default
        let stage = root.appendingPathComponent(".download-\(UUID().uuidString)")
        let clean = stage.appendingPathComponent("verified")
        let destination = root.appendingPathComponent(id)
        do {
            let permissions: [FileAttributeKey: Any] = [.posixPermissions: 0o700]
            try fm.createDirectory(at: root, withIntermediateDirectories: true, attributes: permissions)
            let fd = open(root.path, O_DIRECTORY | O_RDONLY | O_NOFOLLOW_ANY)
            guard fd >= 0 else { return "verify" }
            defer { close(fd) }
            try fm.createDirectory(at: stage, withIntermediateDirectories: false, attributes: permissions)
            defer { try? fm.removeItem(at: stage) }
            if let error = try cli.download(self, to: stage) { return error }
            try fm.createDirectory(at: clean, withIntermediateDirectories: false, attributes: permissions)
            for file in files {
                guard file.verified(in: stage) else { return "verify" }
                try fm.moveItem(at: stage.appendingPathComponent(file.name), to: clean.appendingPathComponent(file.name))
            }
            // Publish only the pinned assets, never the CLI's temporary files or cache.
            let flags = ownedDirectory(destination) ? RENAME_SWAP : RENAME_EXCL
            guard renameatx_np(AT_FDCWD, clean.path, fd, id, UInt32(flags)) == 0 else { return "verify" }
            return nil
        } catch {
            return "download"
        }
    }
}

extension VoiceModel {
    // Generated from huggingface.co/api/models/gradium/<id>?blobs=true: sha, cardData.language,
    // siblings[].{size, lfs.sha256 or blobId}. The bundled Toby voice comes from Assets.swift.
    static let catalog: [VoiceModel] = [
        .init(id: "phonon-31m-en", languages: ["en"],
              revision: "0a1604157a6c659480e779361a61f809451d0d49", files: [
            .init("config.json", 4634, "11cfeb2513febe31358a8ff942093e0b2c28710a"),
            .init("tokenizer.json", 277967, "70d39980cb2154bd364dbed8424b1343923a03e2"),
            .init("model.q8.gguf", 64512352, "a7d9aad2cd6dc66473f24a08bc6d2939030ef4d751ef82349361fbef3272dbae"),
            .init("LICENSE", 11357, "261eeb9e9f8b2b4b0d119366dda99c6fd7d35c64"),
            .init("voices/Toby.safetensors", 256136, "09ab315c7f4b72b4d71e66cb756184cedfb1f14d222d096e115bf95bfe7b29dc"),
        ]),
        .init(id: "phonon-4.5m-en-9voices", languages: ["en"],
              revision: "36894c6cb669fb9ee6cd6c733a019f0263dd7962", files: [
            .init("config.json", 2723, "e12e5174dd19900fbbf22446e57fd6cfad7724e8"),
            .init("tokenizer.json", 277967, "70d39980cb2154bd364dbed8424b1343923a03e2"),
            .init("model.q8.gguf", 11505152, "655374cc3af17bd2f1e1e49960ae68900ed7dc146114ca2674ca84b1f6ee505c"),
        ]),
        .init(id: "phonon-6.8m-en", languages: ["en"],
              revision: "eaeeb489e98d5e6f22cff7cfd5c6d47ca3589b7f", files: [
            .init("config.json", 4314, "afb08850c7f07554c2f90ce6c40b00891d193c5c"),
            .init("tokenizer.json", 275519, "d7b767c0524c9d18622e04e5c860917e74d3dbaf"),
            .init("model.q8.gguf", 14625440, "7cb8106a65d662086a93111cc144b01daee5d264626bb481aa788f699f370183"),
            .init("default-voice.safetensors", 256136, "97c7f8c253413574406ab80dd23f49c3ebb2517163b00a9bf86b9c4cf43e7e23"),
        ]),
        .init(id: "phonon-13.3m-en", languages: ["en"],
              revision: "69ad221909af44d07c33103d381fa853b632d3d7", files: [
            .init("config.json", 4342, "d0c48f0aa2af1b483a26f0f00528fd0b2e51c2ea"),
            .init("tokenizer.json", 275519, "d7b767c0524c9d18622e04e5c860917e74d3dbaf"),
            .init("model.q8.gguf", 22149792, "76451f2ac8c4657c77ecb6001ac8679e36fb1c3b443081edda525a59c9be0923"),
            .init("default-voice.safetensors", 256136, "6b3da6e2d796a20c51af892c482bd6509fb88267a221aff83c870843dee2a123"),
        ]),
        .init(id: "phonon-40m-multilingual", languages: ["en", "fr", "de", "es", "pt"],
              revision: "6cd789ef4d045ecaaf164e8c49483f90f7346c48", files: [
            .init("config.json", 4674, "5ddd955511e851a1f8c744ac23b69eb6000565d5"),
            .init("tokenizer.json", 277749, "e2d7bebf27916234f26883ad8e55c5219d0ae148"),
            .init("model.q8.gguf", 74553568, "96fa067813244e0c6c5997b98ec2596b65ec8574b14916b48e97db056ff97e27"),
            .init("default-voice.safetensors", 256136, "dc537478eaadc1a5257fcda2e3501ab81e14c111a5d95a5838f350db2afd0f1a"),
        ]),
        .init(id: "phonon-40m-ar", languages: ["ar"],
              revision: "ca178996b704fe683460e475b7bdc4e409381382", files: [
            .init("config.json", 4241, "36ab08c3e46e4732980dece8ad40c074f3fff0fc"),
            .init("tokenizer.json", 285221, "82f0682f7cfa594660d7fd86ca9c635b05f2b572"),
            .init("model.q8.gguf", 74553568, "116cf5247d91a9183950552a6f82ecfcbbec6ee1d2b10c4afce3bc9cfaa91385"),
            .init("default-voice.safetensors", 256136, "5e7ab363c3cc115106192eaa89e54e4f4be3a9d2e3f74036d8e7edf8cf50e452"),
        ]),
        .init(id: "phonon-40m-de", languages: ["de"],
              revision: "f373084f66f8921049f28700559cf54039e6ef31", files: [
            .init("config.json", 4241, "49789ddfb7be95a4a022d75ce4955ef63b43c304"),
            .init("tokenizer.json", 278111, "72c0dcacaa598164a35a3d5b9918865342dbb955"),
            .init("model.q8.gguf", 74553568, "9539ea17382814d94894b419a13a4329b0a3af38f217e98c406161f9ae542bb0"),
            .init("default-voice.safetensors", 256136, "28af62a4ed8af73b560dd5f78f48045969a74306f2d85aedcb4c820025f74870"),
        ]),
        .init(id: "phonon-40m-en", languages: ["en"],
              revision: "7f272ab628805f627d4551034d9b7be3555723e9", files: [
            .init("config.json", 4634, "f6852aa041b306de1f34bbe6dc38f17073cc332e"),
            .init("tokenizer.json", 277967, "70d39980cb2154bd364dbed8424b1343923a03e2"),
            .init("model.q8.gguf", 74553568, "f6acc8f43cb296be31341b4428a6f01b6402659cd0039b624c4aea224936cf95"),
            .init("default-voice.safetensors", 256136, "0de1098d1051686a138d068e83ff09deb5053328bc74ec9541a1fdb90bfc24da"),
        ]),
        .init(id: "phonon-40m-es", languages: ["es"],
              revision: "10ebf088aa5f45982b1c418ecba239e6198efa40", files: [
            .init("config.json", 4634, "eb971fe8e5150119e927209dcbba5a7124f58a68"),
            .init("tokenizer.json", 278837, "731a051ef2b816bf148443f6f18056fecbdafad7"),
            .init("model.q8.gguf", 74553568, "b90d5897e5e663c56a8975a8b2d6f7db557b9bad59ad82a82361ac56614c2a5c"),
            .init("default-voice.safetensors", 256136, "be8c5f329070f40c39007bea13cee9503fe71599704cfe55c67d6eb51f5e6eb2"),
        ]),
        .init(id: "phonon-40m-fi", languages: ["fi"],
              revision: "a824fb0974ccd069372022d154ce69c21835717c", files: [
            .init("config.json", 4241, "0953713e824f0035c5047ec8444be5957e0a7535"),
            .init("tokenizer.json", 278854, "418778c6981f2392fc1acab3e875fc4b43315643"),
            .init("model.q8.gguf", 74553568, "e1741457d1f6173e252e1791c7bab97031d72801e4805cf499faea1c1a7f898a"),
            .init("default-voice.safetensors", 256136, "614ce7d89f700ac80e0f218f99d02ddaf4adc88781e5783f5ee038b61d169e6c"),
        ]),
        .init(id: "phonon-40m-fr", languages: ["fr"],
              revision: "313e09abe39ebe470160d58b6e9adfd59a0f3e6a", files: [
            .init("config.json", 4241, "1dea1b999c441ebfdbf2f88a0f655636daabb09e"),
            .init("tokenizer.json", 277749, "e2d7bebf27916234f26883ad8e55c5219d0ae148"),
            .init("model.q8.gguf", 74553568, "5582f05aae9bd8fffcdf19782e5ca4c14a9c15c2233d9be6bd98e656762f5c97"),
            .init("default-voice.safetensors", 256136, "a8c97074fdb4044fc8da2873bdccd8b2a64beeedab859d241d5fc11c0c400aad"),
        ]),
        .init(id: "phonon-40m-hi", languages: ["hi"],
              revision: "bca09534eb973fcacf087f67cab8e8400eba7451", files: [
            .init("config.json", 4241, "a9152e8298e57ebc3a00973d1424aff0b5e74699"),
            .init("tokenizer.json", 295103, "0fed58be9ddb3c1b430d6d0d9dd1f8bca6bc982f"),
            .init("model.q8.gguf", 74553568, "8c4f4ebd57b30003033bfb8734de8fbdb293594440148d8e5136a20e8ffb2baa"),
            .init("default-voice.safetensors", 256136, "af8452079ab3e69f60509e8d7467129c7a883abff54fdea822f1811880e07b80"),
        ]),
        .init(id: "phonon-40m-it", languages: ["it"],
              revision: "8dee8696bdeb7e7df54792e656e9ae7c00ad1ea9", files: [
            .init("config.json", 4241, "5a1a85eea733a54eb08159b64bdd7a71ef3be6ea"),
            .init("tokenizer.json", 278330, "645f1937d2ebdf488f86a52eb7b2816b32025aab"),
            .init("model.q8.gguf", 74553568, "1d20a3c3d5443f2aa8f0cd60a1f02d9ed8f52f37ee09d0d0e969139718937dcb"),
            .init("default-voice.safetensors", 256136, "008eb371f8ffba5d539f86bc8d802f0edc285f8b61be6d8d7cb0a585346bb107"),
        ]),
        .init(id: "phonon-40m-ja", languages: ["ja"],
              revision: "3836dd92b398740fa098b4f1339adb057fa64a4a", files: [
            .init("config.json", 4241, "b160fd49b31d753bd89ecb40f422b025197187d0"),
            .init("tokenizer.json", 274199, "62325a1d11dc01a66feab5352bc1f96573662f2c"),
            .init("model.q8.gguf", 74553568, "c791ed85beb759c55c408d9669c0539a2db44ba8238edbbe1c2d5ecc5dee9a6a"),
            .init("default-voice.safetensors", 256136, "d78325a8091467452e3fa10c0e645e4aa555ebbb524c5a0932fb466a9358e977"),
        ]),
        .init(id: "phonon-40m-ko", languages: ["ko"],
              revision: "465cbb073b089036a411a2b4884be569ef59cc3d", files: [
            .init("config.json", 4241, "b71ec4ed93696461d3f1c9453d821cc1a8a5ff5f"),
            .init("tokenizer.json", 276637, "d7b7e3bd0471f444612e18b0d137d0fa62b8b836"),
            .init("model.q8.gguf", 74553568, "d873673cb6e17503d4f64e4ce42454075b8ff661954233c397894f0e976d6151"),
            .init("default-voice.safetensors", 256136, "4a76e3455ff366269fa6f9ea7ba0863f1da29bee12cfc2db7b639d3ebeef6736"),
        ]),
        .init(id: "phonon-40m-nl", languages: ["nl"],
              revision: "327dae12de9b8e6669f9a78ef0df08f13dc55b1d", files: [
            .init("config.json", 4241, "c6fe0318dc732f7c255b2b95437d68fdedf85e15"),
            .init("tokenizer.json", 277918, "1dfdf63675f2b4e23db823fb59efa55838bf4706"),
            .init("model.q8.gguf", 74553568, "3174501e34eaf3445b1faa953c65b93deb5b9d00c9939ac01c59c87efca21d3a"),
            .init("default-voice.safetensors", 256136, "5ee0a158f794a2046a64d40e32ba8cbc43f28f18a8407583f4905d2564599c30"),
        ]),
        .init(id: "phonon-40m-no", languages: ["no"],
              revision: "af20d77ddb926d808a064c09ad560b8dd493f4e5", files: [
            .init("config.json", 4240, "2606cd2f5bf5a84c1fc4b560d8ed930372d0a8e7"),
            .init("tokenizer.json", 278225, "8c25d6c62bbf7872176f08e8e05e7298509e7863"),
            .init("model.q8.gguf", 74553568, "ad52a1c6327d5d4e35e26f0c583360877a973b9521ccdea5eb10871fb23e2282"),
            .init("default-voice.safetensors", 256136, "6251b70a74add25e6259b39d6976696df5665f29428f01c2363f120e01be6fcd"),
        ]),
        .init(id: "phonon-40m-pl", languages: ["pl"],
              revision: "e8c97ceb00e15e1273849ed1e2114c0950409baf", files: [
            .init("config.json", 4241, "6f34c50853ec345505acd7f298801f4e1d231bd1"),
            .init("tokenizer.json", 278753, "d5b469fa4547448ed34fb8577c9bb3061959d5a1"),
            .init("model.q8.gguf", 74553568, "6a074e442fd108a0c2bcb02d3b4aab6c7f7dd18bba2efa7f537a6c3d21de6e1d"),
            .init("default-voice.safetensors", 256136, "a9e4d879b4b0c603526e1ab1cf7505203bf686622e63f84db2584c8ad5bab1d2"),
        ]),
        .init(id: "phonon-40m-pt", languages: ["pt"],
              revision: "ad0847cbc01113a323a027963e1ee5fe9bc1b2d6", files: [
            .init("config.json", 4634, "b45c9e49061f36c362e69aaf94fbd3be8bc5e63c"),
            .init("tokenizer.json", 279034, "d24831c796c012ecb6f013e0d4d5292b23c20d40"),
            .init("model.q8.gguf", 74553568, "e1ab3d6a1a6835ab73ac1fc1b326c9a8238292c101d2050296413ab30dba7681"),
            .init("default-voice.safetensors", 256136, "842930df459e1d636cdd3414cd60ab2631ebfdff29460a922415e506b1cc5ed1"),
        ]),
        .init(id: "phonon-40m-sv", languages: ["sv"],
              revision: "0aa0272c5c36c98f82abe4c7019a76b5cd9296bd", files: [
            .init("config.json", 4241, "037299c82f8e2169754a0b4ee16058e3b4421546"),
            .init("tokenizer.json", 278374, "be0773449b095bc48bd908808cb106eeadf311ed"),
            .init("model.q8.gguf", 74553568, "f984704038ee06eed82f028cc831d92ce17b2fa5e87ae5efa48e3414e5839ab3"),
            .init("default-voice.safetensors", 256136, "6953a55b8c8572aa157cd15e53b08c0617c2ba41e1c07001f271f7f13e42e846"),
        ]),
    ]
}
