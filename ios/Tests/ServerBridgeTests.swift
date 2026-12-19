import WebKit
import XCTest
@testable import Ciaobot

final class ServerBridgeTests: XCTestCase {
    @MainActor
    func testHomeSwitcherTracksSavedNameAndLayoutMarker() async throws {
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = ServerStore(defaults: defaults)
        let server = store.add(ServerOrigin("https://studio.local:8443")!)
        store.rename(server.id, to: "  My Studio  ")
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        var paired = true
        var markers: [Bool] = []
        WebViewPool.installNativeBridge(in: config.userContentController, server: server, store: store,
                                        homeSwitcher: { markers.append($0) }, paired: { _ in paired })
        let page = WKWebView(frame: .zero, configuration: config)
        func load(_ url: URL) async throws {
            page.loadSimulatedRequest(URLRequest(url: url), responseHTML: """
                <main><div class="sidebar-brand-row"><div class="sidebar-brand"></div></div></main>
                <iframe srcdoc="hello"></iframe>
                """)
            let deadline = ContinuousClock.now + .seconds(5)
            while page.isLoading && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
        }
        func evaluate(_ script: String) async throws -> String {
            let value: Any = try await withCheckedThrowingContinuation { continuation in
                page.callAsyncJavaScript(script, in: nil, in: .page) { continuation.resume(with: $0) }
            }
            return try XCTUnwrap(value as? String)
        }
        try await load(server.origin.url)
        let sidebar = try await evaluate("return document.querySelector('.sidebar-brand-row').innerHTML")
        XCTAssertEqual(sidebar, #"<div class="sidebar-brand"></div>"#)
        let result = try await evaluate("""
            window.addEventListener('ciaobot-native-server', () => window.updated = window.ciaobotNative.serverLabel());
            document.querySelector('main').setAttribute('data-ios-home-switcher', '');
            return await window.ciaobotNative.serverLabel();
            """)
        XCTAssertEqual(result, "My Studio")
        store.rename(server.id, to: "Raffa's Mac")
        WebViewPool.notifyServerRename(in: page)
        let updated = try await evaluate("""
            document.querySelector('main').removeAttribute('data-ios-home-switcher');
            return await window.updated;
            """)
        XCTAssertEqual(updated, "Raffa's Mac")
        let child = try await evaluate("return await frames[0].webkit.messageHandlers.ciaoServerLabel.postMessage(null)")
        XCTAssertEqual(child, "")
        XCTAssertEqual(markers, [false, true, false])
        let inserted = try await evaluate("""
            const layout = document.createElement('section');
            layout.setAttribute('data-ios-home-switcher', '');
            document.body.append(layout);
            return await window.ciaobotNative.serverLabel();
            """)
        XCTAssertEqual(inserted, "Raffa's Mac")
        XCTAssertEqual(markers.last, true)
        for origin in ["https://studio.local", "http://studio.local:8443", "https://other.local:8443", server.origin.description] {
            paired = origin != server.origin.description
            try await load(ServerOrigin(origin)!.url)
            let label = try await evaluate("return await window.ciaobotNative.serverLabel()")
            XCTAssertEqual(label, "", origin)
        }
    }
}
