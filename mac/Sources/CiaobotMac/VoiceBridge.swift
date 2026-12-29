import AppKit
import CiaobotWidgetData
import Combine
import OSLog
import WebKit

/// Only a real transcript can arm a hands-free reply. Playback itself is
/// available to read-aloud callers and must never grant microphone access.
struct VoiceActivation {
    private let gesture = DocumentClickGesture()
    private var followUp: Date?
    private var renewAfterPlayback = false
    private var manualTurn: Date?
    private static let followUpInterval: TimeInterval = 300
    /// A manual turn's answer can take a long task to arrive.
    private static let manualTurnInterval: TimeInterval = 1800

    func record(now: Date = Date()) {
        gesture.record(generation: 0, now: now)
    }

    mutating func beginPlayback(conversational: Bool, now: Date = Date()) {
        renewAfterPlayback = conversational && canMonitor(now: now)
    }

    mutating func completed(_ type: String?, text: String? = nil, now: Date = Date()) {
        switch type {
        case "interrupt":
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

    mutating func endManualTurn() { manualTurn = nil }

    /// The person sent words in a manual turn, so one manual recording may
    /// follow its answer. It never allows hands-free or monitored capture.
    mutating func manualTurnSent(now: Date = Date()) {
        manualTurn = now
    }

    func canListenAgain(now: Date = Date()) -> Bool {
        guard let manualTurn else { return false }
        return (0...Self.manualTurnInterval).contains(now.timeIntervalSince(manualTurn))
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
        // Skipping an answer keeps the turn; dropping a recording ends it.
        if op == "cancel" { manualTurn = nil }
    }

    mutating func clear() {
        gesture.clear()
        followUp = nil
        renewAfterPlayback = false
        manualTurn = nil
    }
}

/// A web view's native voice session that another one can take over.
@MainActor
protocol VoiceSessionOwner: AnyObject {
    /// Stop capture and playback now: another web view is starting its own.
    func yieldVoice()
}

/// The Mac has one microphone and one speaker, so only one web view (the main
/// window or the New Chat panel) runs native voice at a time. `admit` is asked
/// after a request validated, just before it starts. An activated request (a
/// `listen` within a second of a click, or a `speak` while a voice turn may
/// follow up) claims the voice and stops the previous owner first. An
/// unactivated `speak` (read-aloud, or a reply after the follow-up lapsed)
/// starts only when no other view holds the voice, and is refused otherwise,
/// so it never plays into another view's capture. An owner keeps the voice
/// through a voice-mode turn and releases it on `end` (or a reset) once nothing
/// is live and no follow-up is due, as after a read-aloud.
@MainActor
final class VoiceOwnership {
    static let shared = VoiceOwnership()
    private weak var owner: VoiceSessionOwner?

    nonisolated init() {}

    func claim(_ claimant: VoiceSessionOwner) {
        let previous = owner
        owner = claimant
        if let previous, previous !== claimant { previous.yieldVoice() }
    }

    func admit(_ claimant: VoiceSessionOwner, activated: Bool) -> Bool {
        if activated {
            claim(claimant)
            return true
        }
        if let owner, owner !== claimant { return false }
        owner = claimant
        return true
    }

    func release(_ claimant: VoiceSessionOwner) {
        if owner === claimant { owner = nil }
    }

    var current: VoiceSessionOwner? { owner }
}

@MainActor
final class VoiceBridge: NSObject, WKScriptMessageHandler, VoiceSessionOwner {
    static var movedText: String { tr("Voice moved to another Ciaobot window.") }
    static var panelClosedText: String { tr("Voice stopped when the panel closed.") }
    private static let log = Logger(subsystem: "app.ciaobot.voice", category: "handoff")
    private weak var coordinator: WebWindow.Coordinator?
    private var observations = Set<AnyCancellable>()
    private var voice: NativeVoice?
    private var panel: BackgroundVoicePanel?
    private var backgroundID: String?
    // Only the page knows which chat owns the request. Keep its return action
    // while another chat is selected, without passing chat metadata to AppKit.
    private(set) var returnToSource: (() -> Void)?
    private var readingID: String?
    private var continuationID: String?
    private var continuationExpiry: Task<Void, Never>?
    private var restoreScheduling: (() -> Void)?
    private var activation = VoiceActivation()
    private let manualKey = DocumentClickGesture()
    private var widgetActivation: ((Bool) -> (() -> Bool)?)?
    private let ownership: VoiceOwnership
    private let makeVoice: @MainActor (@escaping ([String: String]) -> Void) -> NativeVoice

    init(controller: WKUserContentController, coordinator: WebWindow.Coordinator,
         ownership: VoiceOwnership? = nil,
         makeVoice: (@MainActor (@escaping ([String: String]) -> Void) -> NativeVoice)? = nil) {
        self.coordinator = coordinator
        self.ownership = ownership ?? .shared
        // NativeVoice itself is lazy. Start verification before the first click.
        FluidSpeech.prewarm()
        self.makeVoice = makeVoice ?? { NativeVoice(emit: $0) }
        super.init()
        controller.add(self, name: "ciaoVoice")
        controller.addUserScript(WKUserScript(source: "window.ciaoVoicePhrases = true; window.ciaoManualVoice = true; window.ciaoVoiceTurns = true; window.ciaoVoicePause = true; window.ciaoBackgroundVoice = true; window.ciaoVoiceSourceFocus = true",
                                              injectionTime: .atDocumentStart, forMainFrameOnly: true))
        // Page scripts cannot manufacture activation by posting to the intent
        // handler. Record only actual clicks and the PWA's voice shortcut.
        let world = WKContentWorld.world(name: "CiaobotVoice")
        controller.add(self, contentWorld: world, name: "ciaoVoiceIntent")
        controller.addUserScript(WKUserScript(source: """
            (() => {
              const send = value => window.webkit.messageHandlers.ciaoVoiceIntent.postMessage(value);
              addEventListener('click', e => { if (e.isTrusted) send('activate'); }, true);
              // Hold to talk: this button records from the press, not the click.
              addEventListener('pointerdown', e => {
                if (e.isTrusted && e.button === 0 && e.target.closest?.('button[data-voice-hold]')) send('activate');
              }, true);
              addEventListener('keydown', e => {
                if (e.isTrusted && e.code === 'KeyV' && e.ctrlKey && e.altKey &&
                    !e.shiftKey && !e.metaKey && !e.repeat) send('activate');
                if (e.isTrusted && (e.key === 'Enter' || e.key === ' ') && !e.repeat &&
                    !e.isComposing && e.keyCode !== 229 && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey &&
                    !e.target.isContentEditable && (e.target === document.body ||
                      e.target.matches?.('.composer-bar--voice[role="group"][tabindex="-1"]')) &&
                    document.querySelector('[data-manual-voice-ready]') &&
                    !document.querySelector('[aria-modal="true"], dialog[open]')) send('manual');
              }, true);
              addEventListener('pagehide', () => send('unload'), true);
              document.addEventListener('visibilitychange', () => send(document.hidden ? 'hide' : 'show'));
            })();
            """, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: world))
        for name in [NSApplication.didHideNotification, NSApplication.didUnhideNotification,
                     NSApplication.didResignActiveNotification, NSApplication.didBecomeActiveNotification,
                     NSWindow.didMiniaturizeNotification, NSWindow.didDeminiaturizeNotification,
                     NSWindow.didResignKeyNotification, NSWindow.didBecomeKeyNotification,
                     NSWindow.willCloseNotification, NSWindow.didChangeOcclusionStateNotification] {
            NotificationCenter.default.publisher(for: name).sink { [weak self] notification in
                guard let self, let source = self.coordinator?.webView?.window else { return }
                if let window = notification.object as? NSWindow {
                    guard window === source else { return }
                }
                if name == NSWindow.willCloseNotification {
                    self.reset()
                } else if name == NSApplication.didHideNotification || name == NSWindow.didMiniaturizeNotification ||
                            (name == NSWindow.didChangeOcclusionStateNotification && !source.occlusionState.contains(.visible)) {
                    self.covered()
                } else {
                    self.refreshPanel()
                }
            }.store(in: &observations)
        }
    }

    /// Losing visibility revokes gestures and conversational follow-up. Only
    /// an already admitted standalone request can keep running.
    func covered() {
        activation.clear()
        manualKey.clear()
        widgetActivation = nil
        if backgroundID != nil || continuationID != nil { refreshPanel() }
        else { reset() }
    }

    private func clearBackground() {
        continuationExpiry?.cancel()
        continuationExpiry = nil
        continuationID = nil
        backgroundID = nil
        returnToSource = nil
        readingID = nil
        panel?.orderOut(nil)
        panel = nil
        restoreScheduling?()
        restoreScheduling = nil
    }

    private func admitted(id: String?, reading: Bool) {
        clearBackground()
        guard let id else { return }
        backgroundID = id
        if reading { readingID = id }
        // A covered WebKit document must still handle Stop and advance the
        // next speech chunk. Restore the site's normal policy when done.
        if let prefs = coordinator?.webView?.configuration.preferences {
            let previous = prefs.inactiveSchedulingPolicy
            prefs.inactiveSchedulingPolicy = .none
            restoreScheduling = { prefs.inactiveSchedulingPolicy = previous }
        }
    }

    private func backgroundEvent(_ detail: [String: String]) {
        guard let id = backgroundID, detail["id"] == id else { return }
        switch detail["type"] {
        case "end" where readingID == id:
            // Mac speech is chunked by the page. Only the immediate successor
            // of a completed chunk may start in a hidden window.
            backgroundID = nil
            returnToSource = nil
            readingID = nil
            continuationID = id
            panel?.orderOut(nil)
            panel = nil
            continuationExpiry = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(5)) } catch { return }
                self?.clearBackground()
            }
        case "error", "end", "final", "stopped": clearBackground()
        case "paused", "resumed", "recording", "ready", "finishDraft": refreshPanel()
        default: break
        }
    }

    private func refreshPanel() {
        guard let voice, let id = backgroundID, voice.backgroundID == id,
              let window = coordinator?.webView?.window,
              returnToSource != nil || !window.isKeyWindow || (!NSApp.isActive && !(window is QuickEntryPanel)) ||
                !window.isVisible || window.isMiniaturized ||
                NSApp.isHidden || !window.occlusionState.contains(.visible) else {
            panel?.orderOut(nil)
            panel = nil
            return
        }
        let controls = BackgroundVoiceControls(
            dictating: voice.backgroundDictating, paused: voice.backgroundPaused, canPause: voice.backgroundCanPause,
            showSource: { [weak self, weak window] in
                guard let self, self.backgroundID == id, let window else { return }
                NSApp.unhide(nil)
                defer { self.voice?.revealReading() }
                if let quick = self.coordinator?.quickPanel { quick.showSource(); return }
                NSApp.activate(ignoringOtherApps: true)
                if window.isMiniaturized { window.deminiaturize(nil) }
                window.makeKeyAndOrderFront(nil)
                self.returnToSource?()
            }, toggle: { [weak self] in
                guard let self, self.backgroundID == id else { return }
                self.voice?.backgroundToggle()
                self.refreshPanel()
            }, stop: { [weak self] in
                guard let self, self.backgroundID == id else { return }
                self.voice?.backgroundStop()
                self.refreshPanel()
            })
        if let panel { panel.update(controls) }
        else {
            let floating = BackgroundVoicePanel(controls: controls)
            panel = floating
            floating.present()
        }
    }

    func reset() {
        clearBackground()
        widgetActivation = nil
        if voice != nil { Self.log.notice("Voice session reset") }
        activation.clear()
        manualKey.clear()
        voice?.reset()
        voice = nil
        ownership.release(self)
    }

    /// Stops a live session and tells the page why, unlike `reset`, which
    /// relies on the page seeing its own hide.
    func stop(_ text: String) {
        voice?.yield(text)
        reset()
    }

    func yieldVoice() {
        Self.log.notice("Voice moved to another web view")
        stop(Self.movedText)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        let frame = message.frameInfo
        let origin = frame.securityOrigin
        guard let coordinator, let view = message.webView,
              coordinator.acceptsVoice(view: view, main: frame.isMainFrame, scheme: origin.protocol,
                                       host: origin.host, port: origin.port) else { return }
        let visible = view.window?.isVisible == true && view.window?.isMiniaturized == false &&
            view.window?.occlusionState.contains(.visible) == true &&
            !NSApp.isHidden && !view.isHiddenOrHasHiddenAncestor
        if message.name == "ciaoVoiceIntent" {
            if visible, message.body as? String == "activate" { activate() }
            else if visible, message.body as? String == "manual" { activateManualKey() }
            else if message.body as? String == "hide" { covered() }
            else if message.body as? String == "show" { refreshPanel() }
            else { reset() }
            return
        }
        handle(message.body, visible: visible) { [weak coordinator, weak view] detail in
            guard let view, let coordinator, coordinator.webView === view,
                  !coordinator.isReleased, coordinator.documentIsOnOrigin(view.url) else { return }
            view.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('ciao-voice', {detail}));",
                                     arguments: ["detail": detail], in: nil, in: .page) { _ in }
        }
    }

    /// A trusted click or the voice shortcut in this view (the isolated-world
    /// intent). Internal so tests can stand in for the click.
    func activate() {
        activation.record()
    }

    func activateManualKey() {
        if voice?.manualConversation == true { manualKey.record(generation: 0) }
    }

    /// Never grant a general document click. Only the first listen on the
    /// foreground composer may consume this intent, within the normal click TTL.
    func activateQuickAction(_ action: QuickAction, whileCurrent: @escaping () -> Bool) {
        guard action != .chat else { widgetActivation = nil; return }
        let gesture = DocumentClickGesture()
        gesture.record(generation: 0)
        widgetActivation = { continuous in
            guard continuous == (action == .dictate), gesture.isPending(generation: 0), whileCurrent() else { return nil }
            return whileCurrent
        }
    }

    /// One `ciaoVoice` message from an accepted document. `deliver` sends a
    /// `ciao-voice` detail to that page; it is captured by the first request.
    func handle(_ messageBody: Any, visible: Bool, deliver: @escaping ([String: String]) -> Void) {
        guard var body = messageBody as? [String: Any], let op = body["op"] as? String else { return }
        if op == "sourceFocus" {
            guard let id = backgroundID, body["id"] as? String == id,
                  let focused = body["focused"] as? Bool else { return }
            returnToSource = focused ? nil : { deliver(["id": id, "type": "showSource"]) }
            refreshPanel()
            return
        }
        if op == "conversation" {
            if body["active"] as? Bool == false {
                voice?.leaveConversation()
                manualKey.clear()
                activation.endManualTurn()
            }
            return
        }
        if op == "end" {
            reset()
            return
        }
        if voice == nil {
            let voice = makeVoice { [weak self] detail in
                guard let self else { return }
                self.backgroundEvent(detail)
                let conversational = self.voice?.emittingConversationFinal == true
                self.activation.completed(detail["type"], text: conversational ? detail["text"] : nil)
                if detail["type"] == "final", detail["text"]?.isEmpty == false, self.voice?.manualConversation == true {
                    self.activation.manualTurnSent()
                }
                if detail["type"] == "final" || detail["type"] == "end" {
                    Self.log.notice("Voice turn finished; follow-up authorized: \(self.activation.canMonitor())")
                }
                // Dictation and empty finals, like finished read-aloud, free the voice.
                if ["end", "error", "final", "stopped"].contains(detail["type"]), self.voice?.isLive != true,
                   !self.activation.canMonitor() {
                    self.ownership.release(self)
                }
                deliver(detail)
            }
            self.voice = voice
        }
        // A rejected request must not end the currently recording draft by
        // reusing its id in an error event.
        if op == "listen" || op == "speak", let backgroundID, body["id"] as? String == backgroundID { return }
        if op == "resume" && !visible { return }
        if op == "speak" && !visible {
            guard body["background"] as? Bool == true, body["monitor"] == nil,
                  let previous = body["previousId"] as? String, previous == continuationID else {
                if body["background"] as? Bool == true, let id = body["id"] as? String, id.utf8.count <= 128 {
                    deliver(["id": id, "type": "stopped"])
                }
                return
            }
        }
        let requestedID = body["background"] as? Bool == true ? body["id"] as? String : nil
        if op == "listen" {
            if body.removeValue(forKey: "background") != nil && body["continuous"] as? Bool != true { return }
        }
        voice?.admit = { [weak self] activated in
            guard let self, self.ownership.admit(self, activated: activated) else { return false }
            if op == "listen" || op == "speak" { self.admitted(id: requestedID, reading: op == "speak") }
            return true
        }
        if op == "speak" { activation.beginPlayback(conversational: body["monitor"] != nil) }
        let widgetListen = op == "listen" && visible ? widgetActivation?(body["continuous"] as? Bool == true) : nil
        // An answer that ends while another view records must not take its microphone.
        let again = body["manual"] as? Bool == true && activation.canListenAgain()
            && (ownership.current == nil || ownership.current === self)
        let manual = body["manual"] as? Bool == true && manualKey.isPending(generation: 0) || again
        if op == "listen" {
            manualKey.clear()
            activation.endManualTurn()
            widgetActivation = nil
        }
        let activated = visible && (op == "listen" ? activation.consume() || widgetListen != nil || manual :
            op == "resume" && voice?.backgroundDictating == true ? activation.consume() :
            (op == "speak" || op == "monitor") && activation.canMonitor())
        activation.interrupt(op)
        if op == "listen" || op == "speak" || op == "cancel" || op == "stop" {
            Self.log.notice("Voice \(op, privacy: .public); visible: \(visible); authorized: \(activated)")
        }
        voice?.receive(body, activated: activated, mayStart: widgetListen)
        if !((voice?.isLive ?? false) || continuationID != nil) {
            clearBackground()
            if !activation.canMonitor() { ownership.release(self) }
        }
        refreshPanel()
    }
}
