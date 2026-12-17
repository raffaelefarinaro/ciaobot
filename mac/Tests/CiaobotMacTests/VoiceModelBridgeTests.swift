import XCTest
@testable import CiaobotMac

final class VoiceModelBridgeTests: XCTestCase {
    func testModelRequestsRejectShellArgumentsPathsAndUnsupportedOperations() {
        let valid = ["action": "download", "model": "phonon-13.3m-en"]
        XCTAssertTrue(VoiceModelRequest.valid(valid))
        XCTAssertTrue(VoiceModelRequest.valid(["action": "select", "model": "apple", "language": "it"]))
        XCTAssertTrue(VoiceModelRequest.valid(["action": "preview", "model": "phonon-40m-multilingual", "language": "fr"]))
        for bad in [
            ["action": "terminal", "command": "anything"],
            ["action": "download", "model": "../../file"],
            ["action": "download", "model": "phonon-40m-it", "token": "no"],
            ["action": "preview", "model": "phonon-31m-en", "language": "fr"],
            ["action": "preview", "model": "phonon-31m-en", "language": "en", "text": "arbitrary"],
            ["action": "remove", "model": "phonon-31m-en"],
            ["action": "select", "model": "default", "language": "zz"],
            ["action": "exec"],
        ] { XCTAssertFalse(VoiceModelRequest.valid(bad)) }
    }
}
