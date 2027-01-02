import XCTest
import CiaobotWidgetData
import Combine
import WebKit
import AppKit

@testable import CiaobotMac

/// Drives the real `ciaobotAppSettings` reply handler in a real `WKWebView`.
@MainActor
final class AppSettingsWebKitTests: XCTestCase {
    private static var retained: [AnyObject] = []
    private let origin = Origin("https://example.com")!

    @MainActor
    private final class LoginItem: LoginItemControlling {
        var state: LoginItemState = .notRegistered
        func refresh() {}
        func register() throws { state = .enabled }
        func unregister() throws { state = .notRegistered }
    }

    private struct Harness {
        let coordinator: WebWindow.Coordinator
        let webView: WKWebView
        let fake: AppSettingsFakeNotifications
        let settings: AppSettingsFakeSystemSettings
        let updates: AppSettingsFakeUpdates
    }

    private func makeHarness(
        withBridge: Bool = true,
        state: ChatNotificationState = .off,
        updates: AppSettingsFakeUpdates? = nil,
        deviceSettings: MenuBarController? = nil
    ) throws -> Harness {
        let updates = updates ?? AppSettingsFakeUpdates()
        let fake = AppSettingsFakeNotifications(state)
        let settings = AppSettingsFakeSystemSettings()
        var representable = WebWindow(origin: origin)
        if withBridge {
            let bridge = AppSettingsBridge()
            bridge.bind(notifications: fake, systemSettings: settings, updates: updates)
            if let deviceSettings { bridge.bindDeviceSettings(deviceSettings) }
            representable.appSettings = bridge
        }
        let coordinator = representable.makeCoordinator()
        let webView = WebWindow.Coordinator.makeWebView(origin: origin, coordinator: coordinator)
        webView.frame = NSRect(x: 0, y: 0, width: 400, height: 300)
        let window = NSWindow(contentRect: webView.frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.contentView = webView
        // Never ordered front: a shown window is retained for the whole process,
        // and enough of them starve the on-screen WebKit tests that run later
        // (WebKitDelegateTests pages stop committing after ~60 shown windows).
        Self.retained.append(window)
        Self.retained.append(coordinator)
        return Harness(coordinator: coordinator, webView: webView, fake: fake, settings: settings, updates: updates)
    }

    /// A trusted click from the main frame of the selected origin, delivered
    /// through the same entry the injected script's message reaches.
    private func click(_ h: Harness, main: Bool = true, body: Any = "click", at now: Date = Date()) {
        h.coordinator.handleTrustedActivationMessage(
            isMainFrame: main, scheme: "https", host: "example.com", port: 443, body: body, now: now
        )
    }

    private func notify(_ h: Harness, scheme: String = "https", port: Int = 443, now: Date = Date()) -> Bool {
        if case .success = h.coordinator.handleAppSettingsMessage(
            isMainFrame: true, scheme: scheme, host: "example.com", port: port,
            view: h.webView, body: ["op": "notifications"], now: now
        ) { return true }
        return false
    }

    private func load(_ harness: Harness, body: String = "<p>settings</p>") throws {
        harness.webView.loadHTMLString(
            "<!doctype html><html><body>\(body)<script>window.__ready = true;</script></body></html>",
            baseURL: origin.url
        )
        let deadline = Date().addingTimeInterval(20)
        while Date() < deadline {
            if js(harness.webView, "document.readyState === 'complete' && window.__ready === true") as? Bool == true { return }
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        }
        XCTFail("The page did not become ready")
    }

    private func js(_ webView: WKWebView, _ script: String) -> Any? {
        var result: Any?
        var done = false
        webView.evaluateJavaScript(script) { value, _ in
            result = value
            done = true
        }
        let deadline = Date().addingTimeInterval(2)
        while !done && Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.01)) }
        return result
    }

    /// Posts `payload` (a JS expression) and returns the settled outcome as
    /// JSON: `{"ok": <reply>}` or `{"err": <rejection>}`.
    private func post(_ webView: WKWebView, _ payload: String, in target: String = "window") throws -> [String: Any] {
        _ = js(webView, """
        window.__outcome = null;
        \(target).webkit.messageHandlers.ciaobotAppSettings.postMessage(\(payload)).then(
          v => { window.__outcome = JSON.stringify({ ok: v }); },
          e => { window.__outcome = JSON.stringify({ err: (e && e.message !== undefined) ? e.message : String(e) }); });
        """)
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline {
            if let raw = js(webView, "window.__outcome") as? String {
                return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any])
            }
            RunLoop.main.run(until: Date().addingTimeInterval(0.02))
        }
        XCTFail("The handler never settled")
        return [:]
    }

    private func assertRefused(_ outcome: [String: Any], file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual(outcome["err"] as? String, "refused", "\(outcome)", file: file, line: line)
        XCTAssertNil(outcome["ok"], file: file, line: line)
    }

    func testHandlerIsPresentOnlyWithABridge() throws {
        let with = try makeHarness(withBridge: true)
        try load(with)
        XCTAssertEqual(js(with.webView, "typeof window.webkit.messageHandlers.ciaobotAppSettings") as? String, "object")
        XCTAssertEqual(js(with.webView, "typeof window.webkit.messageHandlers.ciaoVoice") as? String, "object")
        XCTAssertEqual(js(with.webView, "typeof window.webkit.messageHandlers.ciaoVoiceIntent") as? String, "undefined")

        let without = try makeHarness(withBridge: false)
        try load(without)
        XCTAssertEqual(js(without.webView, "typeof window.webkit.messageHandlers.ciaobotAppSettings") as? String, "undefined")
        XCTAssertEqual(js(without.webView, "typeof window.webkit.messageHandlers.ciaoVoice") as? String, "undefined")
    }

    func testWarmQuickChatKeepsHomeStateAcrossRejectionErrorAndSuccessfulRoute() async throws {
        let h = try makeHarness()
        defer {
            h.coordinator.prepareForRelease()
            h.webView.window?.contentView = nil
        }
        let page = h.webView
        let target = try XCTUnwrap(ChatLink.url(origin: origin, chatID: "fresh"))
        page.loadHTMLString("""
            <script>
            Object.defineProperty(document, 'hidden', {value:false});
            window.draft = new WeakMap([[document, "unsent"]]);
            window.__ciaobotOpenQuickChat = async id => {
                if (window.mode === 'reject') return false;
                if (window.mode === 'error') throw new Error('cancelled');
                await Promise.resolve();
                history.pushState({}, '', '/chat/' + id);
                return true;
            };
            </script>
            """, baseURL: origin.url)
        let deadline = ContinuousClock.now + .seconds(10)
        // isLoading can still be false before WebKit starts the first navigation.
        while h.coordinator.committedNavigation == nil || page.isLoading, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(50))
        }
        let initial = try XCTUnwrap(h.coordinator.committedNavigation)
        let initialURL = try XCTUnwrap(page.url)
        // A cancelled provisional load leaves the live PWA and its drafts
        // intact. The old activation must expire even though the token returns.
        let prior = try XCTUnwrap(h.coordinator.currentGeneration)
        let first = NSObject(), second = NSObject()
        h.coordinator.handleProvisionalStart(from: page, navigation: first)
        h.coordinator.handleProvisionalStart(from: page, navigation: second)
        h.coordinator.handleProvisionalFailure(from: page, navigation: first, error: URLError(.cancelled))
        XCTAssertNil(h.coordinator.committedNavigation)
        h.coordinator.handleProvisionalFailure(from: page, navigation: second, error: URLError(.cancelled))
        let restored = try XCTUnwrap(h.coordinator.currentGeneration)
        XCTAssertNotEqual(restored, prior)
        XCTAssertNil(h.coordinator.committedNavigation(for: prior))
        XCTAssertTrue(h.coordinator.committedNavigation(for: restored) === initial)
        for mode in ["reject", "error", "success"] {
            _ = try await page.evaluateJavaScript("window.mode = '\(mode)'")
            let opened = await AppSessionStatus.routeQuickChat(in: page, from: initialURL, chatID: "fresh", target: target)
            XCTAssertEqual(opened, mode == "success")
            XCTAssertTrue(h.coordinator.committedNavigation === initial)
            XCTAssertEqual(page.url, mode == "success" ? target : initialURL)
            let draft = try await page.evaluateJavaScript("window.draft.get(document)")
            XCTAssertEqual(draft as? String, "unsent")
        }
    }

    func testWidgetDispatchRequiresVisibleReadyComposerOnExactRoute() async throws {
        let h = try makeHarness()
        defer {
            h.coordinator.prepareForRelease()
            h.webView.window?.contentView = nil
        }
        let url = try XCTUnwrap(ChatLink.url(origin: origin, chatID: "fresh"))
        h.webView.loadHTMLString("""
            <script>
            window.received = [];
            window.addEventListener('ciaobot-quick-action', e => received.push(e.detail.action));
            Object.defineProperty(document, 'hidden', {configurable: true, value: false});
            </script>
            """, baseURL: url)
        let deadline = ContinuousClock.now + .seconds(10)
        while h.webView.isLoading, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(50))
        }
        let notReady = try await QuickAction.voice.dispatch(to: h.webView, target: url)
        XCTAssertFalse(notReady)
        _ = try await h.webView.evaluateJavaScript("window.__ciaobotQuickActionsReady = true")
        let wrongChat = try await QuickAction.voice.dispatch(to: h.webView, target: origin.url)
        XCTAssertFalse(wrongChat)
        let dispatched = try await QuickAction.dictate.dispatch(to: h.webView, target: url)
        XCTAssertTrue(dispatched)
        _ = try await h.webView.evaluateJavaScript("void Object.defineProperty(document, 'hidden', {value:true})")
        let hidden = try await QuickAction.voice.dispatch(to: h.webView, target: url)
        XCTAssertFalse(hidden)
        let received = try await h.webView.evaluateJavaScript("window.received") as? [String]
        XCTAssertEqual(received, ["dictate"])
    }

    func testVoiceOnlyAcceptsCurrentMainDocumentAndReturnsStructuredData() throws {
        let h = try makeHarness()
        try load(h)
        let c = h.coordinator
        func accepts(main: Bool = true, port: Int = 443) -> Bool {
            c.acceptsVoice(view: h.webView, main: main, scheme: "https", host: "example.com", port: port)
        }
        XCTAssertTrue(accepts())
        XCTAssertFalse(accepts(main: false))
        XCTAssertFalse(accepts(port: 444))
        let id = #"a'); throw Error('oops')"#
        _ = js(h.webView, """
            window.addEventListener('ciao-voice', e => window.voiceResult = e.detail);
            window.webkit.messageHandlers.ciaoVoice.postMessage({op:'listen',id:"\(id)",language:'auto',manual:true});
            """)
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline && js(h.webView, "!!window.voiceResult") as? Bool != true {
            RunLoop.main.run(until: Date().addingTimeInterval(0.01))
        }
        XCTAssertEqual(js(h.webView, "window.voiceResult?.id") as? String, id)
        XCTAssertEqual(js(h.webView, "window.voiceResult?.type") as? String, "error")
        _ = js(h.webView, """
            window.voiceSession = { active: true };
            history.pushState({}, '', '/chat/next');
            """)
        XCTAssertTrue(accepts())
        XCTAssertEqual(js(h.webView, "window.voiceSession.active") as? Bool, true)
        c.handleProvisionalStart(from: h.webView, navigation: NSObject())
        XCTAssertFalse(accepts())
        c.prepareForRelease()
        XCTAssertFalse(accepts())
    }

    /// The main window wires only the Settings bridge. The Dock icon is the
    /// static brand icon, so no page-side workspace-colour handler exists.
    func testMainWindowExposesNoWorkspaceColourBridge() throws {
        var representable = WebWindow(origin: origin)
        let fake = AppSettingsFakeNotifications(.off)
        let settings = AppSettingsFakeSystemSettings()
        let updates = AppSettingsFakeUpdates()
        let bridge = AppSettingsBridge()
        bridge.bind(notifications: fake, systemSettings: settings, updates: updates)
        representable.appSettings = bridge
        let coordinator = representable.makeCoordinator()
        let webView = WebWindow.Coordinator.makeWebView(origin: origin, coordinator: coordinator)
        webView.frame = NSRect(x: 0, y: 0, width: 400, height: 300)
        let window = NSWindow(contentRect: webView.frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.contentView = webView
        Self.retained.append(window)
        Self.retained.append(coordinator)
        let harness = Harness(coordinator: coordinator, webView: webView, fake: fake, settings: settings, updates: updates)
        try load(harness)
        XCTAssertEqual(js(webView, "typeof window.webkit.messageHandlers.ciaobotWorkspaceColor") as? String, "undefined")
        XCTAssertEqual(js(webView, "typeof window.webkit.messageHandlers.ciaobotAppSettings") as? String, "object")
    }

    func testGetResolvesToTheSnapshotWithoutAGesture() throws {
        let h = try makeHarness(state: .on)
        try load(h)
        let outcome = try post(h.webView, "{op: 'get'}")
        let snapshot = try XCTUnwrap(outcome["ok"] as? [String: Any], "\(outcome)")
        XCTAssertEqual(snapshot["v"] as? Int, 1)
        let notifications = try XCTUnwrap(snapshot["notifications"] as? [String: Any])
        XCTAssertEqual(notifications["state"] as? String, "on")
        XCTAssertEqual(notifications["action"] as? String, "toggle")
        XCTAssertEqual(h.fake.actionCount, 0)
    }

    func testNotificationsWithoutAGestureIsRefused() throws {
        let h = try makeHarness()
        try load(h)
        assertRefused(try post(h.webView, "{op: 'notifications'}"))
        XCTAssertEqual(h.fake.actionCount, 0)
    }

    func testNotificationsWithAGestureActsOnce() throws {
        let h = try makeHarness()
        try load(h)
        click(h)
        let outcome = try post(h.webView, "{op: 'notifications'}")
        XCTAssertNotNil(outcome["ok"], "\(outcome)")
        XCTAssertEqual(h.fake.actionCount, 1)
        // The gesture is consumed: a second call needs a new click.
        assertRefused(try post(h.webView, "{op: 'notifications'}"))
        XCTAssertEqual(h.fake.actionCount, 1)
    }

    func testDeniedOpensSystemSettingsWithAGesture() throws {
        let h = try makeHarness(state: .denied)
        try load(h)
        click(h)
        XCTAssertNotNil(try post(h.webView, "{op: 'notifications'}")["ok"])
        XCTAssertEqual(h.settings.notificationSettingsCount, 1)
        XCTAssertEqual(h.fake.actionCount, 0)
    }

    func testMalformedBodiesAreRefusedEvenWithAGesture() throws {
        let h = try makeHarness()
        try load(h)
        let bodies = [
            "{op: 'notifications', extra: 1}",
            "{op: 'get', extra: 1}",
            "{op: 1}",
            "{op: null}",
            "{}",
            "{op: 'checkForUpdates', extra: 1}",
            "{op: 'setAutomaticUpdates', on: true, extra: 1}",
            "{op: 'nope'}",
            "'notifications'",
            "['notifications']",
            "null",
        ]
        for body in bodies {
            click(h)
            assertRefused(try post(h.webView, body))
        }
        XCTAssertEqual(h.fake.actionCount, 0)
    }

    func testSnapshotCarriesUpdatesWithoutAGesture() throws {
        let h = try makeHarness(updates: AppSettingsFakeUpdates(canCheck: true, automatic: true))
        try load(h)
        let outcome = try post(h.webView, "{op: 'get'}")
        let snapshot = try XCTUnwrap(outcome["ok"] as? [String: Any], "\(outcome)")
        let updates = try XCTUnwrap(snapshot["updates"] as? [String: Any])
        XCTAssertEqual(updates["available"] as? Bool, true)
        XCTAssertEqual(updates["automatic"] as? Bool, true)
        XCTAssertEqual(updates["canCheck"] as? Bool, true)
        XCTAssertEqual(h.updates.checkCount, 0)
    }

    func testCheckForUpdatesWithoutAGestureIsRefused() throws {
        let h = try makeHarness()
        try load(h)
        assertRefused(try post(h.webView, "{op: 'checkForUpdates'}"))
        XCTAssertEqual(h.updates.checkCount, 0)
    }

    func testCheckForUpdatesWithAGestureActsOnce() throws {
        let h = try makeHarness()
        try load(h)
        click(h)
        XCTAssertNotNil(try post(h.webView, "{op: 'checkForUpdates'}")["ok"])
        XCTAssertEqual(h.updates.checkCount, 1)
        assertRefused(try post(h.webView, "{op: 'checkForUpdates'}"))
        XCTAssertEqual(h.updates.checkCount, 1)
    }

    /// Available but busy: the check is refused, so the click must survive it
    /// and still back the automatic-install change that is allowed.
    func testCheckForUpdatesWhileBusyLeavesTheClickUnspent() throws {
        let h = try makeHarness(updates: AppSettingsFakeUpdates(canCheck: false))
        try load(h)
        click(h)
        assertRefused(try post(h.webView, "{op: 'checkForUpdates'}"))
        XCTAssertEqual(h.updates.checkCount, 0)
        XCTAssertNotNil(try post(h.webView, "{op: 'setAutomaticUpdates', on: true}")["ok"])
        XCTAssertEqual(h.updates.automaticSets, [true])
        assertRefused(try post(h.webView, "{op: 'checkForUpdates'}"))
        XCTAssertEqual(h.updates.checkCount, 0)
    }

    /// The converse: an available updater refuses a malformed automatic-install
    /// request, and that refusal must leave the click for the check.
    func testRefusedSetAutomaticUpdatesLeavesTheClickUnspent() throws {
        let h = try makeHarness(updates: AppSettingsFakeUpdates(canCheck: true))
        try load(h)
        click(h)
        assertRefused(try post(h.webView, "{op: 'setAutomaticUpdates', on: 'true'}"))
        XCTAssertTrue(h.updates.automaticSets.isEmpty)
        XCTAssertNotNil(try post(h.webView, "{op: 'checkForUpdates'}")["ok"])
        XCTAssertEqual(h.updates.checkCount, 1)
    }

    func testUnavailableUpdaterRefusesBothUpdateOps() throws {
        let h = try makeHarness(updates: AppSettingsFakeUpdates(reason: "No feed."))
        try load(h)
        click(h)
        assertRefused(try post(h.webView, "{op: 'checkForUpdates'}"))
        assertRefused(try post(h.webView, "{op: 'setAutomaticUpdates', on: true}"))
        XCTAssertEqual(h.updates.checkCount, 0)
        XCTAssertTrue(h.updates.automaticSets.isEmpty)
    }

    /// Each action op goes through the same three refusals: a cross-document
    /// click, a sub-frame call and a foreign-origin call. A control call from
    /// the right place succeeds, so the refusals are the guards and not a
    /// broken harness.
    func testEveryActionOpIsRefusedAcrossDocumentSubFrameAndForeignOrigin() throws {
        let ops: [(body: String, dict: [String: Any])] = [
            ("{op: 'notifications'}", ["op": "notifications"]),
            ("{op: 'checkForUpdates'}", ["op": "checkForUpdates"]),
            ("{op: 'setAutomaticUpdates', on: true}", ["op": "setAutomaticUpdates", "on": true]),
        ]
        func effects(_ h: Harness) -> Int {
            h.fake.actionCount + h.updates.checkCount + h.updates.automaticSets.count
        }
        for (body, dict) in ops {
            // Cross-document: the click belongs to the previous committed document.
            let crossed = try makeHarness()
            try load(crossed)
            click(crossed)
            let token = NSObject()
            crossed.coordinator.handleProvisionalStart(from: crossed.webView, navigation: token)
            crossed.coordinator.handleCommit(from: crossed.webView, navigation: token)
            assertRefused(try post(crossed.webView, body), file: #filePath, line: #line)
            XCTAssertEqual(effects(crossed), 0, "cross-document \(body)")
            click(crossed)
            XCTAssertNotNil(try post(crossed.webView, body)["ok"], "control \(body)")

            // Sub-frame: a same-origin frame has the handler but is not the main frame.
            let framed = try makeHarness()
            try load(framed, body: "<iframe id='f' srcdoc='<p>frame</p>'></iframe>")
            click(framed)
            assertRefused(
                try post(framed.webView, body, in: "document.getElementById('f').contentWindow"),
                file: #filePath, line: #line
            )
            XCTAssertEqual(effects(framed), 0, "sub-frame \(body)")

            // Foreign origin: the sending frame's host is not the selected one.
            let foreign = try makeHarness()
            try load(foreign)
            click(foreign)
            let refused = foreign.coordinator.handleAppSettingsMessage(
                isMainFrame: true, scheme: "https", host: "evil.example", port: 443,
                view: foreign.webView, body: dict
            )
            if case .success = refused { XCTFail("foreign origin \(body)") }
            XCTAssertEqual(effects(foreign), 0, "foreign origin \(body)")
            if case .success = foreign.coordinator.handleAppSettingsMessage(
                isMainFrame: true, scheme: "https", host: "example.com", port: 443,
                view: foreign.webView, body: dict
            ) {} else { XCTFail("control from the selected origin \(body)") }
            XCTAssertEqual(effects(foreign), 1, "control \(body)")
        }
    }

    func testSetAutomaticUpdatesWithoutAGestureIsRefused() throws {
        let h = try makeHarness()
        try load(h)
        assertRefused(try post(h.webView, "{op: 'setAutomaticUpdates', on: true}"))
        XCTAssertTrue(h.updates.automaticSets.isEmpty)
    }

    func testSetAutomaticUpdatesWithAGestureActsOnce() throws {
        let h = try makeHarness()
        try load(h)
        click(h)
        let outcome = try post(h.webView, "{op: 'setAutomaticUpdates', on: true}")
        let snapshot = try XCTUnwrap(outcome["ok"] as? [String: Any], "\(outcome)")
        XCTAssertEqual((snapshot["updates"] as? [String: Any])?["automatic"] as? Bool, true)
        XCTAssertEqual(h.updates.automaticSets, [true])
        assertRefused(try post(h.webView, "{op: 'setAutomaticUpdates', on: false}"))
        XCTAssertEqual(h.updates.automaticSets, [true])
    }

    func testSetAutomaticUpdatesRequiresAStrictBooleanAndExactKeys() throws {
        let h = try makeHarness()
        try load(h)
        let bodies = [
            "{op: 'setAutomaticUpdates', on: 1}",
            "{op: 'setAutomaticUpdates', on: 0}",
            "{op: 'setAutomaticUpdates', on: 'true'}",
            "{op: 'setAutomaticUpdates', on: null}",
            "{op: 'setAutomaticUpdates', on: [true]}",
            "{op: 'setAutomaticUpdates'}",
            "{op: 'setAutomaticUpdates', on: true, extra: 1}",
            "{op: 'setAutomaticUpdates', on: true, off: false}",
        ]
        for body in bodies {
            click(h)
            assertRefused(try post(h.webView, body))
        }
        XCTAssertTrue(h.updates.automaticSets.isEmpty)
        click(h)
        XCTAssertNotNil(try post(h.webView, "{op: 'setAutomaticUpdates', on: false}")["ok"])
        XCTAssertEqual(h.updates.automaticSets, [false])
    }

    func testSettingsNavigationRequiresReadyPageAndDoesNotReload() throws {
        let session = AppSessionStatus()
        let h = try makeHarness()
        try load(h)
        let view = h.webView
        session.loadChatURL = { _, _ in XCTFail("Settings must respect router guards") }
        session.reportConnected(origin)
        session.attachWebView(view, for: origin)
        XCTAssertFalse(session.canOpenMacSettings)
        _ = js(view, "window.addEventListener('ciaobot-open-mac-settings', () => window.openedSettings = true)")
        assertRefused(try post(view, "{op:'settingsNavigation', on:1}"))
        _ = try post(view, "{op:'settingsNavigation', on:true}")
        XCTAssertTrue(session.canOpenMacSettings)
        session.openMacSettings()
        XCTAssertEqual(js(view, "window.openedSettings") as? Bool, true)
        _ = try post(view, "{op:'settingsNavigation', on:false}")
        XCTAssertFalse(session.canOpenMacSettings)
        _ = try post(view, "{op:'settingsNavigation', on:true}")
        _ = js(view, "window.__ready = false")
        try load(h)
        XCTAssertFalse(session.canOpenMacSettings)
        session.reportDisconnected()
        XCTAssertFalse(session.canOpenMacSettings)
    }

    func testDeviceSwitchesUseNativeStateThroughWebKit() throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: UUID().uuidString))
        let factory = FakeStatusItemFactory()
        let login = LoginItem()
        let power = KeepAwake(defaults: defaults, acquire: { 7 }, release: { _ in true })
        let controller = MenuBarController(
            status: AppSessionStatus(), statusItemFactory: factory, image: nil,
            openWindow: {}, quit: {}, loginItem: login, menuBarDefaults: defaults, keepAwake: power
        )
        controller.start()
        defer { controller.stop() }
        let h = try makeHarness(deviceSettings: controller)
        try load(h)

        assertRefused(try post(h.webView, "{op: 'setKeepAwake', on: true}"))
        click(h)
        assertRefused(try post(h.webView, "{op: 'setKeepAwake', on: 1}"))
        let awake = try XCTUnwrap(try post(h.webView, "{op: 'setKeepAwake', on: true}")["ok"] as? [String: Any])
        XCTAssertEqual(awake["keepAwake"] as? Bool, true)
        assertRefused(try post(h.webView, "{op: 'setKeepAwake', on: false}"))
        XCTAssertTrue(power.active)
        controller.toggleKeepAwake(nil)
        XCTAssertFalse(power.active)

        assertRefused(try post(h.webView, "{op: 'setStartAtSignIn', on: true}"))
        click(h)
        assertRefused(try post(h.webView, "{op: 'setStartAtSignIn', on: 1}"))
        let enabled = try XCTUnwrap(try post(h.webView, "{op: 'setStartAtSignIn', on: true}")["ok"] as? [String: Any])
        XCTAssertEqual((enabled["startAtSignIn"] as? [String: Any])?["enabled"] as? Bool, true)
        XCTAssertEqual(login.state, .enabled)
        assertRefused(try post(h.webView, "{op: 'setShowInMenuBar', on: false}"))

        _ = js(h.webView, """
        window.addEventListener('ciaobot-app-settings-changed', async () => {
            const next = await window.webkit.messageHandlers.ciaobotAppSettings.postMessage({op: 'get'});
            window.__trayChange = next.showInMenuBar;
        });
        """)
        controller.toggleMenuBarVisibility(nil)
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline, js(h.webView, "window.__trayChange") as? Bool != false {
            RunLoop.main.run(until: Date().addingTimeInterval(0.02))
        }
        XCTAssertEqual(js(h.webView, "window.__trayChange") as? Bool, false)
        XCTAssertFalse(try XCTUnwrap(factory.items.last).isVisible)

        click(h)
        let shown = try XCTUnwrap(try post(h.webView, "{op: 'setShowInMenuBar', on: true}")["ok"] as? [String: Any])
        XCTAssertEqual(shown["showInMenuBar"] as? Bool, true)
        XCTAssertTrue(try XCTUnwrap(factory.items.last).isVisible)
        XCTAssertEqual(login.state, .enabled)
    }

    func testNewChatShortcutOpSpendsAClickAndValidatesItsKeys() throws {
        let fake = FakeNewChatShortcutControl()
        let controller = MenuBarController(
            status: AppSessionStatus(), statusItemFactory: FakeStatusItemFactory(), image: nil,
            openWindow: {}, quit: {}, newChatShortcut: fake
        )
        controller.start()
        defer { controller.stop() }
        let h = try makeHarness(deviceSettings: controller)
        try load(h)

        func send(_ body: [String: Any], main: Bool = true, host: String = "example.com") -> [String: Any]? {
            if case .success(let snapshot) = h.coordinator.handleAppSettingsMessage(
                isMainFrame: main, scheme: "https", host: host, port: 443, view: h.webView, body: body
            ) { return snapshot }
            return nil
        }

        XCTAssertNil(send(["op": "setNewChatShortcut", "id": "off"]), "No click, no change.")
        XCTAssertEqual(fake.setShortcutCalls, [])

        click(h)
        XCTAssertNil(send(["op": "setNewChatShortcut", "id": 3]))
        XCTAssertNil(send(["op": "setNewChatShortcut"]))
        XCTAssertNil(send(["op": "setNewChatShortcut", "id": "off", "x": 1]))
        XCTAssertNil(send(["op": "setNewChatShortcut", "id": ""]))
        XCTAssertNil(send(["op": "setNewChatShortcut", "id": String(repeating: "a", count: 41)]))
        XCTAssertNil(send(["op": "setNewChatShortcut", "id": "bogus"]))
        XCTAssertEqual(fake.setShortcutCalls, [])

        // The refusals above left the click unspent.
        let reply = try XCTUnwrap(send(["op": "setNewChatShortcut", "id": "off"]))
        XCTAssertEqual((reply["newChatShortcut"] as? [String: Any])?["selected"] as? String, "off")
        XCTAssertEqual(fake.setShortcutCalls, [.off])
        XCTAssertNil(send(["op": "setNewChatShortcut", "id": "option-command-j"]), "The click was spent.")
        XCTAssertEqual(fake.setShortcutCalls, [.off])

        click(h)
        XCTAssertNil(send(["op": "setNewChatShortcut", "id": "off"], main: false))
        click(h)
        XCTAssertNil(send(["op": "setNewChatShortcut", "id": "off"], host: "evil.example"))
        XCTAssertEqual(fake.setShortcutCalls, [.off])
    }

    func testIframeCallIsRefusedEvenWithAGesture() throws {
        let h = try makeHarness()
        try load(h, body: "<iframe id='f' srcdoc='<p>frame</p>'></iframe>")
        // The frame really has the handler, so the refusal below comes from the
        // main-frame guard and not from a missing handler.
        XCTAssertEqual(
            js(h.webView, "typeof document.getElementById('f').contentWindow.webkit.messageHandlers.ciaobotAppSettings") as? String,
            "object"
        )
        click(h)
        let outcome = try post(
            h.webView, "{op: 'notifications'}",
            in: "document.getElementById('f').contentWindow"
        )
        assertRefused(outcome)
        XCTAssertEqual(h.fake.actionCount, 0)
    }

    func testSubFrameAndForeignOriginAreRefusedByTheGuard() throws {
        let h = try makeHarness()
        try load(h)
        let body: [String: Any] = ["op": "notifications"]
        let view = h.webView
        func call(main: Bool = true, host: String = "example.com", view: WKWebView? = view) -> Bool {
            click(h)
            if case .success = h.coordinator.handleAppSettingsMessage(
                isMainFrame: main, scheme: "https", host: host, port: 443, view: view, body: body
            ) { return true }
            return false
        }
        XCTAssertFalse(call(main: false))
        XCTAssertFalse(call(host: "evil.example"))
        XCTAssertFalse(call(view: nil))
        XCTAssertFalse(call(view: WKWebView()))
        XCTAssertEqual(h.fake.actionCount, 0)
        XCTAssertTrue(call(), "The same call from the real frame must succeed, so the refusals above are the guards.")
        XCTAssertEqual(h.fake.actionCount, 1)
    }

    func testKeyboardActivationAndSubframeClickDoNotAuthorize() throws {
        let h = try makeHarness()
        try load(h)
        click(h, body: 1)
        XCTAssertFalse(notify(h), "A key press is not a click.")
        click(h, main: false)
        XCTAssertFalse(notify(h), "A subframe click is not a main-frame click.")
        XCTAssertEqual(h.fake.actionCount, 0)
        click(h)
        XCTAssertTrue(notify(h))
        XCTAssertEqual(h.fake.actionCount, 1)
    }

    func testClickExpiresAfterOneSecond() throws {
        let h = try makeHarness()
        try load(h)
        let t0 = Date()
        click(h, at: t0)
        XCTAssertFalse(notify(h, now: t0.addingTimeInterval(1.5)))
        XCTAssertEqual(h.fake.actionCount, 0)
        click(h, at: t0)
        XCTAssertTrue(notify(h, now: t0.addingTimeInterval(0.5)))
        XCTAssertEqual(h.fake.actionCount, 1)
    }

    func testSchemeAndPortMismatchAreRefused() throws {
        let h = try makeHarness()
        try load(h)
        click(h)
        XCTAssertFalse(notify(h, scheme: "http", port: 443))
        XCTAssertFalse(notify(h, port: 8443))
        XCTAssertEqual(h.fake.actionCount, 0)
        XCTAssertTrue(notify(h), "The gesture was untouched by the refusals.")
    }

    func testClickBeforeANavigationDoesNotAuthorizeTheNextDocument() throws {
        let h = try makeHarness()
        try load(h)
        click(h)
        let token = NSObject()
        h.coordinator.handleProvisionalStart(from: h.webView, navigation: token)
        h.coordinator.handleCommit(from: h.webView, navigation: token)
        XCTAssertFalse(notify(h), "The click belongs to the previous document.")
        XCTAssertEqual(h.fake.actionCount, 0)
        click(h)
        XCTAssertTrue(notify(h))
    }

    func testClickWhileUncommittedIsNotRecordedAndNotificationsIsRefused() throws {
        let h = try makeHarness()
        try load(h)
        click(h)
        h.coordinator.handleProvisionalStart(from: h.webView, navigation: NSObject())
        XCTAssertFalse(notify(h), "An uncommitted document must not reach native, notifications included.")
        click(h)
        XCTAssertFalse(notify(h))
        XCTAssertEqual(h.fake.actionCount, 0)
    }

    func testRefusedActionLeavesTheClickUnspent() throws {
        let h = try makeHarness()
        try load(h)
        h.fake.performResult = false
        click(h)
        XCTAssertFalse(notify(h), "A toggle that did nothing must not report success.")
        h.fake.performResult = true
        XCTAssertTrue(notify(h), "The refusal must not have spent the click.")
        XCTAssertEqual(h.fake.actionCount, 2)
        XCTAssertFalse(notify(h), "Success spends it.")
    }

    func testUncommittedDocumentIsRefusedUntilCommit() throws {
        let h = try makeHarness()
        try load(h)
        func get() -> Bool {
            if case .success = h.coordinator.handleAppSettingsMessage(
                isMainFrame: true, scheme: "https", host: "example.com", port: 443, view: h.webView, body: ["op": "get"]
            ) { return true }
            return false
        }
        XCTAssertTrue(get())
        // A new navigation has started but not committed: the old document
        // must not reach native in between.
        h.coordinator.webView(h.webView, didStartProvisionalNavigation: nil)
        XCTAssertFalse(get())
    }

    func testChangeSignalReachesThePage() throws {
        let h = try makeHarness()
        try load(h)
        _ = js(h.webView, "window.__changes = 0; window.addEventListener('ciaobot-app-settings-changed', () => { window.__changes += 1; });")
        h.fake.subject.send(.on)
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline, (js(h.webView, "window.__changes") as? Int ?? 0) < 1 {
            RunLoop.main.run(until: Date().addingTimeInterval(0.02))
        }
        XCTAssertEqual(js(h.webView, "window.__changes") as? Int, 1)
    }

    func testChangeSignalIsHeldBackWhileADocumentIsUncommitted() throws {
        let h = try makeHarness()
        try load(h)
        _ = js(h.webView, "window.__changes = 0; window.addEventListener('ciaobot-app-settings-changed', () => { window.__changes += 1; });")
        h.coordinator.webView(h.webView, didStartProvisionalNavigation: nil)
        h.fake.subject.send(.on)
        RunLoop.main.run(until: Date().addingTimeInterval(0.5))
        XCTAssertEqual(js(h.webView, "window.__changes") as? Int, 0)
    }

    /// WebKit's navigation policy cancels an off-origin load, so the guard is
    /// exercised on the URL check the dispatch uses.
    func testChangeSignalOnlyTargetsADocumentOnTheSelectedOrigin() throws {
        let h = try makeHarness()
        let c = h.coordinator
        XCTAssertTrue(c.documentIsOnOrigin(URL(string: "https://example.com/chat")))
        XCTAssertTrue(c.documentIsOnOrigin(URL(string: "https://example.com:443/")))
        XCTAssertFalse(c.documentIsOnOrigin(URL(string: "https://other.example/")))
        XCTAssertFalse(c.documentIsOnOrigin(URL(string: "http://example.com/")))
        XCTAssertFalse(c.documentIsOnOrigin(URL(string: "https://example.com:8443/")))
        XCTAssertFalse(c.documentIsOnOrigin(URL(string: "about:blank")))
        XCTAssertFalse(c.documentIsOnOrigin(nil))
    }

    func testChangeSignalIsNotDispatchedToAnOffOriginDocument() throws {
        let h = try makeHarness()
        try load(h)
        _ = js(h.webView, "window.__changes = 0; window.addEventListener('ciaobot-app-settings-changed', () => { window.__changes += 1; });")
        h.coordinator.currentDocumentURL = { URL(string: "https://other.example/") }
        h.fake.subject.send(.on)
        RunLoop.main.run(until: Date().addingTimeInterval(0.5))
        XCTAssertEqual(js(h.webView, "window.__changes") as? Int, 0)
        h.coordinator.currentDocumentURL = { URL(string: "https://example.com/") }
        h.fake.subject.send(.off)
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline, (js(h.webView, "window.__changes") as? Int ?? 0) < 1 {
            RunLoop.main.run(until: Date().addingTimeInterval(0.02))
        }
        XCTAssertEqual(js(h.webView, "window.__changes") as? Int, 1, "The same change on the origin must dispatch.")
    }

    func testChangeSignalStopsAfterRelease() throws {
        let h = try makeHarness()
        try load(h)
        _ = js(h.webView, "window.__changes = 0; window.addEventListener('ciaobot-app-settings-changed', () => { window.__changes += 1; });")
        h.coordinator.prepareForRelease()
        h.fake.subject.send(.on)
        RunLoop.main.run(until: Date().addingTimeInterval(0.5))
        XCTAssertEqual(js(h.webView, "window.__changes") as? Int, 0)
    }

    func testCallAfterReleaseIsRefused() throws {
        let h = try makeHarness()
        try load(h)
        h.coordinator.prepareForRelease()
        click(h)
        if case .success = h.coordinator.handleAppSettingsMessage(
            isMainFrame: true, scheme: "https", host: "example.com", port: 443, view: h.webView, body: ["op": "get"]
        ) { XCTFail("A released coordinator must refuse") }
        // WebKit also drops the handler itself, so the page cannot post at all.
        XCTAssertEqual(js(h.webView, "(!window.webkit || !window.webkit.messageHandlers || !window.webkit.messageHandlers.ciaobotAppSettings) ? 'gone' : 'present'") as? String, "gone")
        XCTAssertEqual(h.fake.actionCount, 0)
    }
}
