import AppKit
import Combine
import OSLog
import WebKit

/// Only a real transcript can arm a hands-free reply. Playback itself is
/// available to read-aloud callers and must never grant microphone access.
struct VoiceActivation {
    private let gesture = DocumentClickGesture()
    private var followUp: Date?
    private var renewAfterPlayback = false
    private static let followUpInterval: TimeInterval = 300

    func record(now: Date = Date()) {
        gesture.record(generation: 0, now: now)
    }

    mutating func beginPlayback(conversational: Bool, now: Date = Date()) {
        renewAfterPlayback = conversational && canMonitor(now: now)
    }

    mutating func completed(_ type: String?, text: String? = nil, now: Date = Date()) {
        switch type {
        case "interrupt", "cleared":
            clear()
        case "final":
            followUp = text?.isEmpty == false ? now : nil
        case "end":
            if renewAfterPlayback { followUp = now }
            renewAfterPlayback = false
        case "error": renewAfterPlayback = false
        default: break
        }
    }

    mutating func consume(now: Date = Date()) -> Bool {
        defer { clear() }
        if gesture.isPending(generation: 0, now: now) { return true }
        return canMonitor(now: now)
    }

    func canMonitor(now: Date = Date()) -> Bool {
        guard let followUp else { return false }
        return (0...Self.followUpInterval).contains(now.timeIntervalSince(followUp))
    }

    mutating func interrupt(_ op: String) {
        // Interrupt and language changes can immediately listen on the same click.
        if op == "cancel" || op == "stop" {
            followUp = nil
            renewAfterPlayback = false
        }
    }

    mutating func clear() {
        gesture.clear()
        followUp = nil
        renewAfterPlayback = false
    }
}

@MainActor
final class VoiceBridge: NSObject, WKScriptMessageHandler {
    private static let log = Logger(subsystem: "app.ciaobot.voice", category: "handoff")
    private weak var coordinator: WebWindow.Coordinator?
    private var observations = Set<AnyCancellable>()
    private var voice: NativeVoice?
    private var activation = VoiceActivation()

    init(controller: WKUserContentController, coordinator: WebWindow.Coordinator) {
        self.coordinator = coordinator
        super.init()
        controller.add(self, name: "ciaoVoice")
        if FluidSpeech.available() {
            let capabilities = """
            window.ciaoFluidSpeechPro = true;
            window.ciaoVoiceTextProcessing = true;
            window.ciaoVoiceBoosting = \(VoiceBoosting.available());
            """
            controller.addUserScript(WKUserScript(source: capabilities,
                                                  injectionTime: .atDocumentStart,
                                                  forMainFrameOnly: true, in: .page))
        }
        // Page scripts cannot manufacture activation by posting to the intent
        // handler. Record only actual clicks and the PWA's voice shortcut.
        let world = WKContentWorld.world(name: "CiaobotVoice")
        controller.add(self, contentWorld: world, name: "ciaoVoiceIntent")
        controller.addUserScript(WKUserScript(source: """
            (() => {
              const send = value => window.webkit.messageHandlers.ciaoVoiceIntent.postMessage(value);
              addEventListener('click', e => { if (e.isTrusted) send('activate'); }, true);
              addEventListener('keydown', e => {
                if (e.isTrusted && e.code === 'KeyV' && e.ctrlKey && e.altKey &&
                    !e.shiftKey && !e.metaKey && !e.repeat) send('activate');
              }, true);
              addEventListener('pagehide', () => send('hide'), true);
              document.addEventListener('visibilitychange', () => { if (document.hidden) send('hide'); });
            })();
            """, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: world))
        for name in [NSApplication.didHideNotification, NSWindow.didMiniaturizeNotification,
                     NSWindow.willCloseNotification, NSWindow.didChangeOcclusionStateNotification] {
            NotificationCenter.default.publisher(for: name).sink { [weak self] notification in
                guard let self else { return }
                if let window = notification.object as? NSWindow {
                    guard window === self.coordinator?.webView?.window else { return }
                    if name == NSWindow.didChangeOcclusionStateNotification && window.occlusionState.contains(.visible) { return }
                }
                self.reset()
            }.store(in: &observations)
        }
    }

    func reset() {
        if voice != nil { Self.log.notice("Voice session reset") }
        activation.clear()
        voice?.reset()
        voice = nil
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        let frame = message.frameInfo
        let origin = frame.securityOrigin
        guard let coordinator, let view = message.webView,
              coordinator.acceptsVoice(view: view, main: frame.isMainFrame, scheme: origin.protocol,
                                       host: origin.host, port: origin.port) else { return }
        let visible = view.window?.isVisible == true && view.window?.isMiniaturized == false &&
            !NSApp.isHidden && !view.isHiddenOrHasHiddenAncestor
        if message.name == "ciaoVoiceIntent" {
            if visible, message.body as? String == "activate" { activation.record() }
            else { reset() }
            return
        }
        guard let body = message.body as? [String: Any], let op = body["op"] as? String else { return }
        if op == "end" {
            reset()
            return
        }
        if voice == nil {
            voice = NativeVoice(emit: { [weak self, weak coordinator, weak view] detail in
                guard let self, let view, let coordinator, coordinator.webView === view,
                      !coordinator.isReleased, coordinator.documentIsOnOrigin(view.url) else { return }
                self.activation.completed(detail["type"], text: detail["text"])
                if detail["type"] == "final" || detail["type"] == "end" {
                    Self.log.notice("Voice turn finished; follow-up authorized: \(self.activation.canMonitor())")
                }
                view.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('ciao-voice', {detail}));",
                                         arguments: ["detail": detail], in: nil, in: .page) { _ in }
            })
        }
        if op == "speak" && !visible { return }
        if op == "speak" { activation.beginPlayback(conversational: body["monitor"] != nil) }
        let activated = visible && (op == "listen" ? activation.consume() :
            (op == "speak" || op == "monitor") && activation.canMonitor())
        activation.interrupt(op)
        if op == "listen" || op == "speak" || op == "cancel" || op == "stop" {
            Self.log.notice("Voice \(op, privacy: .public); visible: \(visible); authorized: \(activated)")
        }
        voice?.receive(body, activated: activated)
    }
}
