import Foundation

/// Only recognizer text can trigger an edit. Replacements are always literal.
enum VoiceTextProcessor {
    static func process(_ text: String, aliases: [String: String], spokenEdits: Bool = true) async -> String {
        let input = spokenEdits ? edited(text) : text
        guard !input.isEmpty else { return "" }
        var names = ["chowbot": "Ciaobot", "ciao bot": "Ciaobot", "chalbot": "Ciaobot"]
        for (key, value) in aliases { names[key.lowercased()] = value }
        let alternatives = names.keys.sorted { $0.count > $1.count }
            .map(NSRegularExpression.escapedPattern(for:)).joined(separator: "|")
        guard let regex = try? NSRegularExpression(pattern: #"(?<!\w)(?:"# + alternatives + #")(?!\w)"#,
                                                    options: .caseInsensitive) else { return input }
        var output = input
        for match in regex.matches(in: input, range: NSRange(input.startIndex..., in: input)).reversed() {
            guard let range = Range(match.range, in: input),
                  let value = names[input[range].lowercased()],
                  let target = Range(match.range, in: output) else { continue }
            output.replaceSubrange(target, with: value)
        }
        return output
    }

    private static let phrases = try! NSRegularExpression(pattern: #".+?(?:[.!?,;:]+(?=\s|$)|\n+|$)"#,
                                                          options: .dotMatchesLineSeparators)
    static func edited(_ text: String) -> String {
        var kept: [String] = []
        var changed = false
        for match in phrases.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
            guard let range = Range(match.range, in: text) else { continue }
            let part = text[range].trimmingCharacters(in: .whitespacesAndNewlines)
            guard !part.isEmpty else { continue }
            let cue = part.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ".!,;:"))
            guard !kept.isEmpty else { kept.append(part); continue }
            switch cue {
            case "delete the rest":
                return kept.joined(separator: " ")
            case "delete the last phrase", "delete last phrase", "scratch that":
                kept.removeLast()
            case "delete the last sentence", "delete last sentence":
                kept.removeLast()
                while let end = kept.last?.last, !".!?".contains(end) { kept.removeLast() }
            case "delete everything till here", "delete everything until here", "delete everything up to here",
                 "delete everything so far", "delete all till here", "delete all up to here":
                kept.removeAll()
            default:
                kept.append(part)
                continue
            }
            changed = true
        }
        return changed ? kept.joined(separator: " ") : text
    }
}
