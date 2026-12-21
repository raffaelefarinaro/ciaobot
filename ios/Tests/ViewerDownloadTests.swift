import Network
import WebKit
import XCTest
@testable import Ciaobot

@MainActor
final class ViewerDownloadTests: XCTestCase {
    private let route = "/api/workspace-binary?path=%2Fvault%2FA%20%26%20B%2B%C3%A9.HTML&download=1"

    func testOnlyOriginalHTMLOnPairedOrigin() throws {
        let origin = ServerOrigin("https://studio.local:8443")!
        let valid = origin.description + route
        XCTAssertEqual(ViewerDownload.filename(for: URL(string: valid)!, origin: origin), "A & B+é.HTML")
        for invalid in ["https://other.local:8443" + route, "https://studio.local" + route,
                        "https://name@studio.local:8443" + route, valid + "&path=x.htm", valid + "#x",
                        valid.replacingOccurrences(of: "download=1", with: "download=0"),
                        valid.replacingOccurrences(of: ".HTML", with: ".pdf"),
                        valid.replacingOccurrences(of: ".HTML", with: "%00.html"),
                        valid.replacingOccurrences(of: "binary", with: "html")] {
            XCTAssertNil(ViewerDownload.filename(for: try XCTUnwrap(URL(string: invalid)), origin: origin), invalid)
        }
    }

    func testScriptClickIsCancelledAndPageCannotPost() async throws {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let origin = ServerOrigin("https://studio.local")!
        var requests = 0
        _ = ViewerDownload(controller: config.userContentController, origin: origin) { _ in
            requests += 1
            return false
        }
        let page = WKWebView(frame: .zero, configuration: config)
        page.loadSimulatedRequest(URLRequest(url: origin.url), responseHTML: """
            <a download href="\(route)">Download Anyway</a><iframe sandbox="allow-scripts" srcdoc="hello"></iframe>
            """)
        try await waitUntil { !page.isLoading }
        let result = try await page.evaluateJavaScript("""
            (() => {
              let prevented = false;
              const link = document.querySelector('a');
              link.onclick = e => { prevented = e.defaultPrevented; e.preventDefault() };
              link.click();
              return prevented && !window.webkit?.messageHandlers?.viewerDownload;
            })()
            """)
        XCTAssertEqual(result as? Bool, true)
        XCTAssertEqual(requests, 0)
    }

    func testAuthenticatedExportAndPickerCancellation() async throws {
        try await exerciseTransfer(.success)
    }

    func testRedirectRejectedBeforeFollowing() async throws {
        try await exerciseTransfer(.redirect)
    }

    func testTruncatedFileIsRemoved() async throws {
        try await exerciseTransfer(.truncated)
    }

    private enum Response { case success, redirect, truncated }

    private func exerciseTransfer(_ scenario: Response) async throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: parameters)
        defer { listener.cancel() }
        listener.newConnectionHandler = { connection in
            connection.start(queue: .main)
            connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, _, _ in
                let request = String(decoding: data ?? Data(), as: UTF8.self)
                XCTAssertTrue(request.hasPrefix("GET /api/workspace-binary?"))
                let allowed = request.contains("Cookie: ciao_session=test")
                XCTAssertTrue(allowed)
                let headers = ["HTTP/1.1 \(allowed ? "200 OK" : "401 Unauthorized")",
                               "Content-Disposition: attachment; filename=ignored.txt",
                               "Content-Type: application/octet-stream",
                               "Content-Length: \(scenario == .truncated ? 10 : 5)", "Connection: close"]
                let response = scenario == .redirect
                    ? "HTTP/1.1 302 Found\r\nLocation: /elsewhere\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    : headers.joined(separator: "\r\n") + "\r\n\r\nhello"
                connection.send(content: Data(response.utf8), completion: .contentProcessed { _ in connection.cancel() })
            }
        }
        listener.start(queue: .main)
        try await waitUntil { (listener.port?.rawValue ?? 0) > 0 }
        let port = try XCTUnwrap(listener.port)
        let origin = try XCTUnwrap(ServerOrigin("http://127.0.0.1:\(port.rawValue)"), "Port: \(port)")
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let cookie = try XCTUnwrap(HTTPCookie(properties: [.domain: origin.host, .path: "/",
                                                          .name: "ciao_session", .value: "test"]))
        await config.websiteDataStore.httpCookieStore.setCookie(cookie)
        let bridge = ViewerDownload(controller: config.userContentController, origin: origin) { _ in true }
        let page = WKWebView(frame: .zero, configuration: config)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        let root = UIViewController()
        window.rootViewController = root
        root.view.addSubview(page)
        window.makeKeyAndVisible()
        defer { bridge.cancel(); window.isHidden = true }
        let viewer = origin.url(path: "/viewer")
        page.loadSimulatedRequest(URLRequest(url: viewer), responseHTML: "<p>Viewer</p>")
        try await waitUntil { !page.isLoading }
        // Exercise the privileged side of the isolated listener without faking a DOM tap.
        page.evaluateJavaScript("""
            window.webkit.messageHandlers.viewerDownload.postMessage('\(origin.description + route)')
            """, in: nil, in: ViewerDownload.world)
        try await waitUntil { root.presentedViewController != nil }
        XCTAssertEqual(page.url, viewer)
        if scenario != .success {
            XCTAssertTrue(root.presentedViewController is UIAlertController)
            XCTAssertNil(bridge.stagedURL)
            return
        }
        let picker = try XCTUnwrap(root.presentedViewController as? UIDocumentPickerViewController)
        let url = try XCTUnwrap(bridge.stagedURL)
        XCTAssertEqual(url.lastPathComponent, "A & B+é.HTML")
        XCTAssertEqual(try Data(contentsOf: url), Data("hello".utf8))
        bridge.documentPickerWasCancelled(picker)
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.deletingLastPathComponent().path))
    }

    private func waitUntil(_ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(8)
        while !condition(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertTrue(condition())
    }
}
