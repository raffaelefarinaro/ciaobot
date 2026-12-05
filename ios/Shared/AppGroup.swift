import Foundation

/// The App Group shared by the app, the widgets and the share extension.
/// The identifier comes from the signed bundle's Info.plist, so a build
/// without the group (an unsigned one) stores nothing shared.
enum AppGroup {
    static var identifier: String? {
        Bundle.main.object(forInfoDictionaryKey: "CiaobotAppGroup") as? String
    }

    static var defaults: UserDefaults {
        identifier.flatMap(UserDefaults.init(suiteName:)) ?? .standard
    }

    static var containerURL: URL? {
        identifier.flatMap { FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: $0) }
    }
}
