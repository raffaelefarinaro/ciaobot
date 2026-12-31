import Foundation

enum VoiceEndpointAssets {
    private static let root = (Bundle.main.resourceURL ?? Bundle.main.bundleURL)
        .appendingPathComponent("VoiceEndpoint")
    static let smartTurn = root.appendingPathComponent("smart_turn.mlmodelc")
    static let silero = root.appendingPathComponent("silero-vad-unified-256ms-v6.0.0.mlmodelc")
    static let available = [smartTurn, silero].allSatisfy { model in
        ["coremldata.bin", "model.mil", "weights/weight.bin"].allSatisfy {
            FileManager.default.isReadableFile(atPath: model.appendingPathComponent($0).path)
        }
    }
}
