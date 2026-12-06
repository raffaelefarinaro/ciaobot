import Foundation

/// Bounds and cleans untrusted server text before it reaches AppKit. Chat
/// titles and workspace names are data from the selected server, not trusted
/// menu structure: line breaks, control/format characters, bidi overrides, and
/// invisible separators are removed so a title cannot forge another menu row
/// or reorder its neighbours.
public enum NativeDisplayText {
    public static func sanitize(_ raw: String, limit: Int, fallback: String) -> String {
        var output = String.UnicodeScalarView()
        var lastWasSpace = true
        for scalar in raw.unicodeScalars {
            let category = scalar.properties.generalCategory
            if category == .format { continue }
            if category == .spaceSeparator || CharacterSet.whitespacesAndNewlines.contains(scalar) {
                if !lastWasSpace {
                    output.append(" ")
                    lastWasSpace = true
                }
                continue
            }
            if category == .control || category == .lineSeparator || category == .paragraphSeparator || category == .surrogate {
                continue
            }
            output.append(scalar)
            lastWasSpace = false
        }
        let cleaned = String(output).trimmingCharacters(in: .whitespacesAndNewlines)
        // Bound the scalar count as well as the grapheme count. A single
        // grapheme can contain thousands of combining marks, so a character
        // limit alone would still let an untrusted title carry a large string.
        let maxScalars = max(1, limit * 8)
        let scalarBounded: String
        if cleaned.unicodeScalars.count > maxScalars {
            var view = String.UnicodeScalarView()
            for scalar in cleaned.unicodeScalars.prefix(maxScalars) {
                view.append(scalar)
            }
            scalarBounded = String(view)
        } else {
            scalarBounded = cleaned
        }
        let base = scalarBounded.isEmpty ? fallback : scalarBounded
        let clipped = clip(base, limit: limit)
        return clipped.isEmpty ? fallback : clipped
    }

    public static func clip(_ text: String, limit: Int) -> String {
        let bounded = max(1, limit)
        guard text.count > bounded else { return text }
        let end = text.index(text.startIndex, offsetBy: bounded - 1)
        return String(text[..<end]) + "…"
    }
}
