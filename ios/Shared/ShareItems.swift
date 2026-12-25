import Foundation
import ImageIO
import UIKit
import UniformTypeIdentifiers

/// One thing handed to the share extension, ready to send, or the reason it
/// could not be read. A failed item stays visible so nothing is dropped
/// without the user seeing it.
struct SharedItem: Identifiable {
    enum Kind {
        case text(String)
        case link(URL)
        case file(CiaoClient.Upload, preview: UIImage?)
        case failed(name: String, reason: String)
    }

    let id = UUID()
    let kind: Kind

    var title: String {
        switch kind {
        case .text(let text): return text
        case .link(let url): return url.absoluteString
        case .file(let upload, _): return upload.filename
        case .failed(let name, _): return name
        }
    }

    var failure: String? {
        if case .failed(_, let reason) = kind { return reason }
        return nil
    }
}

enum ShareItemError: LocalizedError, Equatable {
    case unreadable
    case tooLarge(limitMB: Int)
    case notAnImage

    var errorDescription: String? {
        switch self {
        case .unreadable: return tr("Couldn't read it from the app that shared it.")
        case .tooLarge(let limit): return tr("It's larger than {n} MB.", ["n": limit])
        case .notAnImage: return tr("It isn't an image Ciaobot can read.")
        }
    }
}

/// Reads what another app shares into `SharedItem`s.
///
/// Items are read with the representation APIs (`loadDataRepresentation`,
/// `loadFileRepresentation`, `loadObject`), never `loadItem` plus a cast:
/// `loadItem` returns whatever class the sending app registered (a URL, a
/// `UIImage`, raw `Data` or an archived URL), so a cast that misses silently
/// lost the item.
enum ShareItemLoader {
    static let maxItems = 10
    static let maxFileBytes = 50 * 1024 * 1024

    static func load(_ providers: [NSItemProvider]) async -> [SharedItem] {
        var items: [SharedItem] = []
        for provider in providers.prefix(maxItems) {
            if let item = await load(provider) { items.append(item) }
        }
        return items
    }

    static func load(_ provider: NSItemProvider) async -> SharedItem? {
        // The sending app's file name when it shared a file; the copy the
        // representation APIs hand over is named by the system.
        let fileURL = provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) ? await loadURL(provider) : nil
        let sharedName = provider.suggestedName ?? fileURL?.lastPathComponent
        // An image first: a photo can also carry a file URL or a web link, and
        // the picture is what was shared.
        if let type = imageType(provider) {
            // Photos gives no suggested name; its item is a URL to the exported
            // photo, named as the photo ("IMG_4242.jpg"). Read that once rather
            // than asking Photos to export it again for the data.
            let itemURL = sharedName == nil ? (try? await provider.loadItem(forTypeIdentifier: type)) as? URL : nil
            let given = sharedName ?? itemURL?.lastPathComponent
            let name = given ?? "Image"
            do {
                let data: Data
                if let read = itemURL.flatMap(readFile) { data = read } else { data = try await loadData(provider, type: type) }
                return .init(kind: .file(try ShareImage.prepare(data, name: name), preview: ShareImage.thumbnail(data)))
            } catch {
                if let image = await loadImageObject(provider, type: type), let data = image.pngData(),
                   let upload = try? ShareImage.prepare(data, name: name) {
                    return .init(kind: .file(upload, preview: ShareImage.thumbnail(data)))
                }
                return .init(kind: .failed(name: given ?? tr("Image"), reason: error.localizedDescription))
            }
        }
        if let fileURL, fileType(provider) == nil { return fileItem(at: fileURL) }
        if fileURL == nil, provider.hasItemConformingToTypeIdentifier(UTType.url.identifier), let url = await loadURL(provider), !url.isFileURL {
            return .init(kind: .link(url))
        }
        if let type = fileType(provider) {
            let name = sharedName ?? tr("File")
            do {
                let (data, filename) = try await loadFile(provider, type: type, name: sharedName)
                let utType = UTType(filenameExtension: (filename as NSString).pathExtension) ?? UTType(type)
                return .init(kind: .file(.init(filename: filename, mimeType: utType?.preferredMIMEType ?? "application/octet-stream", data: data), preview: nil))
            } catch {
                return .init(kind: .failed(name: name, reason: error.localizedDescription))
            }
        }
        if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier), let text = await loadString(provider) {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if let url = URL(string: trimmed), url.scheme?.hasPrefix("http") == true, !trimmed.contains(" ") {
                return .init(kind: .link(url))
            }
            return trimmed.isEmpty ? nil : .init(kind: .text(String(trimmed.prefix(100_000))))
        }
        return nil
    }

    /// The first concrete image type the provider registered (one with a file
    /// extension, so not a private class type like `com.apple.uikit.image`).
    /// Falls back to any image type (an app sharing a `UIImage` registers just
    /// `public.image`).
    static func imageType(_ provider: NSItemProvider) -> String? {
        let images = provider.registeredTypeIdentifiers.filter { UTType($0)?.conforms(to: .image) == true }
        return images.first { UTType($0)?.preferredFilenameExtension != nil } ?? images.first
    }

    /// The first registered type that is file content (not a URL or text).
    private static func fileType(_ provider: NSItemProvider) -> String? {
        provider.registeredTypeIdentifiers.first { id in
            guard let type = UTType(id) else { return false }
            return type.conforms(to: .data) && !type.conforms(to: .url) && !type.conforms(to: .plainText)
        }
    }

    private static func loadData(_ provider: NSItemProvider, type: String) async throws -> Data {
        try await withCheckedThrowingContinuation { continuation in
            _ = provider.loadDataRepresentation(forTypeIdentifier: type) { data, error in
                if let data { continuation.resume(returning: data) } else { continuation.resume(throwing: ShareItemError.unreadable) }
            }
        }
    }

    /// Reads the file inside the completion handler: the system deletes the
    /// temporary copy as soon as the handler returns.
    private static func loadFile(_ provider: NSItemProvider, type: String, name: String?) async throws -> (Data, String) {
        try await withCheckedThrowingContinuation { continuation in
            _ = provider.loadFileRepresentation(forTypeIdentifier: type) { url, _ in
                guard let url else { return continuation.resume(throwing: ShareItemError.unreadable) }
                let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
                if size > maxFileBytes { return continuation.resume(throwing: ShareItemError.tooLarge(limitMB: maxFileBytes / 1024 / 1024)) }
                guard let data = try? Data(contentsOf: url) else { return continuation.resume(throwing: ShareItemError.unreadable) }
                continuation.resume(returning: (data, name.map { name in
                    (name as NSString).pathExtension.isEmpty ? (name as NSString).appendingPathExtension(url.pathExtension) ?? name : name
                } ?? url.lastPathComponent))
            }
        }
    }

    private static func readFile(_ url: URL) -> Data? {
        guard url.isFileURL else { return nil }
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        return size <= maxFileBytes ? try? Data(contentsOf: url) : nil
    }

    /// A bare file URL with no file representation behind it (an app that
    /// shares only the URL): read it directly.
    private static func fileItem(at url: URL) -> SharedItem {
        let name = url.lastPathComponent
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        do {
            let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
            if size > maxFileBytes { throw ShareItemError.tooLarge(limitMB: maxFileBytes / 1024 / 1024) }
            guard let data = try? Data(contentsOf: url) else { throw ShareItemError.unreadable }
            let type = UTType(filenameExtension: url.pathExtension)
            if type?.conforms(to: .image) == true {
                return .init(kind: .file(try ShareImage.prepare(data, name: name), preview: ShareImage.thumbnail(data)))
            }
            return .init(kind: .file(.init(filename: name, mimeType: type?.preferredMIMEType ?? "application/octet-stream", data: data), preview: nil))
        } catch {
            return .init(kind: .failed(name: name, reason: error.localizedDescription))
        }
    }

    private static func loadURL(_ provider: NSItemProvider) async -> URL? {
        await withCheckedContinuation { continuation in
            _ = provider.loadObject(ofClass: URL.self) { url, _ in continuation.resume(returning: url) }
        }
    }

    /// Text is the one place `loadItem` stays: `loadObject(ofClass: String.self)`
    /// does not read a plain `public.plain-text` item, which is how most apps
    /// share a string. Every class it may come back as is handled.
    private static func loadString(_ provider: NSItemProvider) async -> String? {
        guard let item = try? await provider.loadItem(forTypeIdentifier: UTType.plainText.identifier) else { return nil }
        switch item {
        case let text as String: return text
        case let text as NSAttributedString: return text.string
        case let data as Data: return String(data: data, encoding: .utf8)
        default: return nil
        }
    }

    /// An app that shares a `UIImage` registers it as `public.image`; its data
    /// representation is an archive, not image bytes, and `loadObject` does not
    /// read that type, so take the object `loadItem` returns.
    private static func loadImageObject(_ provider: NSItemProvider, type: String) async -> UIImage? {
        (try? await provider.loadItem(forTypeIdentifier: type)) as? UIImage
    }
}

/// Fits a shared image to what the engine accepts as an image
/// (`ciao/web/project_chats.py` `_ALLOWED_IMAGE_EXTENSIONS`, `MAX_IMAGE_SIZE_BYTES`
/// in `ciao/config.py`) before it leaves the phone.
///
/// A PNG, JPEG, GIF or WebP within the limit goes up untouched, named for
/// what its bytes are. Anything else (HEIC, TIFF, an image over the limit)
/// is redrawn upright as a JPEG no larger than `maxEdge` on its long edge,
/// the size the engine turns HEIC photos into.
enum ShareImage {
    static let maxBytes = 10 * 1024 * 1024
    static let maxEdge = 2048
    private static let passthrough: [UTType] = [.png, .jpeg, .gif, .webP]

    static func prepare(_ data: Data, name: String) throws -> CiaoClient.Upload {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              CGImageSourceGetCount(source) > 0,
              let typeID = CGImageSourceGetType(source) as String?, let type = UTType(typeID) else {
            throw ShareItemError.notAnImage
        }
        let stem = stem(of: name)
        if data.count <= maxBytes, let kept = passthrough.first(where: { type.conforms(to: $0) }),
           let preferred = kept.preferredFilenameExtension, let mime = kept.preferredMIMEType {
            let own = (name as NSString).pathExtension.lowercased()
            let ext = UTType(filenameExtension: own)?.conforms(to: kept) == true ? own : preferred
            return .init(filename: "\(stem).\(ext)", mimeType: mime, data: data)
        }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxEdge,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { throw ShareItemError.notAnImage }
        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(output, UTType.jpeg.identifier as CFString, 1, nil) else { throw ShareItemError.notAnImage }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { throw ShareItemError.notAnImage }
        guard output.length <= maxBytes else { throw ShareItemError.tooLarge(limitMB: maxBytes / 1024 / 1024) }
        return .init(filename: "\(stem).jpg", mimeType: "image/jpeg", data: output as Data)
    }

    /// A small decoded preview: a full-size UIImage of a 12-48 MP photo per row
    /// would cost tens of MB each in an extension that iOS caps far lower.
    static func thumbnail(_ data: Data, maxPixels: Int = 132) -> UIImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixels,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary).map { UIImage(cgImage: $0) }
    }

    private static func stem(of name: String) -> String {
        let base = (name as NSString).lastPathComponent
        let ext = (base as NSString).pathExtension
        let known = UTType(filenameExtension: ext).map { !$0.isDynamic } ?? false
        let stem = known ? (base as NSString).deletingPathExtension : base
        let trimmed = stem.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "Image" : trimmed
    }
}
