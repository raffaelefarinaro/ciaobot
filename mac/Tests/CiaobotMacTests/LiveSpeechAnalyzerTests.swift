import AVFoundation
import XCTest
@testable import CiaobotMac

final class LiveSpeechAnalyzerTests: XCTestCase {
    func testPartialRevisionsDoNotDuplicateSettledPhrases() {
        var captions = LiveCaptions()
        XCTAssertEqual(captions.update(" Ciao", final: false), "Ciao")
        XCTAssertEqual(captions.update(" Ciao a tutti.", final: true), "Ciao a tutti.")
        XCTAssertEqual(captions.update(" Come", final: false), "Ciao a tutti. Come")
        XCTAssertEqual(captions.update(" Come state?", final: false), "Ciao a tutti. Come state?")
        XCTAssertEqual(captions.settled, "Ciao a tutti.")
        XCTAssertEqual(captions.update(" Come stai?", final: true), "Ciao a tutti. Come stai?")
        XCTAssertEqual(captions.settled, "Ciao a tutti. Come stai?")
    }

    @MainActor
    func testUnsupportedLocaleReturnsControlToLegacyRecognizer() async {
        let session = await LiveSpeechAnalyzer.start(locale: Locale(identifier: "zxx")) { _ in
            XCTFail("Unavailable analyzer must not call back")
        }
        XCTAssertNil(session)
    }

    @MainActor
    func testInstalledAnalyzerWithAudioFile() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let path = env["TEST_ANALYZER_AUDIO"] else { throw XCTSkip("Requires an offline speech fixture") }
        let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
        let locale = Locale(identifier: env["TEST_ANALYZER_LOCALE"] ?? "en-US")
        let preview = expectation(description: "Caption before end of audio")
        let done = expectation(description: "Drained the audio stream")
        var captions = [String]()
        var final = ""
        let session = await LiveSpeechAnalyzer.start(locale: locale) { event in
            switch event {
            case .partial(let text):
                if captions.isEmpty { preview.fulfill() }
                captions.append(text)
            case .final(let text): final = text; done.fulfill()
            case .error: XCTFail("Analyzer failed"); done.fulfill()
            }
        }
        let analyzer = try XCTUnwrap(session)
        defer { analyzer.cancel() }
        let input = RecognitionInput()
        input.startCapture()
        input.connect(analyzer)
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: 1024))
        while file.framePosition < file.length {
            try file.read(into: buffer)
            input.append(buffer)
        }
        await fulfillment(of: [preview], timeout: 10)
        XCTAssertTrue(final.isEmpty)
        input.replace(with: nil)
        XCTAssertEqual(input.takeCapture()?.samples.count, Int(file.length))
        analyzer.finish()
        await fulfillment(of: [done], timeout: 15)
        XCTAssertFalse(captions.isEmpty)
        XCTAssertFalse(final.isEmpty)
        if let expected = env["TEST_ANALYZER_WORD"] {
            XCTAssertTrue(final.localizedCaseInsensitiveContains(expected), final)
        }
    }
}
