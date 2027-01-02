import XCTest
@testable import CiaobotMac

final class FluidSpeechAssetsTests: XCTestCase {
    private let support = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    private var parent: URL { support.appendingPathComponent("Ciaobot/FluidSpeechPro") }
    private var root: URL { parent.appendingPathComponent("fluid-speech-pro-coreml") }
    private let digest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    private var fixture: String { "\(digest) 3 Encoder.mlmodelc/weight.bin\n\(digest) 3 LICENSE" }

    override func tearDown() {
        UserDefaults.standard.removePersistentDomain(forName: support.lastPathComponent)
        try? FileManager.default.removeItem(at: support)
        super.tearDown()
    }

    private func makeStore(_ model: FluidSpeechAssets.Model = .fluid, fetch: @escaping FluidSpeechAssets.Fetch) async -> FluidSpeechAssets.Store {
        let defaults = UserDefaults(suiteName: support.lastPathComponent)!
        let store = FluidSpeechAssets.Store(support: support, manifest: fixture, defaults: defaults, model: model, fetch: fetch)
        _ = await Task.detached { store.installedURL }.value
        return store
    }

    func testDeviceChoiceSurvivesVerificationAndRemovalResetsIt() async throws {
        let fetch: FluidSpeechAssets.Fetch = { _, target, _ in try Data("abc".utf8).write(to: target) }
        let store = await makeStore(fetch: fetch)
        XCTAssertEqual(store.status["engine"] as? String, "apple")
        XCTAssertFalse(store.select(.fluid))
        await store.download()?.value
        XCTAssertEqual(store.status["engine"] as? String, "fluid")
        // Simulate a verified installation from before this preference existed.
        UserDefaults.standard.removePersistentDomain(forName: support.lastPathComponent)
        let upgraded = await makeStore(fetch: fetch)
        XCTAssertEqual(upgraded.status["engine"] as? String, "fluid")
        XCTAssertTrue(upgraded.select(.apple))
        let reopened = await makeStore(fetch: fetch)
        XCTAssertEqual(reopened.status["engine"] as? String, "apple")
        XCTAssertEqual(reopened.installedURL?.path, root.path)
        XCTAssertTrue(reopened.select(.fluid))
        XCTAssertEqual(reopened.status["engine"] as? String, "fluid")
        await reopened.remove()?.value
        XCTAssertEqual(reopened.preference, .apple)
        await reopened.download()?.value
        XCTAssertEqual(reopened.status["engine"] as? String, "fluid")
        try FileManager.default.removeItem(at: root.appendingPathComponent("LICENSE"))
        XCTAssertEqual(reopened.status["engine"] as? String, "apple")
        XCTAssertFalse(reopened.select(.fluid))
    }

    func testModelsAreInstalledChosenAndRemovedIndependently() async throws {
        let fetch: FluidSpeechAssets.Fetch = { _, target, _ in try Data("abc".utf8).write(to: target) }
        let fluid = await makeStore(fetch: fetch)
        let nano = await makeStore(.nano, fetch: fetch)
        await fluid.download()?.value
        XCTAssertFalse(nano.select(.nano))
        await nano.download()?.value
        XCTAssertEqual(fluid.preference, .nano)
        XCTAssertEqual(nano.installedURL?.path,
                       support.appendingPathComponent("Ciaobot/CohereNano/cohere-transcribe-2.0-nano-coreml-8bit").path)
        await fluid.remove()?.value
        XCTAssertEqual(nano.preference, .nano, "Removing the other model must not change the choice")
        XCTAssertEqual(nano.status["engine"] as? String, "nano")
        await nano.remove()?.value
        XCTAssertEqual(nano.preference, .apple)
    }

    func testWarmUpOnlyAfterVerifiedInstallPublishesFluidChoice() async throws {
        let store = await makeStore { _, target, _ in try Data("abc".utf8).write(to: target) }
        let ready = expectation(description: "verified install ready for prewarm")
        await store.download(onInstalled: {
            XCTAssertEqual(store.preference, .fluid)
            XCTAssertNotNil(store.installedURL)
            ready.fulfill()
        })?.value
        await fulfillment(of: [ready], timeout: 1)
        await store.remove()?.value
        await store.download(onInstalled: { XCTFail("corrupt installation must not warm") },
                             using: { _, target, _ in try Data("bad".utf8).write(to: target) })?.value
        XCTAssertEqual(store.preference, .apple)
    }

    func testRejectsUntrustedPathsAndDuplicateNames() throws {
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try Data("abc".utf8).write(to: root.appendingPathComponent("LICENSE"))
        for path in ["../LICENSE", "/LICENSE", "./LICENSE", "LICENSE/", "a//b", "%2e%2e", "x\\y",
                     "LICENSE\n\(digest) 3 LICENSE"] {
            XCTAssertThrowsError(try FluidSpeechAssets.Entry.parse("\(digest) 3 \(path)"), path)
        }
    }

    func testInstallProgressExistingVerificationInvalidationRepairAndRemoval() async throws {
        let destination = root
        let store = await makeStore { _, target, report in
            XCTAssertFalse(FileManager.default.fileExists(atPath: destination.path))
            report(3)
            try Data("abc".utf8).write(to: target)
        }
        XCTAssertEqual(store.status["state"] as? String, "absent")
        let before = store.generation
        await store.download()?.value
        XCTAssertEqual(store.installedURL?.path, root.path)
        XCTAssertEqual(store.status["progress"] as? Double, 1)
        XCTAssertGreaterThan(store.generation, before)
        XCTAssertEqual(try root.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
        XCTAssertNil(store.download())

        let existing = await makeStore { _, target, _ in
            XCTAssertTrue(FileManager.default.fileExists(atPath: destination.path))
            try Data("abc".utf8).write(to: target)
        }
        XCTAssertEqual(existing.installedURL?.path, root.path)
        let installed = existing.generation
        try Data("bad".utf8).write(to: root.appendingPathComponent("LICENSE"), options: .atomic)
        XCTAssertNil(existing.installedURL)
        XCTAssertGreaterThan(existing.generation, installed)
        await existing.download()?.value
        XCTAssertTrue(FluidSpeechAssets.verify(root, manifest: fixture))
        let repaired = existing.generation
        await existing.remove()?.value
        XCTAssertGreaterThan(existing.generation, repaired)
        XCTAssertNil(existing.installedURL)
        XCTAssertEqual(existing.status["state"] as? String, "absent")
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: parent.path), [])
    }

    func testMetadataChangeKeepsInstallWhileChangedContentsRetireIt() async throws {
        let store = await makeStore { _, target, _ in try Data("abc".utf8).write(to: target) }
        await store.download()?.value
        let license = root.appendingPathComponent("LICENSE")
        let installed = store.generation
        let url = { await Task.detached { store.installedURL }.value }

        XCTAssertEqual(chmod(license.path, 0o600), 0)
        XCTAssertEqual(store.status["state"] as? String, "checking")
        XCTAssertEqual(store.status["engine"] as? String, "fluid")
        let kept = await url()
        XCTAssertEqual(kept?.path, root.path)
        XCTAssertEqual(store.status["state"] as? String, "installed")
        XCTAssertEqual(store.generation, installed)

        // The first off-main read waits for the check that it starts.
        XCTAssertEqual(chmod(license.path, 0o644), 0)
        let waited = await url()
        XCTAssertEqual(waited?.path, root.path)

        try Data("bad".utf8).write(to: license)
        let damaged = await url()
        XCTAssertNil(damaged)
        XCTAssertEqual(store.status["state"] as? String, "error")
        XCTAssertEqual(store.status["engine"] as? String, "apple")
        XCTAssertGreaterThan(store.generation, installed)
    }

    func testDroppedConnectionsRetryButOtherFailuresAndCancellationDoNot() async throws {
        var calls = 0
        try await FluidSpeechAssets.retrying(pause: .zero) {
            calls += 1
            if calls < 3 { throw URLError(.networkConnectionLost) }
        }
        XCTAssertEqual(calls, 3)
        for (code, expected) in [(URLError.Code.networkConnectionLost, 3), (.badServerResponse, 1), (.cancelled, 1)] {
            calls = 0
            do {
                try await FluidSpeechAssets.retrying(pause: .zero) { calls += 1; throw URLError(code) }
                XCTFail("expected a failure")
            } catch { XCTAssertEqual((error as? URLError)?.code, code) }
            XCTAssertEqual(calls, expected)
        }
    }

    func testOnlyInitiatingServerCanCancelItsCurrentTransfer() async throws {
        let owner = UUID(), other = UUID()
        let store = await makeStore { _, _, _ in try await Task.sleep(for: .seconds(30)) }
        let first = try XCTUnwrap(store.download(owner: owner))
        let token = try XCTUnwrap(store.cancellationToken(for: owner))
        XCTAssertNil(store.cancellationToken(for: other))
        store.cancel(owner: other, token: token)
        store.cancel()
        XCTAssertFalse(first.isCancelled)
        store.cancel(owner: owner, token: token)
        await first.value
        XCTAssertNil(store.cancellationToken(for: owner))
        let next = try XCTUnwrap(store.download(owner: owner))
        let fresh = try XCTUnwrap(store.cancellationToken(for: owner))
        XCTAssertNotEqual(fresh, token)
        store.cancel(owner: owner, token: token)
        XCTAssertFalse(next.isCancelled)
        store.cancel(owner: owner, token: fresh)
        await next.value
        XCTAssertEqual(store.status["state"] as? String, "absent")
    }

    func testCancelDuringTransfer() async throws {
        let started = expectation(description: "partial transfer")
        let store = await makeStore { _, target, report in
            try Data("a".utf8).write(to: target)
            report(1)
            started.fulfill()
            try await Task.sleep(for: .seconds(30))
        }
        let task = try XCTUnwrap(store.download(onInstalled: { XCTFail("cancelled transfer must not warm") }))
        await fulfillment(of: [started], timeout: 5)
        XCTAssertEqual(store.status["state"] as? String, "downloading")
        XCTAssertEqual(store.status["progress"] as? Double, 1.0 / 6)
        XCTAssertNil(store.download())
        XCTAssertNil(store.remove())
        let observer = await makeStore { _, _, _ in XCTFail("unexpected download") }
        XCTAssertEqual(observer.status["state"] as? String, "absent")
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: parent.path).count, 1)
        store.cancel()
        await task.value
        XCTAssertEqual(store.status["state"] as? String, "absent")
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: parent.path), [])
    }

    func testFailedVerificationNeverPublishesAndCanRetry() async throws {
        let flag = support.appendingPathComponent("retry")
        let store = await makeStore { entry, target, _ in
            let corrupt = entry.name == "LICENSE" && !FileManager.default.fileExists(atPath: flag.path)
            try Data((corrupt ? "bad" : "abc").utf8).write(to: target)
        }
        await store.download()?.value
        XCTAssertEqual(store.status["state"] as? String, "error")
        XCTAssertEqual(store.status["canRemove"] as? Bool, false)
        XCTAssertNil(store.installedURL)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: parent.path), [])
        try Data().write(to: flag)
        await store.download()?.value
        XCTAssertEqual(store.installedURL?.path, root.path)
    }

    func testReclaimsOnlyAbandonedModelStagesOnVerificationAndRetry() async throws {
        let files = FileManager.default
        func stage(_ name: String = ".download-\(UUID())", file: String = "LICENSE") throws -> URL {
            let url = parent.appendingPathComponent(name)
            try files.createDirectory(at: url, withIntermediateDirectories: true)
            try Data("partial".utf8).write(to: url.appendingPathComponent(file))
            return url
        }
        let abandoned = try stage()
        let active = try stage()
        let unrelated = try stage(file: "personal.txt")
        let invalidName = try stage(".download-keep")
        let link = parent.appendingPathComponent(".download-\(UUID())")
        try files.createSymbolicLink(at: link, withDestinationURL: invalidName)
        let fd = open(active.path, O_RDONLY | O_DIRECTORY)
        XCTAssertGreaterThanOrEqual(fd, 0)
        defer { close(fd) }
        XCTAssertEqual(flock(fd, LOCK_EX | LOCK_NB), 0)
        let store = await makeStore { _, _, _ in throw URLError(.notConnectedToInternet) }
        XCTAssertFalse(files.fileExists(atPath: abandoned.path))
        XCTAssertTrue(files.fileExists(atPath: active.path))
        await store.download()?.value
        XCTAssertEqual(store.status["state"] as? String, "error")
        XCTAssertTrue(files.fileExists(atPath: active.path))
        XCTAssertEqual(flock(fd, LOCK_UN), 0)
        await store.download()?.value
        XCTAssertFalse(files.fileExists(atPath: active.path))
        XCTAssertEqual(try Data(contentsOf: unrelated.appendingPathComponent("personal.txt")), Data("partial".utf8))
        XCTAssertEqual(try Data(contentsOf: link.appendingPathComponent("LICENSE")), Data("partial".utf8))
    }

    func testDamagedInstallCanBeRemovedButUnrelatedDataBlocksRepairAndRemoval() async throws {
        let files = FileManager.default
        try files.createDirectory(at: root, withIntermediateDirectories: true)
        try Data("broken".utf8).write(to: root.appendingPathComponent("LICENSE"))
        let store = await makeStore { _, _, _ in XCTFail("unexpected download") }
        XCTAssertEqual(store.status["state"] as? String, "error")
        XCTAssertEqual(store.status["canRemove"] as? Bool, true)
        let other = root.appendingPathComponent("personal.txt")
        try Data("keep".utf8).write(to: other)
        XCTAssertEqual(store.status["canRemove"] as? Bool, false)
        await store.remove()?.value
        await store.download()?.value
        XCTAssertEqual(try Data(contentsOf: other), Data("keep".utf8))
        try files.removeItem(at: other)
        await store.remove()?.value
        XCTAssertEqual(store.status["state"] as? String, "absent")
        XCTAssertFalse(files.fileExists(atPath: root.path))
    }

    func testLinkedParentCannotRedirectInstallOrRemoval() async throws {
        let files = FileManager.default
        try files.createDirectory(at: support, withIntermediateDirectories: true)
        try files.createSymbolicLink(at: support.appendingPathComponent("Ciaobot"), withDestinationURL: support)
        let store = await makeStore { _, _, _ in XCTFail("unexpected download") }
        await store.download()?.value
        await store.remove()?.value
        XCTAssertEqual(store.status["state"] as? String, "error")
        XCTAssertEqual(try files.contentsOfDirectory(atPath: support.path), ["Ciaobot"])
    }

    func testPinnedManifestIncludesWeightsAndLicense() throws {
        let manifest = try XCTUnwrap(FluidSpeechAssets.manifest(.fluid))
        XCTAssertEqual(manifest.split(separator: "\n").count, 25)
        for file in ["Encoder.mlmodelc/weights/weight.bin", "NOTICE", "LICENSE"] {
            XCTAssertTrue(manifest.contains(" \(file)\n"))
        }
        let nano = try XCTUnwrap(FluidSpeechAssets.manifest(.nano))
        for file in ["CohereDecoderStep.mlmodelc/weights/weight.bin", "cohere_v2.json", "NOTICE", "LICENSE"] {
            XCTAssertTrue(nano.contains(" \(file)\n"))
        }
    }

    func testRejectsMissingSameSizeCorruptAndLinkedWeights() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let weights = root.appendingPathComponent("Encoder.mlmodelc/weight.bin")
        try FileManager.default.createDirectory(at: weights.deletingLastPathComponent(),
                                                withIntermediateDirectories: true)
        let manifest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad 3 Encoder.mlmodelc/weight.bin"
        XCTAssertFalse(FluidSpeechAssets.verify(root, manifest: manifest))
        try Data("abc".utf8).write(to: weights)
        XCTAssertTrue(FluidSpeechAssets.verify(root, manifest: manifest))
        try Data("abd".utf8).write(to: weights)
        XCTAssertFalse(FluidSpeechAssets.verify(root, manifest: manifest))
        try Data("abc".utf8).write(to: weights)
        let actual = root.appendingPathComponent("other")
        try FileManager.default.moveItem(at: weights.deletingLastPathComponent(), to: actual)
        try FileManager.default.createSymbolicLink(at: weights.deletingLastPathComponent(),
                                                   withDestinationURL: actual)
        XCTAssertFalse(FluidSpeechAssets.verify(root, manifest: manifest))
    }
}
