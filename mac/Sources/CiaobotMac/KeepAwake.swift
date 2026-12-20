import Foundation
import IOKit.pwr_mgt

/// One assertion per app, independent of window and server lifetimes.
@MainActor
final class KeepAwake {
    private static let key = "CiaobotKeepAwake"
    private let defaults: UserDefaults
    private let acquire: () -> IOPMAssertionID?
    private let release: (IOPMAssertionID) -> Bool
    private var assertion: IOPMAssertionID?
    var active: Bool { assertion != nil }

    convenience init(defaults: UserDefaults) {
        self.init(defaults: defaults, acquire: {
            var id: IOPMAssertionID = 0
            let result = IOPMAssertionCreateWithName(
                kIOPMAssertionTypePreventUserIdleSystemSleep as CFString,
                IOPMAssertionLevel(kIOPMAssertionLevelOn),
                "Keep this Mac awake for Ciaobot schedules" as CFString, &id
            )
            return result == kIOReturnSuccess ? id : nil
        }, release: { IOPMAssertionRelease($0) == kIOReturnSuccess })
    }

    init(defaults: UserDefaults, acquire: @escaping () -> IOPMAssertionID?,
         release: @escaping (IOPMAssertionID) -> Bool) {
        self.defaults = defaults
        self.acquire = acquire
        self.release = release
        if defaults.bool(forKey: Self.key) {
            assertion = acquire()
            // Don't silently reactivate a switch shown as off on a later launch.
            if !active { defaults.removeObject(forKey: Self.key) }
        }
    }

    func setEnabled(_ on: Bool) -> Bool {
        guard on != active else { return true }
        if on {
            guard let id = acquire() else { return false }
            assertion = id
        } else {
            stop()
            guard !active else { return false }
        }
        defaults.set(on, forKey: Self.key)
        return true
    }

    /// Quitting releases the assertion without changing the next launch.
    func stop() {
        if let assertion, release(assertion) { self.assertion = nil }
    }
}
