import FluidAudio
import Foundation

/// Cache only model assets. The manager and its vocabulary belong to one recording.
actor VoiceBoosting {
    private var assets: (models: CtcModels, tokenizer: CtcTokenizer)?

    // configureVocabularyBoosting also reads its tokenizer from this exact directory.
    private static let directory = CtcModels.defaultCacheDirectory(for: .ctc110m)

    static func available() -> Bool {
        #if DEBUG
        // The pinned FluidAudio rescorer prints terms and transcript to stderr in DEBUG.
        false
        #else
        CtcModels.modelsExist(at: directory) && ["tokenizer.json", "tokenizer_config.json"].allSatisfy {
            FileManager.default.isReadableFile(atPath: directory.appendingPathComponent($0).path)
        }
        #endif
    }

    func configure(_ manager: AsrManager, vocabulary: [String]) async {
        guard Self.available() else { return }
        do {
            if assets == nil {
                let tokenizer = try await CtcTokenizer.load(from: Self.directory)
                try Task.checkCancellation()
                let models = try await CtcModels.loadDirect(from: Self.directory, variant: .ctc110m)
                guard !models.vocabulary.isEmpty else { return }
                assets = (models, tokenizer)
            }
            guard let assets, !Task.isCancelled,
                  let context = Self.context(vocabulary, encode: assets.tokenizer.encode) else { return }
            try await manager.configureVocabularyBoosting(vocabulary: context, ctcModels: assets.models)
        } catch {
            // Configuration mutates the manager before it can throw. Inference-time
            // rescoring failures already return the original result in FluidAudio.
            await manager.disableVocabularyBoosting()
        }
    }

    static func context(_ vocabulary: [String], encode: (String) -> [Int]) -> CustomVocabularyContext? {
        var seen = Set<String>()
        var terms: [CustomVocabularyTerm] = []
        for value in vocabulary {
            let text = value.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty, text.count <= 100, seen.insert(text.lowercased()).inserted else { continue }
            let ids = encode(text)
            guard !ids.isEmpty else { continue }
            terms.append(CustomVocabularyTerm(text: text, ctcTokenIds: ids))
            if terms.count == 128 { break }
        }
        // The default 0.52 replaced unrelated English and Italian phrases with short product names.
        return terms.isEmpty ? nil : CustomVocabularyContext(terms: terms, minSimilarity: 0.70)
    }
}
