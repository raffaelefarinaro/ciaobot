import XCTest
@testable import Ciaobot

final class VoiceTests: XCTestCase {
    func testFinishDuringPermissionDoesNotWaitForAudio() {
        var phase = DictationPhase.authorizing
        XCTAssertEqual(phase.finish(at: .now), .completeEmpty)
    }

    func testRepeatedFinishPreservesPendingTranscript() {
        let start = ContinuousClock.now
        var phase = DictationPhase.recording(started: start)
        XCTAssertEqual(phase.finish(at: start), .endAudio)
        XCTAssertEqual(phase.finish(at: start + .seconds(3)), .waitForResult)
        XCTAssertNil(phase.partial("late", at: start + .seconds(4)))
        XCTAssertEqual(phase.deadline, start + .seconds(8))
    }

    func testSilenceResetsWithoutExtendingRecordingLimit() {
        let start = ContinuousClock.now
        var phase = DictationPhase.recording(started: start)
        XCTAssertEqual(phase.deadline, start + .seconds(60))
        XCTAssertEqual(phase.partial("one", at: start), start + .milliseconds(1600))
        XCTAssertEqual(phase.partial("one two", at: start + .seconds(1)), start + .milliseconds(2600))
        XCTAssertNil(phase.partial("", at: start + .seconds(2)))
        XCTAssertEqual(phase.deadline, start + .milliseconds(2600))
        XCTAssertEqual(phase.partial("last", at: start + .seconds(59)), start + .seconds(60))
    }

    func testOnlyPairedMainFrameCanUseVoice() {
        let server = ServerOrigin("https://mac.local:8443")!
        func allowed(_ scheme: String, _ host: String, _ port: Int, main: Bool = true) -> Bool {
            server.allowsVoice(mainFrame: main, scheme: scheme, host: host, port: port)
        }
        XCTAssertTrue(allowed("https", "MAC.local", 8443))
        XCTAssertFalse(allowed("https", "mac.local", 8443, main: false))
        XCTAssertFalse(allowed("http", "mac.local", 8443))
        XCTAssertFalse(allowed("https", "mac.local", 0))
        XCTAssertFalse(allowed("https", "mac.local.example", 8443))
        let secure = ServerOrigin("https://mac.local")!
        for port in [0, 443] {
            XCTAssertTrue(secure.allowsVoice(mainFrame: true, scheme: "https", host: "mac.local", port: port))
        }
    }

    @MainActor
    func testDictationRequiresLocalRecognition() {
        let request = VoiceBridge.dictationRequest()
        XCTAssertTrue(request.requiresOnDeviceRecognition)
        XCTAssertTrue(request.shouldReportPartialResults)
    }
}
