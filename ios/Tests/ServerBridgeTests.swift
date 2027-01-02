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
        let childLogin = try await evaluate("return await frames[0].webkit.messageHandlers.ciaoBiometrics.postMessage(null)")
        XCTAssertEqual(childLogin, "")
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
            let login = try await evaluate("return await window.ciaobotNative.biometricLogin()")
            XCTAssertEqual(login, "", origin)
            let offer = try await evaluate("return await window.ciaobotNative.offerBiometrics('test')")
            XCTAssertEqual(offer, "", origin)
        }
    }

    @MainActor
    func testPageColourAndThemeChoiceReachTheApp() async throws {
        let server = Server(origin: ServerOrigin("https://studio.local:8443")!)
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        var seen: [PageAppearance] = []
        WebViewPool.installNativeBridge(in: config.userContentController, server: server,
                                        homeSwitcher: { _ in }, appearance: { seen.append($0) }, paired: { _ in true })
        let page = WKWebView(frame: .zero, configuration: config)
        func wait(for canvas: String, _ theme: String) async throws {
            let expected = try XCTUnwrap(PageAppearance(["canvas": canvas, "theme": theme]))
            let deadline = ContinuousClock.now + .seconds(5)
            while seen.last != expected && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
            XCTAssertEqual(seen.last, expected)
        }
        // A server that publishes no choice: its colour still applies.
        page.loadSimulatedRequest(URLRequest(url: server.origin.url), responseHTML: """
            <style>:root { --bg: #1a1a2e } :root.theme-light { --bg: #f4f4fa } body { background: var(--bg) }</style><main></main>
            """)
        try await wait(for: "rgb(26, 26, 46)", "")
        XCTAssertNil(seen.last?.scheme)
        _ = try await page.evaluateJavaScript("document.documentElement.style.setProperty('--bg', '#0b3b3c'); document.documentElement.dataset.themeChoice = 'dark'")
        try await wait(for: "rgb(11, 59, 60)", "dark")
        XCTAssertEqual(seen.last?.scheme, .dark)
        // Light to System keeps the colour; only the choice changes.
        _ = try await page.evaluateJavaScript("document.documentElement.dataset.themeChoice = 'system'")
        try await wait(for: "rgb(11, 59, 60)", "system")
        XCTAssertNil(seen.last?.scheme)
    }

    @MainActor
    func testOnlyTheServersOwnPageReportsItsLanguage() async throws {
        let server = Server(origin: ServerOrigin("https://studio.local:8443")!)
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        var reports: [String] = []
        WebViewPool.installNativeBridge(in: config.userContentController, server: server, homeSwitcher: { _ in },
                                        language: { reports.append($0 as? String ?? "") }, paired: { _ in true })
        let page = WKWebView(frame: .zero, configuration: config)
        for origin in ["https://other.local:8443", server.origin.description] {
            page.loadSimulatedRequest(URLRequest(url: ServerOrigin(origin)!.url), responseHTML: "<main></main>")
            let deadline = ContinuousClock.now + .seconds(5)
            while page.isLoading && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
            _ = try await page.evaluateJavaScript("window.webkit.messageHandlers.ciaobotLanguage.postMessage('\(origin == server.origin.description ? "tr" : "de")'); true")
        }
        let deadline = ContinuousClock.now + .seconds(5)
        while reports.isEmpty && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(reports, ["tr"])
    }

    func testEveryLanguageShipsWithTheAppAndItsExtensions() throws {
        let plugins = try XCTUnwrap(Bundle.main.builtInPlugInsURL)
        let extensions = try ["CiaobotWidgets", "CiaobotShare"].map { name in
            try XCTUnwrap(Bundle(url: plugins.appendingPathComponent("\(name).appex")), name)
        }
        let labels = ["en": "New chat", "it": "Nuova chat", "de": "Neuer Chat",
                      "fr": "Nouvelle discussion", "es": "Nuevo chat", "tr": "Yeni sohbet"]
        XCTAssertEqual(Set(labels.keys), Set(NativeLanguage.supported))
        defer { _ = NativeLanguage.report("auto") }
        for (language, label) in labels {
            _ = NativeLanguage.report(language)
            XCTAssertEqual(QuickAction.chat.label, label)
            // The host's lookup alone cannot detect a missing extension resource.
            for bundle in [Bundle.main] + extensions {
                XCTAssertTrue(bundle.localizations.contains(language), "\(bundle.bundleURL.lastPathComponent): \(language)")
                XCTAssertEqual(NativeLanguage.text("New chat", language: language, in: bundle), label,
                               "\(bundle.bundleURL.lastPathComponent): \(language)")
            }
        }
    }

    func testPageAppearanceRejectsAnythingButAnOpaqueColour() {
        for canvas in ["rgba(0, 0, 0, 0)", "rgb(300, 0, 0)", "#1a1a2e", "", "red; x"] {
            XCTAssertNil(PageAppearance(["canvas": canvas]), canvas)
        }
        XCTAssertNil(PageAppearance(["haptic": "selection"]))
    }
}
