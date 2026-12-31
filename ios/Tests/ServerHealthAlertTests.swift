import UserNotifications
import XCTest
@testable import Ciaobot

final class ServerHealthAlertTests: XCTestCase {
    private let eventID = "a1b2c3d4e5f60718293a4b5c6d7e8f90"
    private let laterEventID = "b1b2c3d4e5f60718293a4b5c6d7e8f91"

    func testDecodesHealthAlertEventAndIgnoresMalformedPayloads() {
        let valid = Data("""
        {"type":"server_health_alert","event_id":"\(eventID)","title":"Ciaobot server","body":"Ciaobot is having trouble. Open Settings to check it."}
        """.utf8)
        XCTAssertEqual(ChatEvent.decode(valid),
                       .serverHealthAlert(eventID: eventID, title: "Ciaobot server", body: "Ciaobot is having trouble. Open Settings to check it."))

        for payload in [
            #"{"type":"server_health_alert","event_id":"not-a-uuid","title":"Ciaobot server","body":"Body"}"#,
            #"{"type":"server_health_alert","event_id":"A1B2C3D4E5F60718293A4B5C6D7E8F90","title":"Ciaobot server","body":"Body"}"#,
            #"{"type":"server_health_alert","event_id":"a1b2c3d4-e5f6-0718-293a-4b5c6d7e8f90","title":"Ciaobot server","body":"Body"}"#,
            #"{"type":"server_health_alert","event_id":"\#(eventID)","title":" ","body":"Body"}"#,
            #"{"type":"server_health_alert","event_id":"\#(eventID)","title":"Ciaobot server","body":""}"#,
            #"{"type":"server_health_alert","event_id":"\#(eventID)","title":"Ciaobot server"}"#,
        ] {
            XCTAssertEqual(ChatEvent.decode(Data(payload.utf8)), .ignored, payload)
        }
    }

    func testDecodesServerAlertsRouteAndActiveIncidentOnly() throws {
        let response = try JSONDecoder().decode(ServerAlerts.self, from: Data("""
        {"enabled":true,"available":true,"web_push":false,"latest":{"event_id":"\(eventID)","title":"Ciaobot server","body":"Safe generic text","time":"2026-12-29T12:51:00.123456+00:00"}}
        """.utf8))
        XCTAssertTrue(response.enabled)
        XCTAssertTrue(response.available)
        XCTAssertEqual(response.latest, ServerAlert(eventID: eventID, title: "Ciaobot server", body: "Safe generic text",
                                                    time: "2026-12-29T12:51:00.123456+00:00"))

        let idle = try JSONDecoder().decode(ServerAlerts.self, from: Data(
            #"{"enabled":true,"available":true,"latest":null}"#.utf8))
        XCTAssertNil(idle.latest)

        for malformed in [
            #"{"enabled":true,"available":true,"latest":{"event_id":"nope","title":"Title","body":"Body","time":"2026-12-29T10:00:00Z"}}"#,
            #"{"enabled":true,"available":true,"latest":{"event_id":"\#(eventID)","title":"Title","body":"Body","time":"later"}}"#,
        ] {
            XCTAssertThrowsError(try JSONDecoder().decode(ServerAlerts.self, from: Data(malformed.utf8)), malformed)
        }
    }

    @MainActor
    func testHealthAlertRespectsPreferenceAndDeduplicatesPerServerAndEvent() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let preference = NotificationPreference(defaults: defaults)
        let dedup = ServerHealthAlertDedup(defaults: defaults)
        let first = Server(origin: try XCTUnwrap(ServerOrigin("https://first.example")), label: "First")
        let second = Server(origin: try XCTUnwrap(ServerOrigin("https://second.example")), label: "Second")
        var delivered: [UNNotificationRequest] = []
        let deliver: (UNNotificationRequest) -> Void = { delivered.append($0) }

        preference.enabled = false
        XCTAssertFalse(Notifications.postHealthAlert(server: first, eventID: eventID, title: "Ciaobot server",
                                                     body: "Safe generic text", preference: preference,
                                                     dedup: dedup, deliver: deliver))
        XCTAssertTrue(delivered.isEmpty)

        preference.enabled = true
        XCTAssertTrue(Notifications.postHealthAlert(server: first, eventID: eventID, title: "Ciaobot server",
                                                    body: "Safe generic text", preference: preference,
                                                    dedup: dedup, deliver: deliver))
        XCTAssertFalse(Notifications.postHealthAlert(server: first, eventID: eventID, title: "Ciaobot server",
                                                     body: "Safe generic text", preference: preference,
                                                     dedup: dedup, deliver: deliver))
        XCTAssertTrue(Notifications.postHealthAlert(server: second, eventID: eventID, title: "Ciaobot server",
                                                    body: "Safe generic text", preference: preference,
                                                    dedup: dedup, deliver: deliver))
        XCTAssertTrue(Notifications.postHealthAlert(server: first, eventID: laterEventID, title: "Ciaobot server",
                                                    body: "Safe generic text", preference: preference,
                                                    dedup: dedup, deliver: deliver))

        XCTAssertEqual(delivered.count, 3)
        let request = try XCTUnwrap(delivered.first)
        XCTAssertEqual(request.identifier, "\(first.id.uuidString)/server-health/\(eventID)")
        XCTAssertEqual(request.content.title, "Ciaobot server")
        XCTAssertEqual(request.content.subtitle, "First")
        XCTAssertEqual(request.content.body, "Safe generic text")
        XCTAssertEqual(request.content.categoryIdentifier, Notifications.serverHealthCategory)
        XCTAssertEqual(request.content.userInfo["server"] as? String, first.id.uuidString)
        XCTAssertEqual(request.content.userInfo["event_id"] as? String, eventID)

        let reloaded = ServerHealthAlertDedup(defaults: defaults)
        XCTAssertFalse(reloaded.claim(serverID: first.id, eventID: eventID))
        XCTAssertTrue(reloaded.claim(serverID: second.id, eventID: laterEventID))
    }

    @MainActor
    func testAlertsRouteOnlyDeliversForEnabledAvailableActiveIncident() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let preference = NotificationPreference(defaults: defaults)
        let dedup = ServerHealthAlertDedup(defaults: defaults)
        let server = Server(origin: try XCTUnwrap(ServerOrigin("https://first.example")), label: "First")
        var delivered = 0
        let deliver: (UNNotificationRequest) -> Void = { _ in delivered += 1 }

        func response(_ json: String) throws -> ServerAlerts {
            try JSONDecoder().decode(ServerAlerts.self, from: Data(json.utf8))
        }
        let active = """
        {"enabled":true,"available":true,"latest":{"event_id":"\(eventID)","title":"Ciaobot server","body":"Safe generic text","time":"2026-12-29T10:00:00Z"}}
        """
        for inactive in [
            #"{"enabled":false,"available":true,"latest":{"event_id":"\#(eventID)","title":"Ciaobot server","body":"Safe generic text","time":"2026-12-29T10:00:00Z"}}"#,
            #"{"enabled":true,"available":false,"latest":{"event_id":"\#(eventID)","title":"Ciaobot server","body":"Safe generic text","time":"2026-12-29T10:00:00Z"}}"#,
            #"{"enabled":true,"available":true,"latest":null}"#,
        ] {
            XCTAssertFalse(Notifications.postHealthAlert(try response(inactive), server: server, preference: preference,
                                                         dedup: dedup, deliver: deliver))
            XCTAssertEqual(delivered, 0)
        }
        XCTAssertTrue(Notifications.postHealthAlert(try response(active), server: server, preference: preference,
                                                    dedup: dedup, deliver: deliver))
        XCTAssertFalse(Notifications.postHealthAlert(try response(active), server: server, preference: preference,
                                                     dedup: dedup, deliver: deliver))
        XCTAssertEqual(delivered, 1)
    }

    func testHealthTapRoutesToAdvancedSettingsForItsServer() throws {
        let server = UUID()
        let link = DeepLink.advancedSettings(server: server)
        XCTAssertEqual(link.url, URL(string: "ciaobot://settings/advanced/\(server.uuidString)")!)
        XCTAssertEqual(DeepLink(url: link.url), link)
        XCTAssertEqual(DeepLink.advancedSettingsPath, "/settings/advanced")
        XCTAssertEqual(NotificationRoute(category: Notifications.serverHealthCategory, userInfo: ["server": server.uuidString]),
                       .serverHealth(server: server))
        XCTAssertNil(NotificationRoute(category: Notifications.serverHealthCategory, userInfo: ["server": "not-a-uuid"]))
        XCTAssertEqual(NotificationRoute(category: Notifications.resultCategory,
                                         userInfo: ["server": server.uuidString, "chat": "abc_123"]),
                       .chat(server: server, chatID: "abc_123"))
        XCTAssertNil(DeepLink(url: URL(string: "ciaobot://settings/advanced/not-a-uuid")!))
        XCTAssertNil(DeepLink(url: URL(string: "ciaobot://settings/other/\(server.uuidString)")!))
    }
}

final class ServerAlertsClientTests: XCTestCase {
    private var server: Server!

    override func setUp() {
        server = Server(origin: ServerOrigin("https://ciao.example")!)
        SessionVault.save(.init(value: "test-session", expires: nil), serverID: server.id)
    }

    override func tearDown() {
        SessionVault.remove(serverID: server.id)
        ServerAlertsStub.responses = [:]
    }

    private var client: CiaoClient {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ServerAlertsStub.self]
        return CiaoClient(server: server, session: URLSession(configuration: configuration))
    }

    func testServerAlertsReadsExistingSessionEndpoint() async throws {
        let eventID = "a1b2c3d4e5f60718293a4b5c6d7e8f90"
        ServerAlertsStub.responses["/api/server/alerts"] = """
        {"enabled":true,"available":true,"web_push":false,"latest":{"event_id":"\(eventID)","title":"Ciaobot server","body":"Safe generic text","time":"2026-12-29T12:51:00.123456+00:00"}}
        """
        let response = try await client.serverAlerts()
        XCTAssertTrue(response.enabled)
        XCTAssertTrue(response.available)
        XCTAssertEqual(response.latest?.eventID, eventID)
        XCTAssertEqual(response.latest?.time, "2026-12-29T12:51:00.123456+00:00")
    }

    func testMalformedServerAlertsResponseFailsClosed() async {
        ServerAlertsStub.responses["/api/server/alerts"] = #"{"enabled":true,"available":true,"latest":"bad"}"#
        do {
            _ = try await client.serverAlerts()
            XCTFail("expected malformed alerts to fail")
        } catch {
            XCTAssertEqual(error as? CiaoClientError, .invalidResponse)
        }
    }

    func testServerAlertsRequireABusinessSession() async {
        let saved = SessionVault.session(serverID: server.id)
        SessionVault.remove(serverID: server.id)
        defer { if let saved { SessionVault.save(saved, serverID: server.id) } }
        do {
            _ = try await CiaoClient(server: server).serverAlerts()
            XCTFail("expected signed out")
        } catch {
            XCTAssertEqual(error as? CiaoClientError, .signedOut)
        }
    }
}

private final class ServerAlertsStub: URLProtocol {
    nonisolated(unsafe) static var responses: [String: String] = [:]

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let path = request.url?.path ?? ""
        let body = Self.responses[path]
        let response = HTTPURLResponse(url: request.url!, statusCode: body == nil ? 404 : 200, httpVersion: nil,
                                       headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data((body ?? #"{"error":"not stubbed"}"#).utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
