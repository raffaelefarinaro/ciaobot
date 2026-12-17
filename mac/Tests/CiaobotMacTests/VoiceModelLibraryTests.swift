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

    func testCatalogAndBoundary() async throws {
        let service = library(VoiceModel.catalog)
        let response = await service.handle(["action": "list"])
        let rows = try XCTUnwrap(response["models"] as? [[String: Any]])
        XCTAssertEqual(rows.count, 20)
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
            ["action": "download", "model": "../other"],
            ["action": "remove", "model": "phonon-31m-en"],
            ["action": "select", "model": "apple", "language": "en-US"],
            ["action": "select", "model": "apple", "language": "zz"],
            ["action": "select", "model": "phonon-31m-en", "language": "it"],
            ["action": "select", "model": model.id, "language": "it"],
        ] {
            let result = await service.handle(request)
            XCTAssertEqual(result["error"] as? String, "invalid")
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.path))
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
