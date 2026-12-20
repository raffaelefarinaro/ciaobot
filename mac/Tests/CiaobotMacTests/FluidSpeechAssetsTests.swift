import XCTest
@testable import CiaobotMac

final class FluidSpeechAssetsTests: XCTestCase {
    func testPinnedManifestIncludesWeightsAndLicense() throws {
        let manifest = try XCTUnwrap(FluidSpeechAssets.manifest)
        XCTAssertEqual(manifest.split(separator: "\n").count, 25)
        for file in ["Encoder.mlmodelc/weights/weight.bin", "NOTICE", "LICENSE"] {
            XCTAssertTrue(manifest.contains(" \(file)\n"))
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
