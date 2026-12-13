import Speech

/// Apple may revise a phrase, start a new one after a pause, or return
/// several phrases together at endAudio. Keep one buffer per recognition task.
struct VoiceTranscript {
    struct Hypothesis {
        let text: String
        let start: Double?
        let end: Double?
        let settled: Bool
    }

    private var phrases: [Hypothesis] = []

    mutating func update(_ result: SFSpeechRecognitionResult, text: String? = nil) -> String {
        update(Hypothesis(result), text: text)
    }

    mutating func update(_ hypothesis: Hypothesis, text: String? = nil) -> String {
        update(text ?? hypothesis.text, start: hypothesis.start, end: hypothesis.end, settled: hypothesis.settled)
    }

    private var combined: String { phrases.map(\.text).joined(separator: " ") }

    mutating func update(_ raw: String, start: Double?, end: Double?, settled: Bool = false) -> String {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return combined }
        if let last = phrases.last {
            if let start, let previousStart = last.start, let previousEnd = last.end,
               previousEnd > previousStart, let end, end > start {
                // A cumulative correction can span multiple earlier phrases.
                while let prior = phrases.last, let boundary = prior.end, boundary > start + 0.02 {
                    phrases.removeLast()
                }
            } else {
                // Some on-device partials carry no segment timings. Only a
                // settled hypothesis can mark a phrase boundary in that case.
                let words = text.lowercased()
                if words.hasPrefix(combined.lowercased()) {
                    phrases.removeAll()
                } else if !last.settled || words.hasPrefix(last.text.lowercased()) {
                    phrases.removeLast()
                }
            }
        }
        phrases.append(Hypothesis(text: text, start: start, end: end, settled: settled))
        return combined
    }
}

extension VoiceTranscript.Hypothesis {
    init(_ result: SFSpeechRecognitionResult) {
        let best = result.bestTranscription
        text = best.formattedString
        start = best.segments.first?.timestamp
        end = best.segments.last.map { $0.timestamp + $0.duration }
        settled = result.speechRecognitionMetadata != nil
    }
}
