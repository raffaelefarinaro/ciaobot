import XCTest
@testable import Ciaobot

final class ReviewPromptTests: XCTestCase {
    func testFollowUpInvalidatesEarlierReplyEvenWhenItsFeedArrivesLate() {
        var candidate = ReviewCandidate()
        let first = candidate.reset()
        XCTAssertTrue(candidate.confirm(first, needsInput: false))
        candidate.reset()
        XCTAssertFalse(candidate.completed)
        let followUp = candidate.reset()
        XCTAssertFalse(candidate.confirm(followUp, needsInput: true))
        XCTAssertFalse(candidate.confirm(first, needsInput: false))
        XCTAssertFalse(candidate.confirm(followUp, needsInput: nil))
        XCTAssertFalse(candidate.completed)
    }

    func testOnlyDistinctReplyDaysCountAndRequestsSurviveRelaunch() throws {
        let name = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let review = ReviewPrompt(defaults: defaults)
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        func day(_ n: Int) -> Date { Date(timeIntervalSince1970: Double(n) * 86400) }
        for n in [1, 1, 1, 2] { review.recordReply(at: day(n), calendar: calendar) }
        XCTAssertFalse(review.takeRequest(version: "1.4", at: day(2)))
        review.recordReply(at: day(4), calendar: calendar)
        XCTAssertTrue(ReviewPrompt(defaults: defaults).takeRequest(version: "1.4", at: day(4)))
        for n in [5, 6, 7] { review.recordReply(at: day(n), calendar: calendar) }
        XCTAssertFalse(review.takeRequest(version: "1.5", at: day(183)))
        XCTAssertFalse(review.takeRequest(version: "1.4", at: day(184)))
        XCTAssertTrue(review.takeRequest(version: "1.5", at: day(184)))
    }
}
