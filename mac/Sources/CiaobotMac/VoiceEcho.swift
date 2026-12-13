/// Match the recognizer's cumulative hypotheses against the reply. The
/// speaker may leak into the mic halfway through a sentence, and Apple can
/// omit words or spell numbers differently from the synthesizer.
struct VoiceEcho {
    private let reply: [String]
    private var prefix: [String] = []
    private(set) var isEcho = false

    init(reply: String) {
        self.reply = Self.tokens(reply).map { $0.lowercased() }
    }

    private static func tokens(_ text: String) -> [Substring] {
        text.split { !$0.isLetter && !$0.isNumber }
    }

    // Require two matching anchors before trimming. Allow up to two missing
    // words on either side, but never skip across a new sentence of user input.
    private func matchedPrefix(_ words: [String], from offset: Int) -> Int {
        guard words.count >= offset + 2 else { return 0 }
        var best = 0
        for start in reply.indices where reply[start] == words[offset] {
            var i = start + 1, j = offset + 1
            while i < reply.count && j < words.count {
                if reply[i] == words[j] {
                    i += 1
                    j += 1
                } else if let next = reply[i...].prefix(3).firstIndex(of: words[j]) {
                    i = next + 1
                    j += 1
                } else if j + 1 < words.count,
                          let next = reply[i...].prefix(3).firstIndex(of: words[j + 1]) {
                    i = next + 1
                    j += 2
                } else { break }
            }
            if j > offset + 1 { best = max(best, j) }
            if best == words.count { break }
        }
        return best
    }

    mutating func filter(_ text: String) -> String? {
        let words = Self.tokens(text).map { $0.lowercased() }
        var count = matchedPrefix(words, from: 0)
        // A clipped opening word can be wrong. Require stronger evidence
        // before discarding it (e.g. don't suppress "wait a second").
        if count == 0, words.count >= 4 {
            let clipped = matchedPrefix(words, from: 1)
            if clipped >= 4 { count = clipped }
        }
        prefix = Array(words.prefix(count))
        isEcho = count > 0 && words.count - count < 2
            || words.count == 1 && reply.contains(words[0])
        guard words.count - count >= 2 else { return nil }
        return transcript(text)
    }

    /// After promotion remove only the established echo, not additional user
    /// words that happen to occur in the reply.
    func transcript(_ text: String) -> String {
        guard !prefix.isEmpty else { return text }
        let tokens = Self.tokens(text)
        guard tokens.prefix(prefix.count).map({ $0.lowercased() }) == prefix else { return text }
        return tokens.count > prefix.count ? String(text[tokens[prefix.count].startIndex...]) : ""
    }
}
