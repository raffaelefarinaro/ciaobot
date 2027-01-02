import XCTest
import WebKit
@testable import CiaobotMac

final class DictationModelBridgeTests: XCTestCase {
    func testOnlyVoiceSettingsAndFixedOperations() throws {
        let settings = try XCTUnwrap(URL(string: "https://host.example/settings/advanced#voice-models"))
        for op in ["status", "download", "cancel", "remove", "apple", "fluid",
                   "nano", "download-nano", "cancel-nano", "remove-nano"] {
            XCTAssertEqual(DictationModelOperation.request(["op": op], at: settings)?.rawValue, op)
            XCTAssertNil(DictationModelOperation.request(["op": op, "engine": "fluid"], at: settings))
            for path in ["/quick", "/settings/advanced", "/chat#voice-models", "/settings/advanced#other"] {
                XCTAssertNil(DictationModelOperation.request(["op": op], at: URL(string: path)))
            }
        }
        XCTAssertNil(DictationModelOperation.request(["op": "download", "url": "https://example.org"], at: settings))
        XCTAssertNil(DictationModelOperation.request(["op": "remove", "path": "other"], at: settings))
        XCTAssertNil(DictationModelOperation.request(["op": "install"], at: settings))
    }

    func testMutationsAreLimitedToTheirOwnState() {
        XCTAssertTrue(DictationModelOperation.remove.allowed(in: "error", canRemove: true))
        XCTAssertFalse(DictationModelOperation.remove.allowed(in: "downloading", canRemove: true))
        for state in ["checking", "absent", "downloading", "installed", "removing", "error", "other"] {
            XCTAssertEqual(DictationModelOperation.download.allowed(in: state), ["absent", "error"].contains(state))
            XCTAssertEqual(DictationModelOperation.cancel.allowed(in: state), state == "downloading")
            XCTAssertEqual(DictationModelOperation.remove.allowed(in: state), state == "installed")
            XCTAssertEqual(DictationModelOperation.apple.allowed(in: state), state == "installed")
            XCTAssertEqual(DictationModelOperation.fluid.allowed(in: state), state == "installed")
            for (nano, fluid) in [(DictationModelOperation.nano, DictationModelOperation.fluid), (.downloadNano, .download),
                                  (.cancelNano, .cancel), (.removeNano, .remove)] {
                XCTAssertEqual(nano.allowed(in: state), fluid.allowed(in: state))
                XCTAssertEqual(nano.model, .nano)
                XCTAssertEqual(fluid.model, .fluid)
            }
        }
    }

    @MainActor
    func testEachMacAnswerSettlesOneStatusReadAndTheNextAsksAgain() {
        var poll = MacInventoryPoll()
        XCTAssertTrue(poll.pending(asking: false, downloading: false, at: 0))
        XCTAssertTrue(poll.pending(asking: true, downloading: false, at: 1))
        poll.answered(at: 1.5)
        XCTAssertFalse(poll.pending(asking: false, downloading: false, at: 2))
        XCTAssertTrue(poll.pending(asking: false, downloading: false, at: 3), "Recheck must ask the Mac again")
        poll.answered(at: 3.5)
        XCTAssertTrue(poll.pending(asking: false, downloading: false, at: 60), "An old answer is not news")
    }

    func testDownloadProgressDoesNotKeepAskingTheMac() {
        var poll = MacInventoryPoll()
        XCTAssertTrue(poll.pending(asking: false, downloading: true, at: 0))
        poll.answered(at: 1)
        XCTAssertFalse(poll.pending(asking: false, downloading: true, at: 1))
        XCTAssertFalse(poll.pending(asking: false, downloading: true, at: 2))
        XCTAssertTrue(poll.pending(asking: false, downloading: false, at: 3))
    }

    func testTrustedClickListenerIsIsolatedAndMainFrameOnly() throws {
        let controller = WKUserContentController()
        let bridge = DictationModelBridge.install(in: controller) { _, _ in false }
        #if arch(arm64)
        if #available(macOS 15, *) {
            XCTAssertNotNil(bridge)
            let script = try XCTUnwrap(controller.userScripts.first)
            XCTAssertTrue(script.isForMainFrameOnly)
            XCTAssertTrue(script.source.contains("event.isTrusted"))
            XCTAssertTrue(script.source.contains("button[data-dictation-op]"))
            XCTAssertEqual(script.injectionTime, .atDocumentStart)
        }
        #else
        XCTAssertNil(bridge)
        #endif
    }
}
