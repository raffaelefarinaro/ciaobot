import XCTest
@testable import CiaobotMac

final class ConnectingViewTests: XCTestCase {
    func testRingMarkClosesHoldsOpensAndHoldsOnTheIOSCycle() {
        let origin = Date(timeIntervalSinceReferenceDate: 0)
        let close = 1.3
        let hold = 0.35
        let period = 2 * (close + hold)

        XCTAssertEqual(RingMark.progress(at: origin), 0, accuracy: 0.0001)
        XCTAssertEqual(RingMark.progress(at: origin.addingTimeInterval(close / 2)), 0.5, accuracy: 0.0001)
        XCTAssertEqual(RingMark.progress(at: origin.addingTimeInterval(close)), 1, accuracy: 0.0001)
        XCTAssertEqual(RingMark.progress(at: origin.addingTimeInterval(close + hold / 2)), 1, accuracy: 0.0001)
        XCTAssertEqual(RingMark.progress(at: origin.addingTimeInterval(close + hold + close / 2)), 0.5, accuracy: 0.0001)
        XCTAssertEqual(RingMark.progress(at: origin.addingTimeInterval(2 * close + hold + hold / 2)), 0, accuracy: 0.0001)
        XCTAssertEqual(RingMark.progress(at: origin.addingTimeInterval(period)), 0, accuracy: 0.0001)
    }

    func testOriginHostAndPortOmitsDefaultPortsAndKeepsIPv6Brackets() throws {
        XCTAssertEqual(try XCTUnwrap(Origin("https://example.com")).hostAndPort, "example.com")
        XCTAssertEqual(try XCTUnwrap(Origin("https://example.com:443")).hostAndPort, "example.com")
        XCTAssertEqual(try XCTUnwrap(Origin("https://example.com:8443")).hostAndPort, "example.com:8443")
        XCTAssertEqual(try XCTUnwrap(Origin("http://127.0.0.1:8443")).hostAndPort, "127.0.0.1:8443")
        XCTAssertEqual(try XCTUnwrap(Origin("http://[::1]:8443")).hostAndPort, "[::1]:8443")
        XCTAssertEqual(try XCTUnwrap(Origin("https://[2001:db8::1]")).hostAndPort, "[2001:db8::1]")
    }
}
