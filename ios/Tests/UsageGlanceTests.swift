import XCTest
@testable import Ciaobot

final class UsageGlanceTests: XCTestCase {
    func testUsageExpiresAtMidnightOrAfterThirtyMinutesEvenIfRefreshIsDelayed() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        func response(_ hour: String) throws -> CiaoClient.UsageResponse {
            let body = """
            {"workspace":"Work","generated_at":"2026-12-28T\(hour):55:00Z",
             "today":{"messages_sent":1,"chats_opened":1,"chats_archived":0,"projects_worked_on":1,"tasks_completed":0}}
            """
            return try JSONDecoder().decode(CiaoClient.UsageResponse.self, from: Data(body.utf8))
        }
        for (hour, duration) in [("23", 300.0), ("11", 1800.0)] {
            let usage = try response(hour)
            let delayed = usage.generated.addingTimeInterval(3600)
            XCTAssertEqual(usage.expiration(now: delayed, calendar: calendar), usage.generated.addingTimeInterval(duration))
        }
    }

    func testStatsQueryKeepsWorkspaceAndTodaySeparate() throws {
        let origin = try XCTUnwrap(ServerOrigin("https://example.test"))
        let url = origin.url(path: "/api/stats", query: UsageGlance.query("Home & Work"))
        XCTAssertEqual(url.absoluteString, "https://example.test/api/stats?workspace=Home%20%26%20Work&range=today")
    }

    func testNoRequestWithoutTheSelectedServersSession() async {
        let server = Server(origin: ServerOrigin("https://example.test")!, label: "Test")
        do {
            _ = try await CiaoClient(server: server).usageGlance(workspace: "Work")
            XCTFail("A server without a session must require sign-in")
        } catch {
            XCTAssertEqual(error as? CiaoClientError, .signedOut)
        }
    }
}
