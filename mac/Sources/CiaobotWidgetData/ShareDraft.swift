import Foundation
import UniformTypeIdentifiers

/// One thing in the Share sheet. An item that could not be read stays in the
/// list as `.failed` with its reason, so it is never dropped silently: the
/// person removes it (or cancels) before anything is sent.
public struct ShareDraftItem: Identifiable, Equatable {
    public enum Kind: Equatable {
        case text(String)
        case link(URL)
        case file(ShareStagedFile)
        case failed(name: String, reason: String)
    }

    public let id: UUID
    public var kind: Kind

    public init(id: UUID = UUID(), kind: Kind) {
        self.id = id
        self.kind = kind
    }

    public var title: String {
        switch kind {
        case .text(let text): return text
        case .link(let url): return url.absoluteString
        case .file(let file): return file.filename
        case .failed(let name, _): return name
        }
    }

    public var isFailed: Bool {
        if case .failed = kind { return true }
        return false
    }
}

/// A shared file copied into the request folder's `files/` as `staged`.
public struct ShareStagedFile: Equatable {
    public let filename: String
    public let mimeType: String
    public let staged: String
    public let size: Int

    public var isImage: Bool { mimeType.lowercased().hasPrefix("image/") }
}

public enum ShareDraft {
    /// A page shared from Safari arrives as its URL plus its title as text;
    /// keep the link and move the text into the note, as on iOS (every text,
    /// so none is lost).
    public static func normalize(_ items: [ShareDraftItem], note: inout String) -> [ShareDraftItem] {
        guard items.contains(where: { if case .link = $0.kind { return true } else { return false } }) else { return items }
        let texts = items.compactMap { item -> String? in if case .text(let text) = item.kind { return text } else { return nil } }
        if !texts.isEmpty { note = ([note].filter { !$0.isEmpty } + texts).joined(separator: "\n") }
        return items.filter { if case .text = $0.kind { return false } else { return true } }
    }

    /// The characters a send would put in the prompt (note, texts, links).
    public static func promptCharacters(items: [ShareDraftItem], note: String) -> Int {
        items.reduce(note.count) { total, item in
            switch item.kind {
            case .text(let text): return total + text.count
            case .link(let url): return total + url.absoluteString.count
            default: return total
            }
        }
    }

    public static func canSend(items: [ShareDraftItem], note: String) -> Bool {
        !items.contains(where: \.isFailed)
            && promptCharacters(items: items, note: note) <= ShareLimits.maxPromptCharacters
            && (!items.isEmpty || !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }

    public static func requestItems(_ items: [ShareDraftItem]) -> [ShareRequest.Item] {
        items.compactMap { item in
            switch item.kind {
            case .text(let text): return .text(text)
            case .link(let url): return .link(url.absoluteString)
            case .file(let file): return .file(filename: file.filename, mimeType: file.mimeType, staged: file.staged)
            case .failed: return nil
            }
        }
    }

    /// What the app sends, rebuilt from a request and its staged files. A
    /// file that is missing, unreadable or too large is a failure, never a
    /// silent drop.
    public static func contents(of request: ShareRequest, mailbox: ShareMailbox) -> Result<[ShareContent], ShareDeliveryError> {
        let items = request.items ?? []
        guard items.count <= ShareLimits.maxItems else {
            return .failure(.files([.init(name: tr("{n} items", ["n": items.count]), reason: tr("Share at most {max} items at once.", ["max": ShareLimits.maxItems]))]))
        }
        var contents: [ShareContent] = []
        var failures: [ShareFailure] = []
        for item in items {
            switch item.kind {
            case .text:
                guard let text = item.text, !text.isEmpty else { continue }
                contents.append(.text(String(text.prefix(ShareLimits.maxTextCharacters))))
            case .link:
                guard let text = item.text, let url = URL(string: text), ["http", "https"].contains(url.scheme?.lowercased() ?? "") else {
                    failures.append(.init(name: tr("Link"), reason: tr("Not a web link.")))
                    continue
                }
                contents.append(.link(url.absoluteString))
            case .file:
                let name = sanitizedFilename(item.filename ?? "")
                guard let staged = item.staged, let data = mailbox.stagedFile(staged, request: request.id) else {
                    failures.append(.init(name: name, reason: tr("Ciaobot could not read this file (missing or larger than 50 MB).")))
                    continue
                }
                contents.append(.file(.init(filename: name, mimeType: sanitizedMIME(item.mimeType), data: data)))
            }
        }
        if !failures.isEmpty { return .failure(.files(failures)) }
        let characters = contents.reduce((request.note ?? "").count) { total, content in
            switch content {
            case .text(let text), .link(let text): return total + text.count
            case .file: return total
            }
        }
        guard characters <= ShareLimits.maxPromptCharacters else {
            return .failure(.server(413, tr("The message is too long to send.")))
        }
        return .success(contents)
    }

    public static func sanitizedFilename(_ raw: String) -> String {
        let base = (raw as NSString).lastPathComponent
        let cleaned = String(base.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) && $0 != "/" })
            .trimmingCharacters(in: .whitespaces)
        guard !cleaned.isEmpty, cleaned != ".", cleaned != ".." else { return "file" }
        return String(cleaned.prefix(200))
    }

    static func sanitizedMIME(_ raw: String?) -> String {
        guard let raw, raw.utf8.count <= 128,
              raw.range(of: #"^[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+$"#, options: .regularExpression) != nil
        else { return "application/octet-stream" }
        return raw.lowercased()
    }
}

/// Reads what the host app put on the Share sheet and stages every file in
/// the request folder while the provider's file is still valid.
///
/// A provider's file representation is only guaranteed inside its completion
/// handler, so the bytes are copied there; nothing is read later from a URL
/// the system may already have deleted.
public struct ShareItemLoader {
    public let filesFolder: URL

    public init(filesFolder: URL) { self.filesFolder = filesFolder }

    public func load(_ providers: [NSItemProvider]) async -> [ShareDraftItem] {
        var items: [ShareDraftItem] = []
        for (index, provider) in providers.prefix(ShareLimits.maxItems).enumerated() {
            items.append(await load(provider, staged: String(index)))
        }
        if providers.count > ShareLimits.maxItems {
            let extra = providers.count - ShareLimits.maxItems
            items.append(.init(kind: .failed(name: extra == 1 ? tr("1 more item") : tr("{n} more items", ["n": extra]),
                                             reason: tr("Ciaobot takes at most {max} items at once.", ["max": ShareLimits.maxItems]))))
        }
        return items
    }

    func load(_ provider: NSItemProvider, staged: String) async -> ShareDraftItem {
        let fallbackName = provider.suggestedName ?? tr("Shared item")
        if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
            guard let url = await Self.url(provider, type: .fileURL), url.isFileURL else {
                return failed(fallbackName, tr("Ciaobot could not open this file."))
            }
            return stageFile(at: url, staged: staged)
        }
        if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
           let url = await Self.url(provider, type: .url) {
            if url.isFileURL { return stageFile(at: url, staged: staged) }
            if ["http", "https"].contains(url.scheme?.lowercased() ?? "") { return .init(kind: .link(url)) }
        }
        if let type = Self.preferredImageType(provider) {
            return await stageRepresentation(provider, type: type, staged: staged, fallbackName: fallbackName)
        }
        if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier),
           let text = await Self.text(provider) {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if let url = URL(string: trimmed), ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
               !trimmed.contains(where: \.isWhitespace) {
                return .init(kind: .link(url))
            }
            guard !trimmed.isEmpty else { return failed(fallbackName, tr("The shared text is empty.")) }
            return .init(kind: .text(String(trimmed.prefix(ShareLimits.maxTextCharacters))))
        }
        if let type = Self.firstType(provider, conformingTo: .data) {
            return await stageRepresentation(provider, type: type, staged: staged, fallbackName: fallbackName)
        }
        return failed(fallbackName, tr("Ciaobot can't read this kind of item."))
    }

    // MARK: - Staging

    private func failed(_ name: String, _ reason: String) -> ShareDraftItem {
        .init(kind: .failed(name: name, reason: reason))
    }

    private func destination(_ staged: String) -> URL {
        filesFolder.appendingPathComponent(staged, isDirectory: false)
    }

    func stageFile(at url: URL, staged: String) -> ShareDraftItem {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let name = ShareDraft.sanitizedFilename(url.lastPathComponent)
        guard let values = try? url.resourceValues(forKeys: [.isDirectoryKey, .fileSizeKey, .isRegularFileKey]) else {
            return failed(name, tr("Ciaobot could not open this file."))
        }
        if values.isDirectory == true { return failed(name, tr("Folders can't be shared. Share the files inside it.")) }
        guard values.isRegularFile == true, let size = values.fileSize else {
            return failed(name, tr("Ciaobot could not open this file."))
        }
        guard size <= ShareLimits.maxFileBytes else { return failed(name, tr("Larger than 50 MB.")) }
        do {
            try? FileManager.default.removeItem(at: destination(staged))
            try FileManager.default.copyItem(at: url, to: destination(staged))
        } catch {
            return failed(name, tr("Ciaobot could not read this file."))
        }
        let type = UTType(filenameExtension: url.pathExtension)
        return .init(kind: .file(.init(filename: name, mimeType: type?.preferredMIMEType ?? "application/octet-stream",
                                       staged: staged, size: size)))
    }

    func stageRepresentation(_ provider: NSItemProvider, type: UTType, staged: String,
                             fallbackName: String) async -> ShareDraftItem {
        let target = destination(staged)
        let copied: Int? = await withCheckedContinuation { continuation in
            _ = provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
                // The file only exists until this handler returns.
                guard let url else { continuation.resume(returning: nil); return }
                let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? Int.max
                guard size <= ShareLimits.maxFileBytes else { continuation.resume(returning: -1); return }
                try? FileManager.default.removeItem(at: target)
                do {
                    try FileManager.default.copyItem(at: url, to: target)
                    continuation.resume(returning: size)
                } catch {
                    continuation.resume(returning: nil)
                }
            }
        }
        var size = copied
        if size == nil {
            // Some hosts only offer the bytes (an image copied from a page).
            size = await withCheckedContinuation { continuation in
                _ = provider.loadDataRepresentation(forTypeIdentifier: type.identifier) { data, _ in
                    guard let data else { continuation.resume(returning: nil); return }
                    guard data.count <= ShareLimits.maxFileBytes else { continuation.resume(returning: -1); return }
                    do {
                        try data.write(to: target, options: .atomic)
                        continuation.resume(returning: data.count)
                    } catch {
                        continuation.resume(returning: nil)
                    }
                }
            }
        }
        let name = Self.filename(suggested: provider.suggestedName, type: type, fallback: fallbackName)
        guard let size else { return failed(name, tr("Ciaobot could not read this item from the app that shared it.")) }
        guard size >= 0 else { return failed(name, tr("Larger than 50 MB.")) }
        return .init(kind: .file(.init(filename: name, mimeType: type.preferredMIMEType ?? "application/octet-stream",
                                       staged: staged, size: size)))
    }

    static func filename(suggested: String?, type: UTType, fallback: String) -> String {
        var name = ShareDraft.sanitizedFilename(suggested ?? (type.conforms(to: .image) ? "image" : "file"))
        if (name as NSString).pathExtension.isEmpty, let ext = type.preferredFilenameExtension {
            name += "." + ext
        }
        return name
    }

    // MARK: - Provider reads

    /// A type the image store takes (PNG, JPEG, HEIC…) when the host offers
    /// one; AppKit hosts often list TIFF first.
    static func preferredImageType(_ provider: NSItemProvider) -> UTType? {
        let types = provider.registeredTypeIdentifiers.compactMap(UTType.init).filter { $0.conforms(to: .image) }
        return types.first { type in
            type.preferredFilenameExtension.map { ShareLimits.imageStoreExtensions.contains($0.lowercased()) } ?? false
        } ?? types.first
    }

    /// The most specific registered type that conforms to `parent`, so a
    /// HEIC photo keeps its own type instead of a generic "image".
    static func firstType(_ provider: NSItemProvider, conformingTo parent: UTType) -> UTType? {
        provider.registeredTypeIdentifiers.lazy.compactMap(UTType.init).first { $0.conforms(to: parent) }
    }

    static func url(_ provider: NSItemProvider, type: UTType) async -> URL? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: type.identifier, options: nil) { item, _ in
                switch item {
                case let url as URL: continuation.resume(returning: url)
                case let data as Data:
                    continuation.resume(returning: URL(dataRepresentation: data, relativeTo: nil)
                        ?? String(data: data, encoding: .utf8).flatMap { URL(string: $0.trimmingCharacters(in: .whitespacesAndNewlines)) })
                case let text as String: continuation.resume(returning: URL(string: text))
                default: continuation.resume(returning: nil)
                }
            }
        }
    }

    static func text(_ provider: NSItemProvider) async -> String? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.plainText.identifier, options: nil) { item, _ in
                switch item {
                case let text as String: continuation.resume(returning: text)
                case let text as NSAttributedString: continuation.resume(returning: text.string)
                case let data as Data: continuation.resume(returning: String(data: data, encoding: .utf8))
                default: continuation.resume(returning: nil)
                }
            }
        }
    }
}
