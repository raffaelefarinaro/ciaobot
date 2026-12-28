import XCTest
@testable import Ciaobot

final class UsageGlanceTests: XCTestCase {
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
