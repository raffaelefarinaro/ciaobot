import Foundation

protocol VoiceModelSource: Sendable {
    func available() async throws -> Set<String>
    func download(model: String, index: Int, size: Int64, to target: URL,
                  progress: @escaping @Sendable (Int64) -> Void) async throws
}

extension MacVoiceSource: VoiceModelSource {}

/// One selection and one writer across all paired servers. Availability belongs
/// to the requesting Mac; playback and removal never require that Mac.
@MainActor
final class IOSVoiceModelLibrary {
    static let shared = IOSVoiceModelLibrary(root: storage, defaults: .standard, catalog: VoiceModel.catalog)
    private static let key = "voiceModelSelection"
    private static let storage: URL = {
        // O_NOFOLLOW_ANY rejects /var. Resolve only the app container's system prefix.
        let home = NSHomeDirectory()
        guard let path = realpath(home, nil) else { return URL.applicationSupportDirectory.appending(path: "VoiceModels") }
        defer { free(path) }
        return URL(fileURLWithPath: String(cString: path)).appending(path: "Library/Application Support/VoiceModels")
    }()
    private let root: URL
    private let defaults: UserDefaults
    private let catalog: [VoiceModel]
    private var installed: Set<String> = [VoiceModel.bundled]
    private var busy = false

    init(root: URL, defaults: UserDefaults, catalog: [VoiceModel]) {
        self.root = root
        self.defaults = defaults
        self.catalog = catalog
    }

    func selection(language: String, output: String?) -> VoiceModel? {
        let choice = defaults.string(forKey: Self.key)
        if choice == nil && (output ?? "phonon") != "phonon" { return nil }
        return catalog.first { $0.id == (choice ?? VoiceModel.bundled) && $0.languages.contains(language) }
    }

    func directory(for model: VoiceModel) async -> URL? {
        guard model.id != VoiceModel.bundled else { return nil }
        return await Self.verify(model, in: root)
    }

    func voice(for model: VoiceModel, directory: URL?) -> String? {
        model.selectedVoice(model.voices(in: directory), defaults: defaults)
    }

    // Never show a page-supplied name in the native alert unless it belongs to
    // the installed config. The full checkpoint is verified again on approval.
    func offers(_ voice: String, for id: String) -> Bool {
        guard installed.contains(id), let model = catalog.first(where: { $0.id == id }) else { return false }
        return model.voices(in: root.appending(path: id)).contains { $0.utf8.elementsEqual(voice.utf8) }
    }

    private nonisolated static func verify(_ model: VoiceModel, in root: URL) async -> URL? {
        model.verifiedDirectory(in: root)
    }

    func snapshot(available: Set<String>, error: String? = nil) -> [String: Any] {
        let choice = defaults.string(forKey: Self.key)
        let rows: [[String: Any]] = catalog.map { model in
            var row = model.row(installed: installed.contains(model.id), root: root, defaults: defaults)
            row["available"] = available.contains(model.id)
            return row
        }
        var result: [String: Any] = ["models": rows, "macSource": true, "supportsVoicePicker": true,
                                     "selectedModel": choice ?? VoiceModel.bundled, "hasGlobalChoice": choice != nil]
        result["error"] = error
        return result
    }

    func handle(_ request: [String: String], source: VoiceModelSource, available: inout Set<String>,
                progress: @escaping @Sendable (Int64) -> Void = { _ in }) async -> [String: Any] {
        guard !busy else { return snapshot(available: available, error: "busy") }
        busy = true
        defer { busy = false }
        let id = request["model"] ?? ""
        let model = catalog.first { $0.id == id }
        if request["voice"] != nil && !VoiceModel.validVoiceChoice(request) {
            return snapshot(available: available, error: "invalid")
        }
        var error: String?
        switch request["action"] {
        case "list":
            available = []
            do { available = try await source.available() } catch _ { error = "source" }
            var verified: Set<String> = [VoiceModel.bundled]
            for item in catalog where item.id != VoiceModel.bundled {
                if await directory(for: item) != nil { verified.insert(item.id) }
            }
            if !Task.isCancelled { installed = verified }
        case "choose":
            if id == "apple" || id == VoiceModel.bundled {
                defaults.set(id, forKey: Self.key)
            } else if let model, !Task.isCancelled {
                let folder = await directory(for: model)
                guard !Task.isCancelled else { break }
                guard let folder else {
                    installed.remove(id)
                    error = "invalid"
                    break
                }
                installed.insert(id)
                if request["voice"] == nil || model.chooseVoice(request, directory: folder, defaults: defaults) {
                    defaults.set(id, forKey: Self.key)
                } else { error = "invalid" }
            } else { error = "invalid" }
        case "download":
            if let model, id != VoiceModel.bundled {
                do {
                    available = try await source.available()
                    if available.contains(id) {
                        error = await Self.install(model, in: root, from: source, progress: progress)
                        if error == nil {
                            installed.insert(id)
                            defaults.set(id, forKey: Self.key)
                        }
                    } else { error = "source" }
                } catch _ {
                    available = []
                    error = "source"
                }
            } else { error = "invalid" }
        case "remove":
            if let model, id != VoiceModel.bundled {
                error = model.remove(from: root)
                if error == nil {
                    installed.remove(id)
                    defaults.removeObject(forKey: model.voiceKey)
                    if defaults.string(forKey: Self.key) == id { defaults.removeObject(forKey: Self.key) }
                }
            } else { error = "invalid" }
        default: error = "invalid"
        }
        return snapshot(available: available, error: Task.isCancelled ? "cancelled" : error)
    }

    private nonisolated static func install(_ model: VoiceModel, in root: URL, from source: VoiceModelSource,
                                            progress: @escaping @Sendable (Int64) -> Void) async -> String? {
        let fm = FileManager.default
        let stage = root.appending(path: ".download-\(UUID().uuidString)")
        let folder = stage.appending(path: model.id)
        let destination = root.appending(path: model.id)
        do {
            try Task.checkCancellation()
            try fm.createDirectory(at: root, withIntermediateDirectories: true)
            let fd = open(root.path, O_DIRECTORY | O_RDONLY | O_NOFOLLOW_ANY)
            guard fd >= 0 else { return "verify" }
            defer { close(fd) }
            var excluded = URLResourceValues()
            excluded.isExcludedFromBackup = true
            var parent = root
            try parent.setResourceValues(excluded)
            try fm.createDirectory(at: stage, withIntermediateDirectories: false)
            defer { try? fm.removeItem(at: stage) }
            try fm.createDirectory(at: folder, withIntermediateDirectories: false)
            var completed: Int64 = 0
            for (index, file) in model.files.enumerated() {
                try Task.checkCancellation()
                let target = folder.appending(path: file.name)
                try await source.download(model: model.id, index: index, size: Int64(file.size), to: target) {
                    [completed] bytes in progress(completed + bytes)
                }
                completed += Int64(file.size)
            }
            guard var verified = model.verifiedDirectory(in: stage) else { return "verify" }
            try verified.setResourceValues(excluded)
            let flags = model.ownedDirectory(destination) ? RENAME_SWAP : RENAME_EXCL
            try Task.checkCancellation()
            guard renameatx_np(AT_FDCWD, folder.path, fd, model.id, UInt32(flags)) == 0 else { return "verify" }
            return nil
        } catch is CancellationError { return "cancelled" }
        catch { return "download" }
    }
}
