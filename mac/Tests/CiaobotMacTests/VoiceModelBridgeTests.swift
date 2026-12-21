import XCTest
import WebKit
import JavaScriptCore
@testable import CiaobotMac

final class VoiceModelBridgeTests: XCTestCase {
    @MainActor
    func testSingleModelCapabilityAtDocumentStart() throws {
        let controller = WKUserContentController()
        let coordinator = WebWindow.Coordinator(
            origin: try XCTUnwrap(Origin("https://host.example")), onFailure: nil,
            downloadFailure: { _ in }, filePanel: { _, completion in completion(nil) },
            downloadDestination: { _, completion in completion(nil) }, openExternal: { _ in },
            navigationProfile: .main)
        _ = VoiceModelBridge(controller: controller, coordinator: coordinator)
        let marker = try XCTUnwrap(controller.userScripts.first {
            $0.source.contains("window.ciaobotSingleVoiceModel = true")
        })
        XCTAssertEqual(marker.injectionTime, .atDocumentStart)
        XCTAssertTrue(marker.isForMainFrameOnly)
    }

    func testOnlyStopCanFollowNavigationAwayFromSettings() {
        XCTAssertTrue(VoiceModelRequest.allowed(action: "stop", path: "/chat"))
        for action in ["list", "preview", "select", "choose", "download", "remove", "terminal"] {
            XCTAssertFalse(VoiceModelRequest.allowed(action: action, path: "/chat"))
            XCTAssertTrue(VoiceModelRequest.allowed(action: action, path: "/settings/advanced"))
        }
    }

    func testChooseRequiresOnlyACatalogIDOrApple() {
        for id in ["apple", VoiceModel.bundled, "phonon-40m-it"] {
            XCTAssertTrue(VoiceModelRequest.valid(["action": "choose", "model": id]))
            XCTAssertFalse(VoiceModelRequest.valid(["action": "choose", "model": id, "language": "it"]))
        }
        for id in ["default", "", "../unknown"] {
            XCTAssertFalse(VoiceModelRequest.valid(["action": "choose", "model": id]))
        }
    }

    func testPickerGestureIsSingleUseAndBoundToValueAndDocument() {
        let gesture = VoiceModelGesture()
        let choice = ["action": "choose", "model": "apple"]
        gesture.record(pickerValue: nil, generation: 1)
        XCTAssertFalse(gesture.consume(choice, generation: 1))
        for action in ["download", "remove", "terminal", "preview", "select"] {
            gesture.record(pickerValue: "phonon-40m-it", generation: 1)
            XCTAssertFalse(gesture.consume(["action": action, "model": "phonon-40m-it"], generation: 1))
        }
        gesture.record(pickerValue: "phonon-40m-it", generation: 1)
        XCTAssertFalse(gesture.consume(choice, generation: 1))
        gesture.record(pickerValue: "apple", generation: 1)
        XCTAssertFalse(gesture.consume(choice, generation: 2))
        gesture.record(pickerValue: "apple", generation: 2)
        XCTAssertTrue(gesture.consume(choice, generation: 2))
        XCTAssertFalse(gesture.consume(choice, generation: 2))
        gesture.record(pickerValue: nil, generation: 2)
        XCTAssertTrue(gesture.consume(["action": "download", "model": "phonon-40m-it"], generation: 2))
    }

    func testNamedChoiceRequiresExactModelAndVoice() {
        let id = VoiceModel.multivoice
        let choice = ["action": "choose", "model": id, "voice": "a.x"]
        XCTAssertTrue(VoiceModelRequest.valid(choice))
        for bad in [
            ["action": "choose", "model": id, "voice": ""],
            ["action": "choose", "model": VoiceModel.bundled, "voice": "a.x"],
            ["action": "choose", "model": "apple", "voice": "a.x"],
            ["action": "preview", "model": id, "language": "en", "voice": "a.x"],
        ] { XCTAssertFalse(VoiceModelRequest.valid(bad)) }
        let gesture = VoiceModelGesture()
        gesture.record(pickerValue: id, generation: 1)
        XCTAssertFalse(gesture.consume(choice, generation: 1))
        gesture.record(pickerValue: id, voice: "b.x", generation: 1)
        XCTAssertFalse(gesture.consume(choice, generation: 1))
        gesture.record(pickerValue: id, voice: "a.x", generation: 1)
        XCTAssertTrue(gesture.consume(choice, generation: 1))
        XCTAssertFalse(gesture.consume(choice, generation: 1))
    }

    func testIsolatedPickerScriptUsesSelectedOptionAndChecksValue() throws {
        let context = try XCTUnwrap(JSContext())
        let script = try XCTUnwrap(context.evaluateScript("(picker => { \(VoiceModel.pickerRequest) })"))
        func choice(_ model: String, voice: String?, value: String) -> [String: String]? {
            var data = ["model": model]
            data["voice"] = voice
            let picker: [String: Any] = ["id": "voice-speaker-picker", "value": value,
                                         "selectedOptions": [["dataset": data]]]
            return script.call(withArguments: [picker])?.toDictionary() as? [String: String]
        }
        let id = VoiceModel.multivoice
        let value = #"["phonon-4.5m-en-9voices","a.x"]"#
        XCTAssertEqual(choice(id, voice: "a.x", value: value), ["action": "choose", "model": id, "voice": "a.x"])
        XCTAssertNil(choice(id, voice: "b.x", value: value))
        XCTAssertNil(choice(id, voice: nil, value: value))
        XCTAssertEqual(choice(VoiceModel.bundled, voice: nil, value: #"["phonon-31m-en",null]"#),
                       ["action": "choose", "model": VoiceModel.bundled])
    }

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
