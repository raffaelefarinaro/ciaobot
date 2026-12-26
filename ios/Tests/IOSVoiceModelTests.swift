import XCTest
@testable import Ciaobot

@MainActor
final class IOSVoiceModelTests: XCTestCase {
    private struct Source: VoiceModelSource {
        var ids: Set<String> = ["phonon-40m-it"]
        var payload = ["abc", "123"]
        var cancel = false

        func available() async throws -> Set<String> { ids }
        func download(model: String, index: Int, size: Int64, to target: URL,
                      progress: @escaping @Sendable (Int64) -> Void) async throws {
            XCTAssertTrue(ids.contains(model))
            XCTAssertEqual(target.lastPathComponent, ["config.json", "model.q8.gguf"][index])
            XCTAssertEqual(size, 3)
            try Data(payload[index].utf8).write(to: target, options: .withoutOverwriting)
            progress(size)
            if cancel { withUnsafeCurrentTask { $0?.cancel() } }
        }
    }

    private let model = VoiceModel(id: "phonon-40m-it", languages: ["it"], revision: "fixture", files: [
        .init("config.json", 3, "f2ba8f84ab5c1bce84a7b441cb1959cfc7093b7f"),
        .init("model.q8.gguf", 3, "a665a45920422f9d417e4867efdc4fb8a04a1f3fff1fa07e998e86f7f7a27ae3")
    ])
    private let root: URL = {
        let path = realpath(FileManager.default.temporaryDirectory.path, nil)!
        defer { free(path) }
        return URL(fileURLWithPath: String(cString: path)).appending(path: UUID().uuidString)
    }()

    private func library(_ optional: VoiceModel? = nil) -> IOSVoiceModelLibrary {
        let suite = UUID().uuidString
        addTeardownBlock { [root] in
            try? FileManager.default.removeItem(at: root)
            UserDefaults.standard.removePersistentDomain(forName: suite)
        }
        return IOSVoiceModelLibrary(root: root, defaults: UserDefaults(suiteName: suite)!,
                                    catalog: [VoiceModel.catalog[0], optional ?? model])
    }

    @MainActor
    func testTransferReportsBytesAgainstTheCatalogSize() throws {
        let model = try XCTUnwrap(VoiceModel.catalog.first { $0.id == "phonon-13.3m-en" })
        let transfer = VoiceTransfer(model)
        XCTAssertEqual(transfer.total, model.files.reduce(Int64(0)) { $0 + Int64($1.size) })
        XCTAssertEqual(transfer.fraction, 0)
        transfer.received = transfer.total / 2
        XCTAssertEqual(transfer.fraction, 0.5, accuracy: 0.001)
        XCTAssertTrue([49, 50].contains(transfer.percent))
        transfer.received = transfer.total + 10
        XCTAssertEqual(transfer.fraction, 1)
        let size = ByteCountFormatter.string(fromByteCount: transfer.total, countStyle: .file)
        XCTAssertEqual(transfer.status, "\(size) of \(size)")
        XCTAssertTrue(VoiceDownloadSheet.controller(for: transfer) {}.isModalInPresentation)
    }

    func testAttributionIncludesSourceAndLicense() {
        XCTAssertTrue(IOSVoiceModelBridge.attribution(for: VoiceModel.bundled).contains("Apache 2.0"))
        let notice = IOSVoiceModelBridge.attribution(for: model.id)
        XCTAssertTrue(notice.contains("Gradium"))
        XCTAssertTrue(notice.contains("https://huggingface.co/gradium/\(model.id)"))
        XCTAssertTrue(notice.contains("CC BY-NC 4.0 · Noncommercial use only"))
        XCTAssertTrue(notice.contains("https://creativecommons.org/licenses/by-nc/4.0/"))
    }

    func testGestureRequiresExactOperationPickerValueRouteAndFreshClick() {
        let url = URL(string: "https://mac.local/settings/advanced#voice-models")!
        let choose = ["action": "choose", "model": model.id]
        let download = ["action": "download", "model": model.id]
        XCTAssertEqual(IOSVoiceModelGesture.request(choose, at: url), choose)
        XCTAssertEqual(IOSVoiceModelGesture.request(download, at: url), download)
        XCTAssertNil(IOSVoiceModelGesture.request(download, at: URL(string: "https://mac.local/settings/advanced")))
        XCTAssertEqual(IOSVoiceModelGesture.request(["action": "cancel"], at: url), ["action": "cancel"])
        XCTAssertNil(IOSVoiceModelGesture.request(["action": "cancel", "model": model.id], at: url))
        XCTAssertNil(IOSVoiceModelGesture.request(download, at: URL(string: "https://mac.local/chat#voice-models")))
        for request in [
            ["action": "terminal"], ["action": "preview", "model": model.id, "language": "it"],
            ["action": "list", "extra": "x"], ["action": "remove", "model": VoiceModel.bundled],
            ["action": "download", "model": "../escape"], ["action": "download", "model": "apple"],
            ["action": "download", "model": model.id, "url": "https://example.com"]
        ] { XCTAssertNil(IOSVoiceModelGesture.request(request, at: url)) }
        var gesture = IOSVoiceModelGesture()
        let now = ContinuousClock.now
        let named = ["action": "choose", "model": VoiceModel.multivoice, "voice": "a.x"]
        XCTAssertEqual(IOSVoiceModelGesture.request(named, at: url), named)
        XCTAssertNil(IOSVoiceModelGesture.request(["action": "choose", "model": model.id, "voice": "a.x"], at: url))
        gesture.record(named)
        XCTAssertFalse(gesture.consume(["action": "choose", "model": VoiceModel.multivoice, "voice": "b.x"]))
        XCTAssertFalse(gesture.consume(choose))
        gesture.record(choose)
        XCTAssertFalse(gesture.consume(download))
        XCTAssertFalse(gesture.consume(choose))
        gesture.record(choose)
        XCTAssertFalse(gesture.consume(["action": "choose", "model": "apple"]))
        gesture.record(download, now: now)
        XCTAssertFalse(gesture.consume(download, now: now + .milliseconds(1001)))
        gesture.record(download)
        XCTAssertTrue(gesture.consume(download))
        XCTAssertFalse(gesture.consume(download))
    }

    func testVerifiedBuiltInNamesAndOfflineChoice() async throws {
        let config = #"{"voices":[{"name":"a.x"},{"name":"b.x"}]}"#
        let item = VoiceModel(id: VoiceModel.multivoice, languages: ["en"], revision: "fixture", files: [
            .init("config.json", 42, "9eec296bcd4072377e1d5d39c7560b9844e16c789730ea92d44fe60b69f082d6"),
        ])
        let service = library(item)
        var inventory = Set<String>()
        let offline = Source(ids: [])
        let choose = ["action": "choose", "model": item.id, "voice": "b.x"]
        let absent = await service.handle(choose, source: offline, available: &inventory)
        XCTAssertEqual(absent["error"] as? String, "invalid")
        let folder = root.appending(path: item.id)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let url = folder.appending(path: "config.json")
        try Data(config.utf8).write(to: url)
        let result = await service.handle(choose, source: offline, available: &inventory)
        XCTAssertNil(result["error"])
        let rows = try XCTUnwrap(result["models"] as? [[String: Any]])
        XCTAssertNil(rows.first?["voices"])
        XCTAssertEqual(rows.last?["voices"] as? [String], ["a.x", "b.x"])
        XCTAssertEqual(rows.last?["selectedVoice"] as? String, "b.x")
        XCTAssertTrue(service.offers("b.x", for: item.id))
        XCTAssertFalse(service.offers("unknown", for: item.id))
        XCTAssertEqual(service.selection(language: "en", output: nil)?.id, item.id)
        let invalid = await service.handle(["action": "choose", "model": item.id, "voice": "unknown"],
                                           source: offline, available: &inventory)
        XCTAssertEqual(invalid["error"] as? String, "invalid")
        XCTAssertEqual(service.voice(for: item, directory: folder), "b.x")
        try Data(config.replacingOccurrences(of: "b.x", with: "c.x").utf8).write(to: url)
        XCTAssertNil(service.voice(for: item, directory: folder))
        let damaged = await service.handle(choose, source: offline, available: &inventory)
        XCTAssertEqual(damaged["error"] as? String, "invalid")
        XCTAssertNil((damaged["models"] as? [[String: Any]])?.last?["voices"])
        _ = await service.handle(["action": "remove", "model": item.id], source: offline, available: &inventory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try Data(config.utf8).write(to: url)
        XCTAssertEqual(service.voice(for: item, directory: folder), "a.x")
    }

    func testSelectionRemovalAndOfflineUse() async throws {
        let service = library()
        var inventory = Set<String>()
        let list = await service.handle(["action": "list"], source: Source(), available: &inventory)
        XCTAssertEqual(list["macSource"] as? Bool, true)
        XCTAssertEqual(list["supportsVoicePicker"] as? Bool, true)
        XCTAssertNil(list["cli"])
        XCTAssertEqual(list["hasGlobalChoice"] as? Bool, false)
        XCTAssertEqual(list["selectedModel"] as? String, VoiceModel.bundled)
        let rows = try XCTUnwrap(list["models"] as? [[String: Any]])
        XCTAssertEqual(rows.compactMap { $0["available"] as? Bool }, [false, true])
        XCTAssertEqual(rows.compactMap { $0["installed"] as? Bool }, [true, false])
        XCTAssertEqual(service.selection(language: "en", output: nil)?.id, VoiceModel.bundled)
        XCTAssertNil(service.selection(language: "en", output: "apple"))
        XCTAssertNil(service.selection(language: "it", output: nil))
        let choose = ["action": "choose", "model": model.id]
        let absent = await service.handle(choose, source: Source(), available: &inventory)
        XCTAssertEqual(absent["error"] as? String, "invalid")
        let download = ["action": "download", "model": model.id]
        let result = await service.handle(download, source: Source(), available: &inventory)
        XCTAssertNil(result["error"])
        XCTAssertEqual(result["selectedModel"] as? String, model.id)
        XCTAssertEqual(result["hasGlobalChoice"] as? Bool, true)
        let folder = try XCTUnwrap(model.verifiedDirectory(in: root))
        for url in [root, folder] {
            XCTAssertEqual(try url.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
        }
        let offline = Source(ids: [])
        _ = await service.handle(["action": "choose", "model": "apple"], source: offline, available: &inventory)
        XCTAssertNil(service.selection(language: "en", output: nil))
        _ = await service.handle(choose, source: offline, available: &inventory)
        XCTAssertEqual(service.selection(language: "it", output: "apple")?.id, model.id)
        XCTAssertNil(service.selection(language: "en", output: nil))
        try Data("124".utf8).write(to: folder.appending(path: "model.q8.gguf"))
        let damaged = await service.directory(for: model)
        XCTAssertNil(damaged)
        let removed = await service.handle(["action": "remove", "model": model.id], source: offline, available: &inventory)
        XCTAssertNil(removed["error"])
        XCTAssertEqual(removed["selectedModel"] as? String, VoiceModel.bundled)
        XCTAssertEqual(removed["hasGlobalChoice"] as? Bool, false)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: root.path), [])
    }

    func testUnavailableCorruptAndCancelledTransfersNeverPublishOrChangeChoice() async throws {
        let service = library()
        var inventory = Set<String>()
        _ = await service.handle(["action": "choose", "model": "apple"], source: Source(), available: &inventory)
        let download = ["action": "download", "model": model.id]
        let unavailable = await service.handle(download, source: Source(ids: []), available: &inventory)
        XCTAssertEqual(unavailable["error"] as? String, "source")
        for payload in [["abd", "123"], ["abc", "124"], ["abc", "1234"]] {
            let result = await service.handle(download, source: Source(payload: payload), available: &inventory)
            XCTAssertEqual(result["error"] as? String, "verify")
            XCTAssertEqual(result["selectedModel"] as? String, "apple")
        }
        let cancelled = await Task { @MainActor in
            var ids = Set<String>()
            let result = await service.handle(download, source: Source(cancel: true), available: &ids)
            return result["error"] as? String
        }.value
        XCTAssertEqual(cancelled, "cancelled")
        XCTAssertNil(service.selection(language: "en", output: nil))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: root.path), [])
    }

    func testMissingOrDamagedTobyFailsLocally() async throws {
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: root) }
        try Data("broken".utf8).write(to: root.appending(path: "config.json"))
        for bundle in [nil, root] {
            do {
                _ = try await Assets.directory(bundled: bundle)
                XCTFail("Recovered a missing or damaged bundle")
            } catch let error as CocoaError {
                XCTAssertEqual(error.code, .fileReadCorruptFile)
            }
        }
    }
}
