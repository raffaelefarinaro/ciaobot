import XCTest
@testable import Ciaobot

final class MacVoiceSourceTests: XCTestCase {
    func testInventoryAndWeightsRejectEvenHTTPSRedirectsAndOversizedTransfers() throws {
        let url = URL(string: "https://mac.example/api/voice-models")!
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        let task = session.downloadTask(with: url)
        let response = HTTPURLResponse(url: url, statusCode: 302, httpVersion: nil, headerFields: nil)!
        let request = URLRequest(url: URL(string: "https://vendor.example/weights")!)
        let (_, events) = AsyncThrowingStream<Int64, Error>.makeStream()
        let target = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let transfer = FluidSpeechAssets.Download(size: 10, target: target, events: events)
        let inventory = MacVoiceSource.NoRedirect()
        let refused = expectation(description: "Both delegates refuse redirects")
        refused.expectedFulfillmentCount = 2
        inventory.urlSession(session, task: task, willPerformHTTPRedirection: response, newRequest: request) {
            XCTAssertNil($0)
            refused.fulfill()
        }
        transfer.urlSession(session, task: task, willPerformHTTPRedirection: response, newRequest: request) {
            XCTAssertNil($0)
            refused.fulfill()
        }
        wait(for: [refused], timeout: 1)
        transfer.urlSession(session, downloadTask: task, didWriteData: 11, totalBytesWritten: 11,
                            totalBytesExpectedToWrite: -1)
        XCTAssertTrue(task.state == .canceling || task.state == .completed)
        XCTAssertFalse(FileManager.default.fileExists(atPath: target.path))
    }

    func testRequestsStayOnPairedHTTPSOriginAndRequireItsSession() throws {
        let server = Server(origin: ServerOrigin("https://mac.example:8443")!)
        let source = MacVoiceSource(server: server)
        XCTAssertThrowsError(try source.request())
        SessionVault.save(.init(value: "test-session", expires: nil), serverID: server.id)
        defer { SessionVault.remove(serverID: server.id) }
        let list = try source.request()
        XCTAssertEqual(list.url?.absoluteString, "https://mac.example:8443/api/voice-models")
        XCTAssertEqual(list.value(forHTTPHeaderField: "Cookie"), "ciao_session=test-session")
        XCTAssertFalse(list.httpShouldHandleCookies)
        for id in ["fluid-speech-pro", "cohere-nano", "phonon-40m-de"] {
            let request = try source.request(model: id, index: 0)
            XCTAssertEqual(request.url?.absoluteString, "https://mac.example:8443/api/voice-models/\(id)/files/0")
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertNil(request.httpBody)
        }
        for id in ["../other", "https://vendor.example", VoiceModel.bundled] {
            XCTAssertThrowsError(try source.request(model: id, index: 0))
        }
        XCTAssertThrowsError(try source.request(model: "cohere-nano", index: -1))
        XCTAssertThrowsError(try MacVoiceSource(server: Server(origin: server.origin)).request())
        let insecure = MacVoiceSource(server: Server(origin: ServerOrigin("http://mac.example")!))
        XCTAssertThrowsError(try insecure.request()) {
            XCTAssertEqual(($0 as? URLError)?.code, .secureConnectionFailed)
        }
    }
}
