import XCTest
@testable import CiaobotMac

@MainActor
final class KeepAwakeTests: XCTestCase {
    func testOneAssertionAcrossWindowChangesAndRestoreOnRelaunch() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        var acquisitions: UInt32 = 0
        var releases: [UInt32] = []
        func launch() -> KeepAwake {
            KeepAwake(defaults: defaults, acquire: {
                acquisitions += 1
                return acquisitions
            }, release: { releases.append($0); return true })
        }
        let first = launch()
        XCTAssertFalse(first.active)
        XCTAssertEqual(acquisitions, 0)
        XCTAssertTrue(first.setEnabled(true))
        XCTAssertTrue(first.setEnabled(true))
        XCTAssertEqual(acquisitions, 1)
        first.stop()
        first.stop()
        XCTAssertEqual(releases, [1])
        let next = launch()
        XCTAssertTrue(next.active)
        XCTAssertTrue(next.setEnabled(false))
        XCTAssertTrue(next.setEnabled(false))
        XCTAssertEqual(releases, [1, 2])
        XCTAssertFalse(launch().active)
    }

    func testFailedChangesPreserveActualState() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        var allow = false
        let power = KeepAwake(defaults: defaults, acquire: { allow ? 3 : nil }, release: { _ in false })
        XCTAssertFalse(power.setEnabled(true))
        XCTAssertFalse(power.active)
        allow = true
        XCTAssertTrue(power.setEnabled(true))
        XCTAssertFalse(power.setEnabled(false))
        XCTAssertTrue(power.active)
    }
}
