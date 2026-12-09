import Foundation

/// Shared with the iOS app and its share extension (ios/project.yml compiles
/// this file into both), so a chat started from a Share menu gets the same
/// title on either platform.
public enum ShareTitle {
    /// A chat title from the first line of what was sent, like the PWA's
    /// provisional title, bounded so a pasted page cannot become a title.
    public static func make(from text: String, fallback: String = "From iPhone") -> String {
        let line = text.split(whereSeparator: \.isNewline).first.map(String.init)?
            .trimmingCharacters(in: .whitespaces) ?? ""
        guard !line.isEmpty else { return fallback }
        return line.count > 60 ? String(line.prefix(59)) + "…" : line
    }
}
