import CryptoKit
import Foundation

enum FluidSpeechAssets {
    enum Engine: String { case apple, fluid, nano }

    /// The optional models. Each is installed, selected and removed on its own.
    enum Model: String, CaseIterable, Sendable {
        case fluid = "fluid-speech-pro"
        case nano = "cohere-nano"

        var engine: Engine { self == .fluid ? .fluid : .nano }
        var name: String { self == .fluid ? "Fluid Speech Pro" : "Cohere Nano" }
        var megabytes: String { self == .fluid ? "652" : "532" }
        fileprivate var resource: String { self == .fluid ? "fluid-speech" : "cohere-nano" }
        /// SHA-256 of the bundled manifest.
        fileprivate var pin: String {
            self == .fluid ? "7242bd3543f79c8a2097169ed594a0cd77e246ec134006a68eeca54116817ae0"
                : "8ab676284acc02f059e78a3a62edebc4b8313f32725503d1850d51f39e32cf22"
        }
        /// Below Application Support/Ciaobot. The engine serves the same folders (routes_voice_models.py).
        fileprivate var folder: (parent: String, name: String) {
            self == .fluid ? ("FluidSpeechPro", "fluid-speech-pro-coreml")
                : ("CohereNano", "cohere-transcribe-2.0-nano-coreml-8bit")
        }
        #if !os(iOS)
        fileprivate var base: URL {
            URL(string: self == .fluid
                ? "https://huggingface.co/FluidVoice-Labs/fluid-speech-pro-coreml/resolve/3b9d38a93d606f84011e5a0a669b7ea146375a22"
                : "https://huggingface.co/FluidVoice-Labs/cohere-transcribe-2.0-nano-coreml-8bit/resolve/50e66994fb31ee6d32d3945ccde0690ecbdcb14f")!
        }
        #endif
    }

    private static let stores = Dictionary(uniqueKeysWithValues: Model.allCases.map { model in
        (model, Store(
            support: FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first,
            manifest: manifest(model), defaults: .standard, model: model))
    })
    private static func store(_ model: Model) -> Store { stores[model]! }

    // Read the choice without constructing a store (manifest I/O and verification).
    static var selected: Model? {
        let engine = Store.preference(in: .standard)
        return Model.allCases.first { $0.engine == engine }
    }
    @MainActor static func select(_ model: Model?) -> Bool {
        if let model { return store(model).select(model.engine) }
        return Model.allCases.contains { store($0).select(.apple) }
    }
    static func installedURL(_ model: Model) -> URL? { store(model).installedURL }
    static func generation(_ model: Model) -> Int { store(model).generation }
    @MainActor static func status(_ model: Model) -> [String: Any] { store(model).status }
    /// The chosen engine, or Apple while the chosen model cannot be used.
    @MainActor static var engine: String {
        selected.flatMap { status($0)["engine"] as? String } ?? Engine.apple.rawValue
    }
    #if os(iOS)
    @MainActor static func download(_ model: Model, from source: MacVoiceSource) {
        guard let manifest = manifest(model), let entries = try? Entry.parse(manifest) else { return }
        store(model).download(owner: source.server.id, onInstalled: {
            FluidSpeech.invalidate()
            FluidSpeech.prewarm()
        }, using: { entry, target, progress in
            guard let index = entries.firstIndex(where: { $0.name == entry.name }) else {
                throw CocoaError(.fileReadCorruptFile)
            }
            try await source.download(model: model.rawValue, index: index, size: entry.size,
                                      to: target, progress: progress)
        })
    }
    @MainActor static func cancellationToken(_ model: Model, for server: UUID) -> UUID? {
        store(model).cancellationToken(for: server)
    }
    @MainActor static func cancel(_ model: Model, owner: UUID, token: UUID) {
        store(model).cancel(owner: owner, token: token)
    }
    #else
    @MainActor static func download(_ model: Model) {
        store(model).download(onInstalled: {
            FluidSpeech.invalidate()
            FluidSpeech.prewarm()
        })
    }
    @MainActor static func cancel(_ model: Model) { store(model).cancel() }
    #endif
    @MainActor static func remove(_ model: Model) { store(model).remove() }

    static func manifest(_ model: Model) -> String? {
        #if os(iOS)
        let resource = Bundle.main.url(forResource: model.resource, withExtension: "sha256")
        #else
        let resource = AppAssets.imageURL(named: model.resource, fileExtension: "sha256")
        #endif
        guard let url = resource, let bytes = try? Data(contentsOf: url),
              hex(SHA256.hash(data: bytes)) == model.pin
        else { return nil }
        return String(data: bytes, encoding: .utf8)
    }

    private static func hex(_ digest: SHA256.Digest) -> String {
        digest.map { String(format: "%02x", $0) }.joined()
    }

    struct Entry: Sendable {
        let name: String
        let size: Int64
        let digest: String

        static func parse(_ text: String) throws -> [Entry] {
            var names = Set<String>()
            var total: Int64 = 0
            let entries = try text.split(separator: "\n").map { line in
                let fields = line.split(separator: " ")
                guard fields.count == 3, fields[0].count == 64, fields[0].allSatisfy(\.isHexDigit),
                      let size = Int64(fields[1]), size > 0, size <= Int64.max - total,
                      fields[2].split(separator: "/", omittingEmptySubsequences: false).allSatisfy({
                          !$0.isEmpty && $0 != "." && $0 != ".." && $0.allSatisfy {
                              $0.isASCII && ($0.isLetter || $0.isNumber || "._-".contains($0))
                          }
                      }), names.insert(fields[2].lowercased()).inserted
                else { throw CocoaError(.fileReadCorruptFile) }
                total += size
                return Entry(name: String(fields[2]), size: size, digest: String(fields[0]))
            }
            guard !entries.isEmpty else { throw CocoaError(.fileReadCorruptFile) }
            return entries
        }

        struct Stamp: Equatable {
            let inode: ino_t
            let seconds: Int
            let nanoseconds: Int
        }

        func stamp(in root: URL) throws -> Stamp {
            var file = root
            for component in name.split(separator: "/") {
                var info = stat()
                guard lstat(file.path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR
                else { throw CocoaError(.fileReadCorruptFile) }
                file.appendPathComponent(String(component))
            }
            var info = stat()
            guard lstat(file.path, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
                  info.st_size == size else { throw CocoaError(.fileReadCorruptFile) }
            return Stamp(inode: info.st_ino, seconds: info.st_ctimespec.tv_sec,
                         nanoseconds: info.st_ctimespec.tv_nsec)
        }

        func verify(in root: URL) throws -> Stamp {
            let original = try stamp(in: root)
            let handle = try FileHandle(forReadingFrom: root.appendingPathComponent(name))
            defer { try? handle.close() }
            var hash = SHA256()
            // Each read is autoreleased. Without a pool the 613 MB encoder
            // stays in memory until the whole file has been hashed.
            while try autoreleasepool(invoking: {
                guard let chunk = try handle.read(upToCount: 1 << 20), !chunk.isEmpty else { return false }
                hash.update(data: chunk)
                return true
            }) { try Task.checkCancellation() }
            guard hex(hash.finalize()) == digest, try stamp(in: root) == original
            else { throw CocoaError(.fileReadCorruptFile) }
            return original
        }
    }

    static func verify(_ root: URL, manifest: String) -> Bool {
        do {
            for entry in try Entry.parse(manifest) { _ = try entry.verify(in: root) }
            return true
        } catch { return false }
    }

    private static func requireDirectory(_ url: URL, create: Bool = false) throws {
        let files = FileManager.default
        if create && !files.fileExists(atPath: url.path) {
            try files.createDirectory(at: url, withIntermediateDirectories: false)
        }
        guard try files.attributesOfItem(atPath: url.path)[.type] as? FileAttributeType == .typeDirectory
        else { throw CocoaError(.fileReadInvalidFileName) }
    }

    private static func excludeFromBackup(_ url: URL) throws {
        var directory = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try directory.setResourceValues(values)
    }

    typealias Fetch = @Sendable (Entry, URL, @escaping @Sendable (Int64) -> Void) async throws -> Void

    /// One writer at a time. The lock protects the published state and task;
    /// verification and network I/O always run outside it, off the main thread.
    final class Store: @unchecked Sendable {
        private enum State: String { case checking, absent, downloading, installed, error, removing }
        private let lock = NSLock()
        private let ready = DispatchGroup()
        private let support: URL?
        private let entries: [Entry]?
        private let fetch: Fetch
        private let defaults: UserDefaults
        private let model: Model
        private static let engineKey = "dictationEngine"
        private var state: State = .checking
        private var progress = 0.0
        private var version = 0
        private var stamps: [Entry.Stamp] = []
        private var operation: Task<Void, Never>?
        // An installed copy whose stamps moved, until its contents are checked again.
        private var rechecking = false

        init(support: URL?, manifest: String?, defaults: UserDefaults, model: Model = .fluid,
             fetch: Fetch? = nil) {
            self.support = support
            self.defaults = defaults
            self.model = model
            entries = manifest.flatMap { try? Entry.parse($0) }
            self.fetch = fetch ?? { try await transfer(model, $0, $1, $2) }
            ready.enter()
            DispatchQueue.global(qos: .utility).async { [self] in
                defer { ready.leave() }
                do {
                    guard let entries else { throw CocoaError(.fileReadCorruptFile) }
                    let root = try destination()
                    let parent = root.deletingLastPathComponent()
                    if let writer = try? lockDirectory(parent) {
                        defer { close(writer) }
                        reclaimStages(in: parent)
                    }
                    try requireDirectory(root)
                    let verified = try entries.map { try $0.verify(in: root) }
                    try excludeFromBackup(root)
                    finish(.installed, stamps: verified)
                } catch CocoaError.fileReadNoSuchFile {
                    finish(.absent)
                } catch { finish(.error) }
            }
        }

        private func destination(create: Bool = false) throws -> URL {
            guard let support else { throw CocoaError(.fileReadUnknown) }
            let app = support.appendingPathComponent("Ciaobot")
            let parent = app.appendingPathComponent(model.folder.parent)
            if create { try FileManager.default.createDirectory(at: support, withIntermediateDirectories: true) }
            try requireDirectory(app, create: create)
            try requireDirectory(parent, create: create)
            return parent.appendingPathComponent(model.folder.name)
        }

        // The parent lock covers stage creation through publication, including
        // the window before a new stage can be locked. A crash releases both.
        private func lockDirectory(_ url: URL) throws -> Int32 {
            let fd = open(url.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
            guard fd >= 0 else { throw CocoaError(.fileReadUnknown) }
            guard flock(fd, LOCK_EX | LOCK_NB) == 0 else {
                close(fd)
                throw CocoaError(.fileWriteUnknown)
            }
            return fd
        }

        // A damaged model may have missing or truncated files. Never assume
        // that a matching directory name alone gives us ownership of its tree.
        private func containsOnlyModelFiles(_ root: URL, prefix: String = "") -> Bool {
            guard let entries, (try? requireDirectory(root)) != nil,
                  let names = try? FileManager.default.contentsOfDirectory(atPath: root.path)
            else { return false }
            return names.allSatisfy { name in
                let path = prefix + name
                let child = root.appendingPathComponent(name, isDirectory: false)
                var info = stat()
                guard lstat(child.path, &info) == 0 else { return false }
                switch info.st_mode & S_IFMT {
                case S_IFREG: return entries.contains { $0.name == path }
                case S_IFDIR:
                    return entries.contains { $0.name.hasPrefix(path + "/") }
                        && containsOnlyModelFiles(child, prefix: path + "/")
                default: return false
                }
            }
        }

        private func reclaimStages(in parent: URL) {
            let files = FileManager.default
            let prefix = ".download-"
            guard let names = try? files.contentsOfDirectory(atPath: parent.path) else { return }
            for name in names where name.hasPrefix(prefix) {
                let suffix = String(name.dropFirst(prefix.count))
                guard suffix.utf8.count == 36, UUID(uuidString: suffix) != nil else { continue }
                let stage = parent.appendingPathComponent(name, isDirectory: false)
                guard let fd = try? lockDirectory(stage) else { continue }
                defer { close(fd) }
                if containsOnlyModelFiles(stage) { try? files.removeItem(at: stage) }
            }
        }

        // Invalidate a warmed recognizer if a local model is removed or
        // changed externally, without hashing hundreds of MB on every use.
        private func currentURL() -> URL? {
            guard state == .installed, let entries else { return nil }
            guard let root = try? destination(),
                  let current = try? entries.map({ try $0.stamp(in: root) }) else {
                state = .error
                version += 1
                progress = 0
                return nil
            }
            if current == stamps { return root }
            // The system can touch a file's metadata without changing it. Only
            // the contents decide whether the model needs another download.
            state = .checking
            rechecking = true
            ready.enter()
            DispatchQueue.global(qos: .userInitiated).async { [self] in
                defer { ready.leave() }
                do { finish(.installed, stamps: try entries.map { try $0.verify(in: root) }) }
                catch { finish(.error) }
            }
            return nil
        }

        var generation: Int { lock.withLock { _ = currentURL(); return version } }

        var installedURL: URL? {
            if Thread.isMainThread { return lock.withLock { currentURL() } }
            ready.wait()
            let (url, pending) = lock.withLock { (currentURL(), rechecking) }
            guard pending else { return url }
            // This read started a check of the contents. Wait for its answer once.
            ready.wait()
            return lock.withLock { currentURL() }
        }

        // Before the picker, every verified installation opted into Fluid.
        var preference: Engine { Self.preference(in: defaults) }

        static func preference(in defaults: UserDefaults) -> Engine {
            guard let value = defaults.string(forKey: engineKey) else { return .fluid }
            return Engine(rawValue: value) ?? .apple
        }

        func select(_ engine: Engine) -> Bool {
            lock.withLock {
                guard currentURL() != nil else { return false }
                defaults.set(engine.rawValue, forKey: Self.engineKey)
                return true
            }
        }

        var status: [String: Any] {
            lock.withLock {
                let engine: Engine = currentURL() == nil && !rechecking ? .apple : preference
                var result: [String: Any] = ["state": state.rawValue, "progress": progress,
                                             "engine": engine.rawValue]
                if state == .error {
                    result["canRemove"] = (try? destination()).map { containsOnlyModelFiles($0) } ?? false
                }
                return result
            }
        }

        private var transferOwner: UUID?
        private var transferToken: UUID?

        func cancellationToken(for server: UUID) -> UUID? {
            lock.withLock { state == .downloading && transferOwner == server ? transferToken : nil }
        }

        private func finish(_ result: State, stamps: [Entry.Stamp] = []) {
            lock.withLock {
                transferOwner = nil
                transferToken = nil
                self.stamps = stamps
                if state == .downloading && result == .installed {
                    defaults.set(model.engine.rawValue, forKey: Self.engineKey)
                } else if state == .removing && result == .absent && preference == model.engine {
                    defaults.set(Engine.apple.rawValue, forKey: Self.engineKey)
                }
                // Unchanged contents keep a warmed recognizer; damaged ones retire it.
                if rechecking ? result == .error
                    : result == .installed || (state == .removing && result == .absent) { version += 1 }
                rechecking = false
                state = result
                progress = result == .installed ? 1 : 0
                operation = nil
            }
        }

        @discardableResult
        func download(owner: UUID? = nil, onInstalled: @escaping @MainActor @Sendable () -> Void = {},
                      using override: Fetch? = nil) -> Task<Void, Never>? {
            lock.withLock {
                guard state == .absent || state == .error else { return nil }
                let previous = state
                state = .downloading
                transferOwner = owner
                transferToken = owner.map { _ in UUID() }
                let task = Task.detached(priority: .utility) { [self] in
                    do {
                        let verified = try await install(fetch: override ?? fetch)
                        await MainActor.run {
                            finish(.installed, stamps: verified)
                            onInstalled()
                        }
                    } catch { finish(Task.isCancelled ? previous : .error) }
                }
                operation = task
                return task
            }
        }

        func cancel(owner: UUID? = nil, token: UUID? = nil) {
            let task = lock.withLock {
                state == .downloading && owner == transferOwner && token == transferToken ? operation : nil
            }
            task?.cancel()
        }

        @discardableResult
        func remove() -> Task<Void, Never>? {
            lock.withLock {
                guard state == .installed || state == .error else { return nil }
                state = .removing
                progress = 0
                let task = Task.detached(priority: .utility) { [self] in
                    do {
                        let root = try destination()
                        let writer = try lockDirectory(root.deletingLastPathComponent())
                        defer { close(writer) }
                        guard containsOnlyModelFiles(root) else { throw CocoaError(.fileWriteNoPermission) }
                        try FileManager.default.removeItem(at: root)
                        finish(.absent)
                    } catch CocoaError.fileReadNoSuchFile {
                        finish(.absent)
                    } catch { finish(.error) }
                }
                operation = task
                return task
            }
        }

        private func install(fetch: Fetch) async throws -> [Entry.Stamp] {
            guard let entries else { throw CocoaError(.fileReadCorruptFile) }
            let files = FileManager.default
            let root = try destination(create: true)
            let parent = root.deletingLastPathComponent()
            let writer = try lockDirectory(parent)
            defer { close(writer) }
            reclaimStages(in: parent)
            if files.fileExists(atPath: root.path), !containsOnlyModelFiles(root) {
                throw CocoaError(.fileWriteNoPermission)
            }
            let stage = parent.appendingPathComponent(".download-\(UUID())")
            guard mkdir(stage.path, 0o700) == 0 else { throw CocoaError(.fileWriteUnknown) }
            let fd = try lockDirectory(stage)
            defer {
                if containsOnlyModelFiles(stage) { try? files.removeItem(at: stage) }
                close(fd)
            }
            try excludeFromBackup(stage)
            let total = entries.reduce(Int64.zero) { $0 + $1.size }
            var completed: Int64 = 0
            var verified: [Entry.Stamp] = []
            for entry in entries {
                try Task.checkCancellation()
                let target = stage.appendingPathComponent(entry.name)
                try files.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
                try await fetch(entry, target) { [self, completed] bytes in
                    lock.withLock {
                        progress = Double(completed + min(entry.size, max(0, bytes))) / Double(total)
                    }
                }
                verified.append(try entry.verify(in: stage))
                completed += entry.size
            }
            try Task.checkCancellation()
            // Swap a corrupt previous install only after every file passes.
            // The old directory then lives at `stage` and is cleaned up above.
            guard try destination() == root else { throw CocoaError(.fileWriteUnknown) }
            if files.fileExists(atPath: root.path) {
                guard containsOnlyModelFiles(root) else { throw CocoaError(.fileWriteNoPermission) }
                guard renamex_np(stage.path, root.path, UInt32(RENAME_SWAP)) == 0
                else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
            } else {
                try files.moveItem(at: stage, to: root)
            }
            return verified
        }
    }

    final class Download: NSObject, URLSessionDownloadDelegate {
        let size: Int64
        let target: URL
        let events: AsyncThrowingStream<Int64, Error>.Continuation

        init(size: Int64, target: URL, events: AsyncThrowingStream<Int64, Error>.Continuation) {
            self.size = size
            self.target = target
            self.events = events
        }

        func urlSession(_ session: URLSession, task: URLSessionTask,
                        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                        completionHandler: @escaping (URLRequest?) -> Void) {
            #if os(iOS)
            completionHandler(nil)
            #else
            completionHandler(request.url?.scheme == "https" ? request : nil)
            #endif
        }

        func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                        didWriteData bytesWritten: Int64, totalBytesWritten: Int64,
                        totalBytesExpectedToWrite: Int64) {
            if totalBytesWritten > size || totalBytesExpectedToWrite > size {
                downloadTask.cancel()
            } else { events.yield(totalBytesWritten) }
        }

        func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                        didFinishDownloadingTo location: URL) {
            guard let response = downloadTask.response as? HTTPURLResponse,
                  response.url?.scheme == "https", response.statusCode == 200,
                  let bytes = try? location.resourceValues(forKeys: [.fileSizeKey]).fileSize,
                  Int64(bytes) == size
            else { return events.finish(throwing: URLError(.badServerResponse)) }
            do {
                try FileManager.default.moveItem(at: location, to: target)
                events.finish()
            } catch { events.finish(throwing: error) }
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            if let error { events.finish(throwing: error) }
        }
    }

    #if os(iOS)
    private static func transfer(_ model: Model, _ entry: Entry, _ target: URL,
                                 _ report: @escaping @Sendable (Int64) -> Void) async throws {
        throw URLError(.unsupportedURL)
    }
    #else
    private static func transfer(_ model: Model, _ entry: Entry, _ target: URL,
                                 _ report: @escaping @Sendable (Int64) -> Void) async throws {
        try await retrying { try await downloadFile(model, entry, target, report) }
    }

    private static func downloadFile(_ model: Model, _ entry: Entry, _ target: URL,
                                     _ report: @escaping @Sendable (Int64) -> Void) async throws {
        try await receive(URLRequest(url: model.base.appendingPathComponent(entry.name)), size: entry.size,
                          target: target, report: report)
    }
    #endif

    /// Restarts one file after a dropped connection instead of failing the whole model.
    static func retrying(pause: Duration = .seconds(1), _ transfer: () async throws -> Void) async throws {
        for attempt in 0...2 {
            try Task.checkCancellation()
            do {
                try await transfer()
                return
            } catch let error as URLError where attempt < 2 &&
                [.timedOut, .networkConnectionLost, .cannotConnectToHost, .notConnectedToInternet].contains(error.code) {
                try await Task.sleep(for: pause * (attempt + 1))
            }
        }
    }

    static func receive(_ request: URLRequest, size: Int64, target: URL,
                        report: @escaping @Sendable (Int64) -> Void) async throws {
        try Task.checkCancellation()
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        // The request timeout already ends a stalled transfer. Let a slow one
        // finish (down to 100 kB/s) rather than time out and start over.
        config.timeoutIntervalForResource = max(900, Double(size) / 100_000)
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        // URLSession.download(from:delegate:) suppresses didWriteData. Use a
        // delegate-driven task for progress and to bound the temporary file.
        let (stream, events) = AsyncThrowingStream<Int64, Error>.makeStream(bufferingPolicy: .bufferingNewest(1))
        let delegate = Download(size: size, target: target, events: events)
        let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let task = session.downloadTask(with: request)
        task.resume()
        for try await bytes in stream { report(bytes) }
        try Task.checkCancellation()
    }
}
