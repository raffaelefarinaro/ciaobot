import XCTest
@testable import CiaobotMac

@MainActor
final class VoiceModelLibraryTests: XCTestCase {
    private let home: URL = {
        // Foundation abbreviates /private/var to the /var symlink, rejected by O_NOFOLLOW_ANY.
        let path = realpath(FileManager.default.temporaryDirectory.path, nil)!
        defer { free(path) }
        return URL(fileURLWithPath: String(cString: path)).appendingPathComponent(UUID().uuidString)
    }()
    private let suite = UUID().uuidString
    private var cli: URL { home.appendingPathComponent(".local/bin/hf") }
    private var token: URL { home.appendingPathComponent(".cache/huggingface/token") }
    private var root: URL { home.appendingPathComponent("models") }
    private let model = VoiceModel(id: "phonon-40m-it", languages: ["it"],
        revision: "8dee8696bdeb7e7df54792e656e9ae7c00ad1ea9", files: [
            .init("config.json", 3, "f2ba8f84ab5c1bce84a7b441cb1959cfc7093b7f"),
            .init("model.q8.gguf", 3, "a665a45920422f9d417e4867efdc4fb8a04a1f3fff1fa07e998e86f7f7a27ae3"),
        ])

    private func library(_ catalog: [VoiceModel]? = nil) -> VoiceModelLibrary {
        let directory = home, domain = suite
        addTeardownBlock {
            try? FileManager.default.removeItem(at: directory)
            UserDefaults.standard.removePersistentDomain(forName: domain)
        }
        return VoiceModelLibrary(root: root, defaults: UserDefaults(suiteName: suite)!,
            catalog: catalog ?? [model], cli: VoiceModelCLI(home: home, candidates: [cli]))
    }

    func testUnrelatedHFIsNotUsedEvenWithCachedLogin() async throws {
        let service = library()
        try login()
        try writeCLI("echo Higgsfield", huggingFace: false)
        let response = await service.handle(["action": "download", "model": model.id])
        XCTAssertEqual(response["error"] as? String, "missing")
    }

    private func writeCLI(_ script: String, huggingFace: Bool = true) throws {
        try FileManager.default.createDirectory(at: cli.deletingLastPathComponent(), withIntermediateDirectories: true)
        let marker = huggingFace ? "# from huggingface_hub.cli.hf import main\n" : ""
        try ("#!/bin/sh\nset -eu\n" + marker + script).write(to: cli, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: cli.path)
    }

    private func login() throws {
        try FileManager.default.createDirectory(at: token.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("fixture-secret".utf8).write(to: token)
    }

    func testVerifiedVoiceTableChoicePersistenceAndRemoval() async throws {
        let config = #"{"fuser":{"prepend":[]},"conditioners":[{"type":"lut","name":"voice_name","lut":{"default_value":"b.x","possible_values":["a.x","b.x","c.x"]}}]}"#
        let item = VoiceModel(id: VoiceModel.multivoice, languages: ["en"], revision: "fixture", files: [
            .init("config.json", 144, "e4d405eb8dae180c491b9d239376a7b8bcca97d5b90a8ece3ad605bb6e78b731"),
            model.files[1],
        ])
        let service = library([item])
        let defaults = UserDefaults(suiteName: suite)!
        let folder = root.appendingPathComponent(item.id)
        let choice = ["action": "choose", "model": item.id, "voice": "c.x"]
        let absent = await service.handle(choice)
        XCTAssertEqual(absent["error"] as? String, "invalid")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try Data(config.utf8).write(to: folder.appendingPathComponent("config.json"))
        let weights = folder.appendingPathComponent("model.q8.gguf")
        try Data("123".utf8).write(to: weights)
        defaults.set("stale", forKey: item.voiceKey)
        func row(_ result: [String: Any]) throws -> [String: Any] {
            try XCTUnwrap((result["models"] as? [[String: Any]])?.first)
        }
        let listed = try row(await service.handle(["action": "list"]))
        XCTAssertEqual(listed["voices"] as? [String], ["b.x", "a.x", "c.x"])
        XCTAssertEqual(listed["selectedVoice"] as? String, "b.x")
        let result = await service.handle(choice)
        XCTAssertNil(result["error"])
        XCTAssertEqual(result["selectedModel"] as? String, item.id)
        XCTAssertEqual(try row(result)["selectedVoice"] as? String, "c.x")
        _ = await service.handle(["action": "choose", "model": "apple"])
        let invalid = await service.handle(["action": "choose", "model": item.id, "voice": "C.x"])
        XCTAssertEqual(invalid["error"] as? String, "invalid")
        XCTAssertEqual(invalid["selectedModel"] as? String, "apple")
        let restored = await library([item]).handle(["action": "choose", "model": item.id])
        XCTAssertEqual(try row(restored)["selectedVoice"] as? String, "c.x")
        try Data("124".utf8).write(to: weights)
        let damaged = await service.handle(choice)
        XCTAssertEqual(damaged["error"] as? String, "invalid")
        XCTAssertNil(try row(damaged)["voices"])
        XCTAssertNil(try row(damaged)["selectedVoice"])
        _ = await service.handle(["action": "remove", "model": item.id])
        XCTAssertNil(defaults.object(forKey: item.voiceKey))
    }

    func testCatalogAndBoundary() async throws {
        let service = library(VoiceModel.catalog)
        let response = await service.handle(["action": "list"])
        XCTAssertEqual(response["selectedModel"] as? String, VoiceModel.bundled)
        XCTAssertEqual(response["hasGlobalChoice"] as? Bool, false)
        let rows = try XCTUnwrap(response["models"] as? [[String: Any]])
        XCTAssertEqual(rows.count, 20)
        XCTAssertTrue(rows.allSatisfy { $0["voices"] == nil && $0["selectedVoice"] == nil })
        XCTAssertEqual(Set(rows.compactMap { $0["id"] as? String }).count, 20)
        let languages = VoiceModelLibrary.supportedLanguages
        XCTAssertEqual(languages["phonon-31m-en"], ["en"])
        XCTAssertEqual(languages["phonon-40m-multilingual"], ["en", "fr", "de", "es", "pt"])
        for code in "ar de en es fi fr hi it ja ko nl no pl pt sv".split(separator: " ") {
            XCTAssertEqual(languages["phonon-40m-\(code)"], [String(code)])
        }
        XCTAssertEqual(rows.filter { $0["installed"] as? Bool == true }.compactMap { $0["id"] as? String },
                       ["phonon-31m-en"])
        XCTAssertNil(VoiceModelLibrary.directory(for: "phonon-31m-en"))
        for request in [
            ["action": "choose", "model": model.id],
            ["action": "choose", "model": "apple", "language": "it"],
            ["action": "download", "model": "../other"],
            ["action": "remove", "model": "phonon-31m-en"],
            ["action": "select", "model": "apple", "language": "en-US"],
            ["action": "select", "model": "apple", "language": "zz"],
            ["action": "select", "model": "phonon-31m-en", "language": "it"],
            ["action": "select", "model": model.id, "language": "it"],
        ] {
            let result = await service.handle(request)
            XCTAssertEqual(result["error"] as? String, "invalid")
            XCTAssertEqual(result["selectedModel"] as? String, VoiceModel.bundled)
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.path))
    }

    func testLegacySelectionsSurviveListingUntilGlobalChoice() async {
        let service = library(VoiceModel.catalog)
        let legacy = ["en": "apple", "it": "apple"]
        UserDefaults(suiteName: suite)!.set(legacy, forKey: "voiceModelSelections")
        let listed = await service.handle(["action": "list"])
        XCTAssertEqual(listed["selectedModel"] as? String, "legacy")
        XCTAssertEqual(listed["hasGlobalChoice"] as? Bool, false)
        XCTAssertEqual(listed["selections"] as? [String: String], legacy)
        let chosen = await service.handle(["action": "choose", "model": VoiceModel.bundled])
        XCTAssertNil(chosen["error"])
        XCTAssertEqual(chosen["selectedModel"] as? String, VoiceModel.bundled)
        XCTAssertEqual(chosen["hasGlobalChoice"] as? Bool, true)
        let apple = await service.handle(["action": "choose", "model": "apple"])
        XCTAssertNil(apple["error"])
        let reopened = await library(VoiceModel.catalog).handle(["action": "list"])
        XCTAssertEqual(reopened["selectedModel"] as? String, "apple")
        XCTAssertEqual(reopened["hasGlobalChoice"] as? Bool, true)
        let failed = await service.handle(["action": "download", "model": model.id])
        XCTAssertEqual(failed["selectedModel"] as? String, "apple")
    }

    func testSavedChoiceOverridesStaleWebOutputAfterDownloadReplyIsLost() async throws {
        let service = library(VoiceModel.catalog.filter { $0.id == VoiceModel.bundled } + [model])
        let defaults = UserDefaults(suiteName: suite)!
        func route(_ language: String, preview: String? = nil) -> String {
            SpeechRoute(text: "Test", language: language, output: "apple",
                        previewModel: preview, defaults: defaults).model
        }
        XCTAssertEqual(route("en"), "apple")
        defaults.set(["en": VoiceModel.bundled], forKey: "voiceModelSelections")
        let legacy = await service.handle(["action": "list"])
        XCTAssertEqual(legacy["selectedModel"] as? String, "legacy")
        XCTAssertEqual(route("en"), "apple")
        _ = await service.handle(["action": "choose", "model": VoiceModel.bundled])
        XCTAssertEqual(route("en"), VoiceModel.bundled)
        try login()
        try writeCLI("printf abc > \"$8/config.json\"\nprintf 123 > \"$8/model.q8.gguf\"")
        _ = await service.handle(["action": "download", "model": model.id])
        XCTAssertEqual(route("it-IT"), model.id)
        XCTAssertEqual(route("en"), "apple")
        XCTAssertEqual(route("en", preview: VoiceModel.bundled), VoiceModel.bundled)
    }

    func testGlobalPlaybackUsesOnlyChosenModelsLanguages() async throws {
        let id = "phonon-40m-multilingual"
        let multi = VoiceModel(id: id, languages: VoiceModelLibrary.supportedLanguages[id]!,
                               revision: model.revision, files: model.files)
        let service = library([multi, model, VoiceModel.catalog[0]])
        let defaults = UserDefaults(suiteName: suite)!
        func playback(_ tag: String) -> String {
            VoiceModelLibrary.selectedID(language: tag, defaults: defaults)
        }
        defaults.set(["it": model.id, "de": "apple"], forKey: "voiceModelSelections")
        XCTAssertEqual(playback("it-IT"), model.id)
        XCTAssertEqual(playback("en"), VoiceModel.bundled)
        let folder = root.appendingPathComponent(id)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try Data("abc".utf8).write(to: folder.appendingPathComponent("config.json"))
        try Data("123".utf8).write(to: folder.appendingPathComponent("model.q8.gguf"))
        let chosen = await service.handle(["action": "choose", "model": id])
        XCTAssertNil(chosen["error"])
        for tag in ["en-US", "DE_de", "fr", "es", "pt-BR"] { XCTAssertEqual(playback(tag), id) }
        XCTAssertEqual(playback("it"), "apple")
        _ = await service.handle(["action": "choose", "model": "apple"])
        XCTAssertEqual(playback("en"), "apple")
        _ = await service.handle(["action": "remove", "model": id])
        XCTAssertEqual(playback("en"), "apple")
    }

    func testCLIStateAndGatedErrorAreRedacted() async throws {
        let service = library()
        let download = ["action": "download", "model": model.id]
        let missing = await service.handle(download)
        XCTAssertEqual(missing["error"] as? String, "missing")
        try writeCLI("echo '403 GatedRepoError fixture-secret' >&2\nexit 1")
        let signedOut = await service.handle(download)
        XCTAssertEqual(signedOut["error"] as? String, "login")
        try login()
        let denied = await service.handle(download)
        XCTAssertEqual(denied["error"] as? String, "access")
        XCTAssertFalse(String(describing: denied).contains("fixture-secret"))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: root.path), [])
    }

    func testDownloadSelectionVerificationAndRemoval() async throws {
        let service = library()
        try login()
        try writeCLI("""
            test "$1 $2 $3 $4" = "download gradium/phonon-40m-it config.json model.q8.gguf"
            test "$5 $6 $7" = "--revision \(model.revision) --local-dir"
            test "$HF_ENDPOINT" = https://huggingface.co
            test -z "${HF_TOKEN-}"
            printf abc > "$8/config.json"
            printf 123 > "$8/model.q8.gguf"
            mkdir "$8/.cache"
            """)
        let result = await service.handle(["action": "download", "model": model.id])
        XCTAssertNil(result["error"])
        XCTAssertEqual(result["selectedModel"] as? String, model.id)
        XCTAssertEqual(result["hasGlobalChoice"] as? Bool, true)
        let defaults = UserDefaults(suiteName: suite)!
        XCTAssertEqual(VoiceModelLibrary.selectedID(language: "it", defaults: defaults), model.id)
        XCTAssertEqual(VoiceModelLibrary.selectedID(language: "en", defaults: defaults), "apple")
        let directory = root.appendingPathComponent(model.id)
        XCTAssertEqual(Set(try FileManager.default.contentsOfDirectory(atPath: directory.path)),
                       ["config.json", "model.q8.gguf"])
        for id in ["apple", "default", model.id] {
            let selected = await service.handle(["action": "select", "language": "it", "model": id])
            XCTAssertNil(selected["error"])
            XCTAssertEqual((selected["selections"] as? [String: String])?["it"], id == "default" ? nil : id)
        }
        try Data("124".utf8).write(to: directory.appendingPathComponent("model.q8.gguf"))
        let corrupt = await service.handle(["action": "list"])
        XCTAssertEqual((corrupt["models"] as? [[String: Any]])?.first?["installed"] as? Bool, false)
        let repaired = await service.handle(["action": "download", "model": model.id])
        XCTAssertNil(repaired["error"])
        XCTAssertEqual((repaired["models"] as? [[String: Any]])?.first?["installed"] as? Bool, true)
        let removed = await service.handle(["action": "remove", "model": model.id])
        XCTAssertNil(removed["error"])
        XCTAssertEqual(removed["selectedModel"] as? String, VoiceModel.bundled)
        XCTAssertEqual(removed["hasGlobalChoice"] as? Bool, false)
        XCTAssertEqual(VoiceModelLibrary.selectedID(language: "en", defaults: defaults), VoiceModel.bundled)
        XCTAssertEqual(removed["selections"] as? [String: String], [:])
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.path))
    }

    func testRejectsWrongGitBlobAndSymlinkEvenWithMatchingBytes() async throws {
        let service = library()
        try login()
        for script in ["printf abd > \"$8/config.json\"",
                       "printf abc > \"$8/other\"\nln -s other \"$8/config.json\""] {
            try writeCLI("printf 123 > \"$8/model.q8.gguf\"\n" + script)
            let result = await service.handle(["action": "download", "model": model.id])
            XCTAssertEqual(result["error"] as? String, "verify")
            XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: root.path), [])
        }
        try FileManager.default.createSymbolicLink(at: root.appendingPathComponent(model.id), withDestinationURL: home)
        let refused = await service.handle(["action": "remove", "model": model.id])
        XCTAssertEqual(refused["error"] as? String, "remove")
        XCTAssertTrue(FileManager.default.fileExists(atPath: token.path))
    }
}
