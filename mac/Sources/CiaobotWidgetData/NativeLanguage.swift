import Foundation

/// The language of native text: the apps, their widgets and Share extensions.
///
/// The PWA owns the choice (Settings → Interface language) and reports it to
/// the app, which keeps it in the App Group for the extensions. Without a
/// choice, native text follows the system's preferred languages, like the
/// PWA's Auto. Text the system draws itself (the widget gallery, Edit Widget,
/// Shortcuts, permission prompts) always follows the system.
public enum NativeLanguage {
    public static let supported = ["en", "it", "de", "fr", "es", "tr"]
    /// The page's message: a supported code, or "auto".
    public static let messageName = "ciaobotLanguage"
    /// Posted by the Mac app when native text must be redrawn.
    public static let changed = Notification.Name("CiaobotNativeLanguageChanged")

    /// This process's last reported choice. Builds without an App Group have
    /// only this, until the page reports again.
    private static var reported: String?
    private static let lock = NSLock()

    /// The fixed choice, or nil on Auto.
    public static var choice: String? {
        lock.lock()
        let value = reported
        lock.unlock()
        let saved = value ?? file().flatMap { try? String(contentsOf: $0, encoding: .utf8) }
        return saved.flatMap { supported.contains($0) ? $0 : nil }
    }

    /// Records the page's report. True when native text must be redrawn.
    public static func report(_ body: Any) -> Bool {
        guard let value = body as? String, value == "auto" || supported.contains(value) else { return false }
        let before = current
        lock.lock()
        reported = value
        lock.unlock()
        if let url = file(), (try? String(contentsOf: url, encoding: .utf8)) != value {
            try? value.write(to: url, atomically: true, encoding: .utf8)
        }
        return current != before
    }

    public static var current: String {
        choice ?? system(Locale.preferredLanguages)
    }

    public static func system(_ preferences: [String]) -> String {
        for tag in preferences {
            if let code = Locale(identifier: tag).language.languageCode?.identifier, supported.contains(code) { return code }
        }
        return "en"
    }

    /// Dates and relative times beside translated text. Keeps the device's
    /// region when its language is the one shown.
    public static var locale: Locale {
        let code = current
        // The device's own locale also carries its 12- or 24-hour choice.
        if Locale.current.language.languageCode?.identifier == code { return .current }
        return Locale.preferredLanguages.map(Locale.init(identifier:))
            .first { $0.language.languageCode?.identifier == code } ?? Locale(identifier: code)
    }

    static func text(_ english: String, language: String, in bundle: Bundle) -> String {
        guard language != "en", let path = bundle.path(forResource: language, ofType: "lproj"),
              let messages = Bundle(path: path) else { return english }
        return messages.localizedString(forKey: english, value: english, table: nil)
    }

    private static func file(in bundle: Bundle = .main) -> URL? {
        let group = ["CiaobotAppGroup", "CiaobotWidgetAppGroup"].lazy
            .compactMap { bundle.object(forInfoDictionaryKey: $0) as? String }.first
        return group.flatMap { FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: $0) }?
            .appendingPathComponent("interface-language", isDirectory: false)
    }
}

/// Translates `english`, the key in `mac/Localization/*.lproj/Localizable.strings`,
/// then fills its `{name}` placeholders, as the PWA's `t()` does. Pass a string
/// literal: `tests/test_native_strings.py` checks each one has translations.
public func tr(_ english: String, _ values: [String: CustomStringConvertible] = [:]) -> String {
    let template = NativeLanguage.text(english, language: NativeLanguage.current, in: .main)
    return NativeLanguage.fill(template, values)
}

extension NativeLanguage {
    /// One pass, so a value that itself contains `{name}` stays as written.
    static func fill(_ template: String, _ values: [String: CustomStringConvertible]) -> String {
        guard !values.isEmpty else { return template }
        var output = ""
        var rest = template[...]
        while let open = rest.firstIndex(of: "{") {
            output += rest[..<open]
            rest = rest[open...]
            guard let close = rest.firstIndex(of: "}"),
                  let value = values[String(rest[rest.index(after: open)..<close])] else {
                output.append("{")
                rest = rest.dropFirst()
                continue
            }
            output += value.description
            rest = rest[rest.index(after: close)...]
        }
        return output + rest
    }
}
