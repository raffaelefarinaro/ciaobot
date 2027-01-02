import WebKit
import XCTest
@testable import Ciaobot

final class BiometricLoginTests: XCTestCase {
    let origin = ServerOrigin("https://studio.local:8443")!

    func testRegistrationAloneSendsSessionAndPassword() throws {
        let api = BiometricAPI(origin: origin)
        let registration = try api.request(.register(password: "test-password", session: "session"))
        XCTAssertEqual(registration.value(forHTTPHeaderField: "Cookie"), "ciao_session=session")
        XCTAssertEqual(registration.url?.path, "/api/auth/biometric/register")
        for (action, key) in [(BiometricAPI.Action.login("test"), "credential"), (.revoke("test"), "revocation")] {
            let request = try api.request(action)
            XCTAssertNil(request.value(forHTTPHeaderField: "Cookie"))
            XCTAssertFalse(request.httpShouldHandleCookies)
            XCTAssertEqual(request.value(forHTTPHeaderField: "Origin"), origin.description)
            XCTAssertEqual(try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.httpBody)), [key: "test"])
            XCTAssertThrowsError(try BiometricAPI(origin: ServerOrigin("http://studio.local")!).request(action))
        }
    }

    func testOnlyPairedSessionCookieAccepted() {
        let api = BiometricAPI(origin: origin)
        func cookie(_ url: URL, _ header: String, status: Int = 200) -> HTTPCookie? {
            api.cookie(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: ["Set-Cookie": header])!)
        }
        let header = "ciao_session=abc; HttpOnly; Secure; Path=/; Max-Age=3600"
        XCTAssertEqual(cookie(origin.url, header)?.value, "abc")
        XCTAssertNil(cookie(origin.url, header, status: 401))
        XCTAssertNil(cookie(origin.url, "ciao_session=abc; Path=/"))
        XCTAssertNil(cookie(origin.url, "ciao_session=abc; HttpOnly; Path=/"))
        XCTAssertNil(cookie(origin.url, header + "; Domain=other.local"))
        XCTAssertNil(cookie(ServerOrigin("https://studio.local")!.url, header))
    }

    func testSecretsScopedToPairingAndPurpose() {
        let first = BiometricKeychain(server: Server(origin: origin))
        let second = BiometricKeychain(server: Server(origin: origin))
        XCTAssertNotEqual(first.query(revokeOnly: false) as NSDictionary, second.query(revokeOnly: false) as NSDictionary)
        XCTAssertNotEqual(first.query(revokeOnly: false) as NSDictionary, first.query(revokeOnly: true) as NSDictionary)
        XCTAssertNil(first.query(revokeOnly: false)[kSecAttrAccessGroup as String])
    }
}
