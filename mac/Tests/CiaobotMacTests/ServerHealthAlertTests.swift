import Combine
import Foundation
import UserNotifications
import WebKit
import XCTest

@testable import CiaobotMac

@MainActor
private final class HealthFakeNotificationClient: NotificationPermissionClient {
    var isAvailable = true
    var onActivation: ((ChatNotificationTarget) -> Void)?
    var onServerHealthActivation: ((ServerHealthAlertTarget) -> Void)?
    var authorization: ChatNotificationAuthorization = .authorized

    private(set) var delivered: [ChatNotificationMessage] = []
    private(set) var deliveredHealth: [ServerHealthNotificationMessage] = []
    private(set) var removed: [String] = []
    private(set) var requestCount = 0

    func prepare() {}
    func authorizationStatus(completion: @escaping (ChatNotificationAuthorization) -> Void) {
        completion(authorization)
    }
    func requestAuthorization(completion: @escaping (ChatNotificationAuthorizationRequest) -> Void) {
        requestCount += 1
        completion(.granted)
    }
    func deliver(_ message: ChatNotificationMessage) { delivered.append(message) }
    func deliverServerHealth(_ message: ServerHealthNotificationMessage) { deliveredHealth.append(message) }
    func removeDelivered(identifier: String) { removed.append(identifier) }
    func activateHealth(_ target: ServerHealthAlertTarget) { onServerHealthActivation?(target) }
    func activate(_ target: ChatNotificationTarget) { onActivation?(target) }
}

private final class HealthMemoryPreference: NotificationPreferenceStoring {
    var isEnabled: Bool
    init(_ isEnabled: Bool = true) { self.isEnabled = isEnabled }
}

private final class HealthFakeCookieProvider: ChatCookieProviding {
    var cookies: [HTTPCookie] = []
    func cookies(for url: URL, completion: @escaping ([HTTPCookie]) -> Void) { completion(cookies) }
}

private final class HealthFakeConnection: EventStreamConnection {
    private let onEvent: (ChatEvent) -> Void
    init(onEvent: @escaping (ChatEvent) -> Void) { self.onEvent = onEvent }
    func emit(_ event: ChatEvent) { onEvent(event) }
    func cancel() {}
}

private final class HealthFakeTransport: EventStreamTransport {
    struct Open { let origin: Origin; let connection: HealthFakeConnection }
    private(set) var opens: [Open] = []

    func open(origin: Origin, cookieHeader: String, onEvent: @escaping (ChatEvent) -> Void,
              onClose: @escaping (EventStreamCloseReason) -> Void) -> EventStreamConnection? {
        let connection = HealthFakeConnection(onEvent: onEvent)
        opens.append(Open(origin: origin, connection: connection))
        return connection
    }
}

@MainActor
private final class HealthFakeBackgroundSources: BackgroundNotificationSourcing {
    var all: [BackgroundNotificationSource] = []
    var cookies: [String: [HTTPCookie]] = [:]
    var requests: [String: ServerSwitchRequest] = [:]
    let subject = PassthroughSubject<Void, Never>()
    var changes: AnyPublisher<Void, Never> { subject.eraseToAnyPublisher() }
    func sources(excluding current: Origin?) -> [BackgroundNotificationSource] {
        all.filter { $0.origin.canonicalKey != current?.canonicalKey }
    }
    func readCookies(for source: BackgroundNotificationSource, url: URL, completion: @escaping ([HTTPCookie]?) -> Void) {
        completion(cookies[source.origin.canonicalKey])
    }
    func switchRequest(for origin: Origin) -> ServerSwitchRequest? { requests[origin.canonicalKey] }
}

@MainActor
final class ServerHealthAlertTests: XCTestCase {
    private let origin = Origin("http://127.0.0.1:45999")!
    private let remote = Origin("https://example.com")!
    private let hostA = Origin("https://a.example")!
    private let eventID = "a1b2c3d4e5f60718293a4b5c6d7e8f90"
    private let laterEventID = "b1b2c3d4e5f60718293a4b5c6d7e8f91"

    private func settle() async {
        try? await Task.sleep(nanoseconds: 20_000_000)
    }

    private func settleSync(_ seconds: TimeInterval = 0.25) {
        RunLoop.main.run(until: Date().addingTimeInterval(seconds))
    }

    @discardableResult
    private func waitUntil(timeout: TimeInterval = 2, _ condition: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if condition() { return true }
            RunLoop.main.run(until: Date().addingTimeInterval(0.01))
        }
        return condition()
    }

    private func cookie() -> HTTPCookie {
        HTTPCookie(properties: [.name: "ciao_session", .value: "secret", .domain: "127.0.0.1", .path: "/"])!
    }

    private func makeController(
        status: AppSessionStatus,
        client: HealthFakeNotificationClient,
        transport: HealthFakeTransport,
        preference: HealthMemoryPreference = HealthMemoryPreference(),
        present: @escaping () -> Void = {},
        openChat: @escaping (String) -> Bool = { _ in true },
        background: BackgroundNotificationSourcing? = nil,
        switchServer: ((ServerSwitchRequest) -> Void)? = nil,
        openServerSettings: ((Origin) -> Bool)? = nil
    ) -> ChatNotificationController {
        let provider = HealthFakeCookieProvider()
        provider.cookies = [cookie()]
        return ChatNotificationController(
            status: status,
            permission: client,
            preferences: preference,
            transport: transport,
            cookieProviderFactory: { _ in provider },
            presentWindow: present,
            openChat: openChat,
            now: { Date(timeIntervalSince1970: 1_000_000) },
            background: background,
            switchServer: switchServer,
            openServerSettings: openServerSettings
        )
    }

    // MARK: Decoder and safe input

    func testDecoderReadsHealthAlertAndIgnoresMalformedPayloads() {
        let valid = Data("""
        {"type":"server_health_alert","event_id":"\(eventID)","title":"Ciaobot server","body":"Your server needs attention. Open Settings → Server for details."}
        """.utf8)
        XCTAssertEqual(
            ChatEventDecoder.decode(valid),
            .serverHealthAlert(eventID: eventID, title: "Ciaobot server", body: "Your server needs attention. Open Settings → Server for details.")
        )
        for payload in [
            #"{"type":"server_health_alert","event_id":"not-a-uuid","title":"Ciaobot server","body":"Body"}"#,
            #"{"type":"server_health_alert","event_id":"A1B2C3D4E5F60718293A4B5C6D7E8F90","title":"Ciaobot server","body":"Body"}"#,
            #"{"type":"server_health_alert","event_id":"a1b2c3d4-e5f6-0718-293a-4b5c6d7e8f90","title":"Ciaobot server","body":"Body"}"#,
            #"{"type":"server_health_alert","event_id":"\#(eventID)","title":" ","body":"Body"}"#,
            #"{"type":"server_health_alert","event_id":"\#(eventID)","title":"Ciaobot server","body":""}"#,
            #"{"type":"server_health_alert","event_id":"\#(eventID)","title":"Ciaobot server"}"#,
        ] {
            XCTAssertEqual(ChatEventDecoder.decode(Data(payload.utf8)), .ignored, payload)
        }
    }

    func testRulesSanitizeAndBoundTextAndValidateEventID() throws {
        let dirtyTitle = "Ciaobot\nserver\u{202E}\u{0007}"
        let dirtyBody = "Your\u{0007} server\nneeds attention."
        let clean = try XCTUnwrap(ServerHealthAlertRules.payload(eventID: eventID, title: dirtyTitle, body: dirtyBody))
        XCTAssertEqual(clean.eventID, eventID)
        XCTAssertEqual(clean.title, "Ciaobot server")
        XCTAssertEqual(clean.body, "Your server needs attention.")

        let longTitle = String(repeating: "t", count: ServerHealthAlertRules.maxTitleLength + 20)
        let longBody = String(repeating: "b", count: ServerHealthAlertRules.maxBodyLength + 20)
        let bounded = try XCTUnwrap(ServerHealthAlertRules.payload(eventID: eventID, title: longTitle, body: longBody))
        XCTAssertEqual(bounded.title.count, ServerHealthAlertRules.maxTitleLength)
        XCTAssertEqual(bounded.body.count, ServerHealthAlertRules.maxBodyLength)

        XCTAssertNil(ServerHealthAlertRules.payload(eventID: "abc", title: "Title", body: "Body"))
        XCTAssertNil(ServerHealthAlertRules.payload(eventID: eventID.uppercased(), title: "Title", body: "Body"))
        XCTAssertNil(ServerHealthAlertRules.payload(eventID: eventID, title: "\n\t", body: "Body"))
        XCTAssertNil(ServerHealthAlertRules.payload(eventID: eventID, title: "Title", body: "\u{202E}"))
        XCTAssertFalse(ServerHealthAlertTarget(eventID: eventID, origin: "https://example.com/path").isValid)
        XCTAssertFalse(ServerHealthAlertTarget(eventID: eventID, origin: "https://EXAMPLE.com:443").isValid)
        XCTAssertTrue(ServerHealthAlertTarget(eventID: eventID, origin: origin.canonicalKey).isValid)
    }

    // MARK: Delivery and unread chats

    func testHealthAlertDeliversOnlyAfterSnapshotWhenEnabledAndNeverTouchesChatNotifications() async {
        let status = AppSessionStatus()
        status.reportConnected(origin, dataStore: WKWebsiteDataStore.nonPersistent())
        let client = HealthFakeNotificationClient()
        let transport = HealthFakeTransport()
        let controller = makeController(status: status, client: client, transport: transport)

        controller.start()
        await settle()
        XCTAssertEqual(controller.state, .on)
        let connection = transport.opens[0].connection

        // Before the snapshot baseline, an alert is not a fresh incident.
        connection.emit(.serverHealthAlert(eventID: eventID, title: "Ciaobot server", body: "Generic body"))
        XCTAssertTrue(client.deliveredHealth.isEmpty)

        connection.emit(.snapshot(activeChatIDs: []))
        connection.emit(.resultReady(chatID: "chat-1", title: "Answer", snippet: "Done", workspace: ""))
        XCTAssertEqual(client.delivered.count, 1)

        connection.emit(.serverHealthAlert(eventID: eventID, title: "Ciaobot\nserver\u{202E}", body: "Your\u{0007} server needs attention."))
        XCTAssertEqual(client.deliveredHealth.count, 1)
        let alert = client.deliveredHealth[0]
        XCTAssertEqual(alert.title, "Ciaobot server")
        XCTAssertEqual(alert.body, "Your server needs attention.")
        XCTAssertEqual(alert.target, ServerHealthAlertTarget(eventID: eventID, origin: origin.canonicalKey))
        XCTAssertEqual(alert.identifier, ChatNotificationController.serverHealthNotificationIdentifier(
            origin: origin.canonicalKey, eventID: eventID))
        XCTAssertNotEqual(alert.identifier, client.delivered[0].identifier)
        XCTAssertTrue(client.removed.isEmpty, "A health alert never withdraws a chat banner.")

        // The same incident delivered twice in one connection is suppressed.
        connection.emit(.serverHealthAlert(eventID: eventID, title: "Ciaobot server", body: "Generic body"))
        XCTAssertEqual(client.deliveredHealth.count, 1)

        // The chat result dedupe map is untouched by the health alert.
        connection.emit(.resultReady(chatID: "chat-1", title: "Answer", snippet: "Done", workspace: ""))
        XCTAssertEqual(client.delivered.count, 1)

        // Reading the chat withdraws only the chat banner, never the alert.
        connection.emit(.chatRead(chatID: "chat-1"))
        XCTAssertEqual(client.removed, [ChatNotificationController.notificationIdentifier(
            origin: origin.canonicalKey, chatID: "chat-1")])
        XCTAssertEqual(client.deliveredHealth.count, 1)

        // A new incident event id is delivered.
        connection.emit(.serverHealthAlert(eventID: laterEventID, title: "Ciaobot server", body: "Second body"))
        XCTAssertEqual(client.deliveredHealth.count, 2)
        controller.stop()
    }

    func testHealthAlertIsIgnoredWhenNotificationsAreOff() async {
        let status = AppSessionStatus()
        status.reportConnected(origin, dataStore: WKWebsiteDataStore.nonPersistent())
        let client = HealthFakeNotificationClient()
        client.authorization = .notDetermined
        let transport = HealthFakeTransport()
        let preference = HealthMemoryPreference(false)
        let controller = makeController(status: status, client: client, transport: transport, preference: preference)

        controller.start()
        await settle()
        XCTAssertEqual(controller.state, .off)
        XCTAssertTrue(transport.opens.isEmpty)
        XCTAssertTrue(client.deliveredHealth.isEmpty)
        XCTAssertEqual(client.requestCount, 0, "A health alert never prompts for permission.")
        controller.stop()
    }

    func testBackgroundHealthAlertDeliversAndDeduplicatesPerOrigin() async throws {
        let status = AppSessionStatus()
        status.reportConnected(origin, dataStore: WKWebsiteDataStore.nonPersistent())
        let client = HealthFakeNotificationClient()
        let transport = HealthFakeTransport()
        let sources = HealthFakeBackgroundSources()
        sources.all = [BackgroundNotificationSource(origin: hostA, tlsIdentity: nil)]
        sources.cookies[hostA.canonicalKey] = [HTTPCookie(properties: [
            .name: "ciao_session", .value: "a-secret", .domain: "a.example", .path: "/", .secure: "TRUE",
        ])!]
        let controller = makeController(
            status: status, client: client, transport: transport, background: sources)

        controller.start()
        await settle()
        let foreground = try XCTUnwrap(transport.opens.first { $0.origin == origin }?.connection)
        let background = try XCTUnwrap(transport.opens.first { $0.origin == hostA }?.connection)

        background.emit(.snapshot(activeChatIDs: []))
        foreground.emit(.snapshot(activeChatIDs: []))
        background.emit(.serverHealthAlert(eventID: eventID, title: "Ciaobot server", body: "Background body"))
        foreground.emit(.serverHealthAlert(eventID: eventID, title: "Ciaobot server", body: "Foreground body"))

        XCTAssertEqual(client.deliveredHealth.count, 2)
        XCTAssertEqual(client.deliveredHealth.map(\.target.origin), [hostA.canonicalKey, origin.canonicalKey])
        XCTAssertNotEqual(client.deliveredHealth[0].identifier, client.deliveredHealth[1].identifier)

        background.emit(.serverHealthAlert(eventID: eventID, title: "Ciaobot server", body: "Background body"))
        XCTAssertEqual(client.deliveredHealth.count, 2, "The same origin and event id is suppressed across streams.")
        controller.stop()
    }

    // MARK: Click routing

    func testHealthTapOpensAdvancedSettingsForTheMatchingConnectedServer() {
        let status = AppSessionStatus()
        status.reportConnected(origin, dataStore: WKWebsiteDataStore.nonPersistent())
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let webView = WKWebView(frame: .zero, configuration: configuration)
        var loads: [(WKWebView, URL)] = []
        var openedChats: [String] = []
        status.loadChatURL = { view, url in loads.append((view, url)) }
        status.attachWebView(webView, for: origin)

        let client = HealthFakeNotificationClient()
        let transport = HealthFakeTransport()
        var presented = 0
        let controller = makeController(
            status: status, client: client, transport: transport,
            present: { presented += 1 },
            openChat: { openedChats.append($0); return true }
        )
        controller.start()
        settleSync()

        client.activateHealth(ServerHealthAlertTarget(eventID: eventID, origin: origin.canonicalKey))
        XCTAssertEqual(presented, 1)
        XCTAssertTrue(openedChats.isEmpty, "A health alert never opens a chat.")
        XCTAssertEqual(loads.count, 1)
        XCTAssertTrue(loads[0].0 === webView)
        XCTAssertEqual(loads[0].1.absoluteString, "\(origin.canonicalKey)/settings/advanced")
        XCTAssertEqual(loads[0].1.path, "/settings/advanced")

        // Invalid or foreign targets are refused before presenting or loading.
        client.activateHealth(ServerHealthAlertTarget(eventID: "bad", origin: origin.canonicalKey))
        client.activateHealth(ServerHealthAlertTarget(eventID: eventID, origin: "https://other.example"))
        XCTAssertEqual(presented, 1)
        XCTAssertEqual(loads.count, 1)
        controller.stop()
    }

    func testHealthTapOnBackgroundServerSwitchesThenOpensAdvancedSettingsOnceConnected() {
        let status = AppSessionStatus()
        status.reportConnected(origin, dataStore: WKWebsiteDataStore.nonPersistent())
        let client = HealthFakeNotificationClient()
        let transport = HealthFakeTransport()
        let sources = HealthFakeBackgroundSources()
        sources.all = [BackgroundNotificationSource(origin: hostA, tlsIdentity: nil)]
        sources.cookies[hostA.canonicalKey] = [cookie()]
        sources.requests[hostA.canonicalKey] = .host(hostA)
        var presented = 0
        var switches: [ServerSwitchRequest] = []
        let controller = makeController(
            status: status, client: client, transport: transport,
            present: { presented += 1 },
            background: sources,
            switchServer: { switches.append($0) }
        )
        controller.start()
        settleSync()

        var loads: [(WKWebView, URL)] = []
        status.loadChatURL = { view, url in loads.append((view, url)) }
        client.activateHealth(ServerHealthAlertTarget(eventID: eventID, origin: hostA.canonicalKey))
        XCTAssertEqual(presented, 1)
        XCTAssertEqual(switches, [.host(hostA)])
        XCTAssertTrue(loads.isEmpty, "Nothing opens on the previously connected server.")

        // Connected to the right server, but its web view has not attached yet.
        status.reportConnected(hostA, dataStore: WKWebsiteDataStore.nonPersistent())
        settleSync(0.05)
        XCTAssertTrue(loads.isEmpty)

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let webView = WKWebView(frame: .zero, configuration: configuration)
        status.attachWebView(webView, for: hostA)
        XCTAssertTrue(waitUntil(timeout: 2) { loads.count == 1 }, "The pending settings route never opened.")
        XCTAssertEqual(loads[0].1.absoluteString, "\(hostA.url.absoluteString)/settings/advanced")
        XCTAssertEqual(loads[0].1.path, "/settings/advanced")
        controller.stop()
    }

    func testClickPolicyRoutesOnlyDefaultHealthClicksToTheirServer() {
        let userInfo: [AnyHashable: Any] = [
            "kind": "server_health",
            "origin": origin.canonicalKey,
            "event_id": eventID,
        ]
        XCTAssertEqual(
            NotificationResponsePolicy.activation(
                actionIdentifier: UNNotificationDefaultActionIdentifier,
                categoryIdentifier: ServerHealthAlertNotification.categoryIdentifier,
                userInfo: userInfo),
            .serverHealth(ServerHealthAlertTarget(eventID: eventID, origin: origin.canonicalKey))
        )
        XCTAssertNil(NotificationResponsePolicy.activation(
            actionIdentifier: UNNotificationDismissActionIdentifier,
            categoryIdentifier: ServerHealthAlertNotification.categoryIdentifier,
            userInfo: userInfo))
        XCTAssertNil(NotificationResponsePolicy.activation(
            actionIdentifier: "CUSTOM",
            categoryIdentifier: ServerHealthAlertNotification.categoryIdentifier,
            userInfo: userInfo))
        XCTAssertNil(NotificationResponsePolicy.activation(
            actionIdentifier: UNNotificationDefaultActionIdentifier,
            categoryIdentifier: ServerHealthAlertNotification.categoryIdentifier,
            userInfo: ["kind": "server_health", "origin": origin.canonicalKey, "event_id": "bad"]))
        XCTAssertNil(NotificationResponsePolicy.activation(
            actionIdentifier: UNNotificationDefaultActionIdentifier,
            categoryIdentifier: ServerHealthAlertNotification.categoryIdentifier,
            userInfo: ["kind": "server_health", "origin": "https://example.com/path", "event_id": eventID]))
        XCTAssertNil(NotificationResponsePolicy.target(
            actionIdentifier: UNNotificationDefaultActionIdentifier, userInfo: userInfo))

        let chatInfo: [AnyHashable: Any] = ["chat_id": "chat-1", "origin": origin.canonicalKey]
        XCTAssertEqual(
            NotificationResponsePolicy.activation(
                actionIdentifier: UNNotificationDefaultActionIdentifier,
                categoryIdentifier: "",
                userInfo: chatInfo),
            .chat(ChatNotificationTarget(chatID: "chat-1", origin: origin.canonicalKey))
        )
    }

    func testServerHealthIdentifiersAreStableAndScopedToOriginAndEvent() {
        let first = ChatNotificationController.serverHealthNotificationIdentifier(
            origin: origin.canonicalKey, eventID: eventID)
        let same = ChatNotificationController.serverHealthNotificationIdentifier(
            origin: origin.canonicalKey, eventID: eventID)
        let otherEvent = ChatNotificationController.serverHealthNotificationIdentifier(
            origin: origin.canonicalKey, eventID: laterEventID)
        let otherOrigin = ChatNotificationController.serverHealthNotificationIdentifier(
            origin: remote.canonicalKey, eventID: eventID)
        XCTAssertEqual(first, same)
        XCTAssertNotEqual(first, otherEvent)
        XCTAssertNotEqual(first, otherOrigin)
        XCTAssertTrue(first.hasPrefix("ciaobot-server-health-"))
    }
}
