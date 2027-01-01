import XCTest
@testable import Ciaobot

final class UsageLimitsTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_798_800_000)
    private let server = Server(origin: ServerOrigin("https://example.test")!, label: "Test")

    private func decode(_ body: String) throws -> UsageLimits {
        try JSONDecoder().decode(UsageLimits.self, from: Data(body.utf8))
    }

    private func account(_ key: String, session: UsageLimits.Window? = nil, weekly: UsageLimits.Window? = nil, stale: Bool = false) -> UsageLimits.Account {
        UsageLimits.Account(key: key, label: key, session: session, weekly: weekly, fetchedAt: now, stale: stale)
    }

    private func message(_ entry: UsageRemainingEntry?) -> UsageLimitsMessage? {
        guard case .message(let message)? = entry?.content else { return nil }
        return message
    }

    func testDecodesAndKeepsOnlySelectedAccountsInServerOrder() throws {
        let limits = try decode("""
        {"accounts":[
         {"key":"a","provider":"claude","label":"Claude","session":{"remaining":72.5,"resets_at":"2027-01-01T20:00:00.123456789Z"},"weekly":null,"fetched_at":"2027-01-01T18:00:00Z","stale":false},
         {"key":"b","provider":"codex","label":"Codex","session":null,"weekly":{"remaining":10,"resets_at":null},"fetched_at":"2027-01-01T18:00:00.5+02:00","stale":true},
         {"key":"c","provider":"ollama","label":"Ollama","session":null,"weekly":{"remaining":5,"resets_at":null},"fetched_at":"2027-01-01T18:00:00Z","stale":false}],
         "selected":["c","gone","a"]}
        """)
        XCTAssertEqual(limits.visible.map(\.label), ["Claude", "Ollama"])
        XCTAssertEqual(limits.accounts[0].session?.remaining, 72.5)
        XCTAssertNil(limits.accounts[0].weekly)
        XCTAssertTrue(limits.accounts[1].stale)
        XCTAssertNil(limits.accounts[1].weekly?.resetsAt)
    }

    func testRefusesAPercentageOutsideTheScale() {
        XCTAssertThrowsError(try decode("""
        {"accounts":[{"key":"a","label":"A","session":{"remaining":101,"resets_at":null},"weekly":null,"fetched_at":"2027-01-01T18:00:00Z","stale":false}],"selected":["a"]}
        """))
    }

    func testReadsZeroToNineFractionalDigitsAndOffsets() throws {
        let whole = try XCTUnwrap(UsageLimits.date("2027-01-01T18:00:00Z"))
        for digits in 1...9 {
            let text = "2027-01-01T18:00:00." + String(repeating: "5", count: digits) + "Z"
            let date = try XCTUnwrap(UsageLimits.date(text), text)
            XCTAssertEqual(date.timeIntervalSince(whole), 0.5, accuracy: 0.06)
        }
        XCTAssertEqual(UsageLimits.date("2027-01-01T20:00:00.000000+02:00"), whole)
        XCTAssertNil(UsageLimits.date("yesterday"))
    }

    func testLowStartsAtTenPercent() {
        XCTAssertTrue(UsageLimits.Window(remaining: 10, resetsAt: nil).isLow)
        XCTAssertFalse(UsageLimits.Window(remaining: 10.4, resetsAt: nil).isLow)
    }

    func testAPassedResetIsNoLongerCurrent() {
        let window = UsageLimits.Window(remaining: 40, resetsAt: now.addingTimeInterval(60))
        let item = account("a", session: window)
        XCTAssertEqual(item.reading(item.session, at: now), .current(window))
        XCTAssertFalse(item.isOutOfDate(at: now, loaded: now))
        XCTAssertEqual(item.reading(item.session, at: now.addingTimeInterval(60)), .passed)
        XCTAssertTrue(item.isOutOfDate(at: now.addingTimeInterval(60), loaded: now))
        XCTAssertEqual(item.reading(item.weekly, at: now), .notReported)
    }

    func testStaleAndUnrefreshedReadingsAreOutOfDate() {
        XCTAssertTrue(account("a", stale: true).isOutOfDate(at: now, loaded: now))
        XCTAssertFalse(account("a").isOutOfDate(at: now.addingTimeInterval(3599), loaded: now))
        XCTAssertTrue(account("a").isOutOfDate(at: now.addingTimeInterval(3600), loaded: now))
    }

    func testTimelineRedrawsAtEachResetAndEndsWithoutFigures() {
        let reset = now.addingTimeInterval(100)
        let item = account("a", session: .init(remaining: 40, resetsAt: reset), weekly: .init(remaining: 40, resetsAt: now.addingTimeInterval(9 * 86_400)))
        let entries = UsageRemainingEntry.timeline(UsageLimits(accounts: [item], selected: ["a"]), loaded: now, server: server, workspace: "Work", color: nil)
        let dates = entries.map(\.date)
        XCTAssertEqual(dates, dates.sorted())
        XCTAssertEqual(dates.first, now)
        XCTAssertTrue(dates.contains(reset))
        XCTAssertTrue(dates.contains(now.addingTimeInterval(UsageLimits.freshFor)))
        XCTAssertEqual(dates.last, now.addingTimeInterval(UsageLimits.keepFor))
        XCTAssertEqual(message(entries.last), .unavailable)
        XCTAssertTrue(entries.dropLast().allSatisfy { message($0) == nil })
    }

    func testEmptyStates() {
        XCTAssertEqual(UsageLimitsMessage(UsageLimits(accounts: [], selected: nil)), .noReadings)
        for selected in [nil, [], ["gone"]] as [[String]?] {
            XCTAssertEqual(UsageLimitsMessage(UsageLimits(accounts: [account("a")], selected: selected)), .noneSelected)
        }
        XCTAssertNil(UsageLimitsMessage(UsageLimits(accounts: [account("a")], selected: ["a"])))
    }

    func testOverflowCountsEveryAccountLeftOut() {
        let all = ["a", "b", "c"].map { account($0) }
        for (fitting, more) in [(0, 3), (2, 1), (3, 0), (9, 0)] {
            let page = UsageLimits.page(all, fitting: fitting)
            XCTAssertEqual(page.more, more)
            XCTAssertEqual(page.shown, Array(all.prefix(fitting)))
        }
    }

    func testErrorsMapToTheirOwnMessage() {
        XCTAssertEqual(UsageLimitsMessage(CiaoClientError.signedOut), .signedOut)
        XCTAssertEqual(UsageLimitsMessage(CiaoClientError.server(409, "")), .notConnected)
        for error in [CiaoClientError.server(503, ""), .server(404, ""), .unreachable("x"), .invalidResponse] {
            XCTAssertEqual(UsageLimitsMessage(error), .unavailable)
        }
    }

    func testRequestNamesOnlyTheWorkspace() {
        let url = server.origin.url(path: "/api/openusage/limits", query: UsageLimits.query("Home & Work"))
        XCTAssertEqual(url.absoluteString, "https://example.test/api/openusage/limits?workspace=Home%20%26%20Work")
    }

    func testTapKeepsServerAndWorkspaceAndOpensSettingsWhereThatHelps() throws {
        func link(_ message: UsageLimitsMessage) -> DeepLink? {
            DeepLink(url: UsageRemainingEntry(date: now, server: server, workspace: "Home & Work", content: .message(message)).url)
        }
        for message in [UsageLimitsMessage.notConnected, .noneSelected] {
            XCTAssertEqual(link(message), .usage(server: server.id, workspace: "Home & Work", settings: true))
        }
        for message in [UsageLimitsMessage.signedOut, .unavailable, .noReadings] {
            XCTAssertEqual(link(message), .usage(server: server.id, workspace: "Home & Work", settings: false))
        }
        XCTAssertEqual(DeepLink(url: UsageRemainingEntry(date: now, content: .message(.noServer)).url), .addServer)
        XCTAssertEqual(DeepLink.usagePath(workspace: "Home & Work", settings: false), "/widget/usage?workspace=Home%20%26%20Work")
        XCTAssertEqual(DeepLink.usagePath(workspace: "W", settings: true), "/widget/usage/settings?workspace=W")
        XCTAssertEqual(DeepLink.usagePath(workspace: nil, settings: false), "/stats?range=today")
        let unscoped = DeepLink.usage(server: server.id, workspace: nil, settings: false)
        XCTAssertEqual(DeepLink(url: unscoped.url), unscoped)
        for bad in ["not-a-server", "\(server.id)/other", "\(server.id)/settings/more", "\(server.id)?workspace="] {
            XCTAssertNil(DeepLink(url: try XCTUnwrap(URL(string: "ciaobot://usage/\(bad)"))), bad)
        }
    }
}
