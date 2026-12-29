import WebKit
import XCTest
@testable import Ciaobot

@MainActor
final class SettingsDownloadTests: XCTestCase {
    private struct Fixture {
        let origin: ServerOrigin
        let config: WKWebViewConfiguration
        let bridge: ViewerDownload
        let page: WKWebView
        let window: UIWindow
        let root: UIViewController
        let cookie: HTTPCookie
        let session: SessionVault.Session
    }

    private func fixture(signedIn: Bool = true, paired: Bool = true, route: String = "/settings/advanced") async throws -> Fixture {
        let origin = try XCTUnwrap(ServerOrigin("https://studio.local:8443"))
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let cookie = try XCTUnwrap(HTTPCookie(properties: [
            .domain: origin.host, .path: "/", .name: "ciao_session", .value: "test",
        ]))
        await config.websiteDataStore.httpCookieStore.setCookie(cookie)
        let session = SessionVault.Session(value: cookie.value, expires: cookie.expiresDate)
        let bridge = ViewerDownload(controller: config.userContentController, origin: origin) { _ in paired }
        if signedIn { bridge.sessionChanged(session) }
        let page = WKWebView(frame: .zero, configuration: config)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        let root = UIViewController()
        window.rootViewController = root
        root.view.addSubview(page)
        window.makeKeyAndVisible()
        page.loadSimulatedRequest(URLRequest(url: origin.url(path: route)), responseHTML: "<p>Server settings</p>")
        try await waitUntil { !page.isLoading }
        return Fixture(origin: origin, config: config, bridge: bridge, page: page, window: window,
                       root: root, cookie: cookie, session: session)
    }

    func testSettingsBlobFilenameAllowlist() {
        XCTAssertEqual(ViewerDownload.SettingsBlob.parse("ciaobot-backup.ciaobak"),
                       .init(name: "ciaobot-backup.ciaobak", kind: .encryptedBackup))
        XCTAssertEqual(ViewerDownload.SettingsBlob.parse("ciaobot-backup-20261229-120000.ciaobak"),
                       .init(name: "ciaobot-backup-20261229-120000.ciaobak", kind: .encryptedBackup))
        XCTAssertEqual(ViewerDownload.SettingsBlob.parse("ciaobot-server-health-2026-12-29T12-51-00-123Z.json"),
                       .init(name: "ciaobot-server-health-2026-12-29T12-51-00-123Z.json", kind: .healthReport))
        for invalid in [
            "", "ciaobot-backup", "ciaobot-backup.ciaobak.exe", "ciaobot-backup.ciaobak/evil",
            "../ciaobot-backup.ciaobak", "folder/ciaobot-backup.ciaobak", "ciaobot-backup.ciaobak\n",
            "ciaobot-backup x.ciaobak", "ciaobot-backupX.ciaobak", "other-backup.ciaobak",
            "ciaobot-server-health-.json", "ciaobot-server-health-a.JSON",
            "ciaobot-server-health-../a.json", "ciaobot-server-health-a.json ",
        ] {
            XCTAssertNil(ViewerDownload.SettingsBlob.parse(invalid), invalid)
        }
        XCTAssertNil(ViewerDownload.SettingsBlob.parse("ciaobot-backup-" + String(repeating: "a", count: 200) + ".ciaobak"))
    }

    func testOnlySameOriginBlobOnSettingsRoute() throws {
        let origin = try XCTUnwrap(ServerOrigin("https://studio.local:8443"))
        func blob(_ originText: String) throws -> URL {
            try XCTUnwrap(URL(string: "blob:\(originText)/550e8400-e29b-41d4-a716-446655440000"))
        }
        XCTAssertTrue(ViewerDownload.isSameOriginBlob(try blob(origin.description), origin: origin))
        for invalid in ["https://studio.local", "http://studio.local:8443", "https://other.local:8443",
                        "https://user@studio.local:8443"] {
            XCTAssertFalse(ViewerDownload.isSameOriginBlob(try blob(invalid), origin: origin), invalid)
        }
        XCTAssertFalse(ViewerDownload.isSameOriginBlob(try XCTUnwrap(URL(string: "blob:null/abc")), origin: origin))
        XCTAssertFalse(ViewerDownload.isSameOriginBlob(origin.url(path: "/settings/advanced"), origin: origin))

        XCTAssertTrue(ViewerDownload.isSettingsRoute(try XCTUnwrap(URL(string: "https://studio.local:8443/settings/advanced")), origin: origin))
        XCTAssertTrue(ViewerDownload.isSettingsRoute(try XCTUnwrap(URL(string: "https://studio.local:8443/settings/advanced#restart-host")), origin: origin))
        XCTAssertFalse(ViewerDownload.isSettingsRoute(try XCTUnwrap(URL(string: "https://studio.local:8443/settings/advanced/extra")), origin: origin))
        XCTAssertFalse(ViewerDownload.isSettingsRoute(try XCTUnwrap(URL(string: "https://studio.local:8443/settings")), origin: origin))
        XCTAssertFalse(ViewerDownload.isSettingsRoute(try XCTUnwrap(URL(string: "https://other.local:8443/settings/advanced")), origin: origin))
    }

    func testBackupBlobDownloadUsesExplicitSavePicker() async throws {
        let fixture = try await fixture()
        defer { fixture.bridge.cancel(); fixture.window.isHidden = true }
        _ = try await fixture.page.evaluateJavaScript("""
            (() => {
              const blob = new Blob([new Uint8Array([1, 2, 3, 4, 5])], {type: 'application/octet-stream'});
              const link = document.createElement('a');
              link.href = URL.createObjectURL(blob);
              link.download = 'ciaobot-backup-20261229-120000.ciaobak';
              document.body.appendChild(link);
              link.click();
              link.remove();
            })()
            """)
        try await waitUntil { fixture.root.presentedViewController != nil }
        let picker = try XCTUnwrap(fixture.root.presentedViewController as? UIDocumentPickerViewController)
        let url = try XCTUnwrap(fixture.bridge.stagedURL)
        XCTAssertEqual(url.lastPathComponent, "ciaobot-backup-20261229-120000.ciaobak")
        XCTAssertEqual(try Data(contentsOf: url), Data([1, 2, 3, 4, 5]))
        fixture.bridge.documentPickerWasCancelled(picker)
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.deletingLastPathComponent().path))
    }

    func testHealthReportBlobDownloadUsesExplicitSavePicker() async throws {
        let fixture = try await fixture()
        defer { fixture.bridge.cancel(); fixture.window.isHidden = true }
        _ = try await fixture.page.evaluateJavaScript("""
            (() => {
              const text = '{"platform":"linux","version":"2.0.1"}';
              const blob = new Blob([text], {type: 'application/json'});
              const link = document.createElement('a');
              link.href = URL.createObjectURL(blob);
              link.download = 'ciaobot-server-health-2026-12-29T12-51-00-123Z.json';
              document.body.appendChild(link);
              link.click();
              link.remove();
            })()
            """)
        try await waitUntil { fixture.root.presentedViewController != nil }
        let picker = try XCTUnwrap(fixture.root.presentedViewController as? UIDocumentPickerViewController)
        let url = try XCTUnwrap(fixture.bridge.stagedURL)
        XCTAssertEqual(url.lastPathComponent, "ciaobot-server-health-2026-12-29T12-51-00-123Z.json")
        XCTAssertEqual(try Data(contentsOf: url), Data(#"{"platform":"linux","version":"2.0.1"}"#.utf8))
        fixture.bridge.documentPickerWasCancelled(picker)
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.deletingLastPathComponent().path))
    }

    func testBlobDownloadWithoutSessionOrPairingIsIgnored() async throws {
        for (signedIn, paired) in [(false, true), (true, false)] {
            let fixture = try await fixture(signedIn: signedIn, paired: paired)
            defer { fixture.bridge.cancel(); fixture.window.isHidden = true }
            _ = try await fixture.page.evaluateJavaScript("""
                (() => {
                  const blob = new Blob(['hello'], {type: 'application/octet-stream'});
                  const link = document.createElement('a');
                  link.href = URL.createObjectURL(blob);
                  link.download = 'ciaobot-backup.ciaobak';
                  document.body.appendChild(link);
                  link.click();
                  link.remove();
                })()
                """)
            try await Task.sleep(for: .milliseconds(500))
            XCTAssertNil(fixture.bridge.stagedURL)
            XCTAssertNil(fixture.root.presentedViewController)
        }
    }

    func testBlobDownloadRejectsWrongRouteAndFilename() async throws {
        for (route, filename, mime) in [
            ("/", "ciaobot-backup.ciaobak", "application/octet-stream"),
            ("/settings/advanced", "evil.ciaobak", "application/octet-stream"),
            ("/settings/advanced", "../ciaobot-backup.ciaobak", "application/octet-stream"),
        ] {
            let fixture = try await fixture(route: route)
            defer { fixture.bridge.cancel(); fixture.window.isHidden = true }
            _ = try await fixture.page.evaluateJavaScript("""
                (() => {
                  const blob = new Blob(['hello'], {type: '\(mime)'});
                  const link = document.createElement('a');
                  link.href = URL.createObjectURL(blob);
                  link.download = '\(filename)';
                  document.body.appendChild(link);
                  link.click();
                  link.remove();
                })()
                """)
            try await Task.sleep(for: .milliseconds(500))
            XCTAssertNil(fixture.bridge.stagedURL, "\(route) \(filename)")
            XCTAssertNil(fixture.root.presentedViewController, "\(route) \(filename)")
        }
    }

    func testBlobDownloadRejectsMismatchedMimeType() async throws {
        let fixture = try await fixture()
        defer { fixture.bridge.cancel(); fixture.window.isHidden = true }
        _ = try await fixture.page.evaluateJavaScript("""
            (() => {
              const blob = new Blob(['{"not":"a backup"}'], {type: 'application/json'});
              const link = document.createElement('a');
              link.href = URL.createObjectURL(blob);
              link.download = 'ciaobot-backup.ciaobak';
              document.body.appendChild(link);
              link.click();
              link.remove();
            })()
            """)
        try await waitUntil { fixture.root.presentedViewController != nil }
        XCTAssertTrue(fixture.root.presentedViewController is UIAlertController)
        XCTAssertNil(fixture.bridge.stagedURL)
    }

    private func waitUntil(_ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(8)
        while !condition(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertTrue(condition())
    }
}
