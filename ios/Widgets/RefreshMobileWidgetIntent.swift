import AppIntents

/// Completing an interactive widget button requests a fresh timeline for
/// that instance. Let its provider do the fetch with its own configuration;
/// reloading the entire kind here would fetch every other server too.
struct RefreshMobileWidgetIntent: AppIntent {
    static var title: LocalizedStringResource = "Refresh"
    static var isDiscoverable: Bool { false }

    func perform() async throws -> some IntentResult {
        .result()
    }
}
