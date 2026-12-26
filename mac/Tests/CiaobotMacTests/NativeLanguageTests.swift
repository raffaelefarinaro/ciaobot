import XCTest
@testable import CiaobotMac
@testable import CiaobotWidgetData

final class NativeLanguageTests: XCTestCase {
    override func tearDown() {
        _ = NativeLanguage.report("auto")
        super.tearDown()
    }

    func testSystemUsesTheFirstSupportedPreference() {
        XCTAssertEqual(NativeLanguage.system(["ja-JP", "de-CH", "en-US"]), "de")
        XCTAssertEqual(NativeLanguage.system(["en-GB", "it-IT"]), "en")
        XCTAssertEqual(NativeLanguage.system(["ja-JP"]), "en")
        XCTAssertEqual(NativeLanguage.system([]), "en")
    }

    func testThePageChoiceWinsUntilItReturnsToAuto() {
        _ = NativeLanguage.report("auto")
        let system = NativeLanguage.current
        let other = system == "it" ? "fr" : "it"
        XCTAssertTrue(NativeLanguage.report(other))
        XCTAssertFalse(NativeLanguage.report(other))
        XCTAssertEqual(NativeLanguage.current, other)
        XCTAssertEqual(NativeLanguage.locale.language.languageCode?.identifier, other)
        XCTAssertFalse(NativeLanguage.report("../it"))
        XCTAssertFalse(NativeLanguage.report(["it"]))
        XCTAssertEqual(NativeLanguage.current, other)
        XCTAssertTrue(NativeLanguage.report("auto"))
        XCTAssertEqual(NativeLanguage.current, system)
    }

    func testTranslatesFromTheCatalogsAndFallsBackToEnglish() throws {
        let bundle = try XCTUnwrap(Bundle(path: URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Localization").path))
        XCTAssertEqual(NativeLanguage.text("New chat", language: "tr", in: bundle), "Yeni sohbet")
        XCTAssertEqual(NativeLanguage.text("New chat", language: "en", in: bundle), "New chat")
        XCTAssertEqual(NativeLanguage.text("Not in the catalog", language: "tr", in: bundle), "Not in the catalog")
    }

    func testFillsPlaceholdersOnce() {
        XCTAssertEqual(NativeLanguage.fill("{a} and {b}", ["a": "{b}", "b": 2]), "{b} and 2")
        XCTAssertEqual(NativeLanguage.fill("{missing} {n}", ["n": 1]), "{missing} 1")
    }

    func testLanguageChangeRedrawsObservingViews() {
        let language = InterfaceLanguage()
        var redraws = 0
        let subscription = language.objectWillChange.sink { redraws += 1 }
        NotificationCenter.default.post(name: NativeLanguage.changed, object: nil)
        XCTAssertEqual(redraws, 1)
        subscription.cancel()
    }
}
