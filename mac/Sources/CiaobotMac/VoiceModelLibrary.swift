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
        if request["voice"] != nil && !VoiceModel.validVoiceChoice(request) { return snapshot(error: "invalid") }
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
            if installed.contains(id), let model, request["voice"] != nil,
               model.chooseVoice(request, directory: root.appendingPathComponent(id), defaults: defaults) {
                defaults.set(id, forKey: Self.key)
            } else if request.count == 2 && (id == "apple" || installed.contains(id)) {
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
            if let model { defaults.removeObject(forKey: model.voiceKey) }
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
        let rows = catalog.map {
            $0.row(installed: installed.contains($0.id), root: root, defaults: defaults)
        }
        let choice = Self.globalChoice(in: defaults)
        let hasLegacy = defaults.dictionary(forKey: Self.key)?.isEmpty == false
        var response: [String: Any] = ["models": rows, "selections": selections,
            "supportsVoicePicker": true,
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

extension VoiceModel {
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
