import AppKit
import WebKit

enum VoiceModelRequest {
    // Vue can unmount Advanced after the same document's URL has changed.
    static func allowed(action: String?, path: String?) -> Bool {
        action == "stop" || path == "/settings/advanced"
    }

    static func valid(_ request: [String: String]) -> Bool {
        guard let action = request["action"] else { return false }
        switch action {
        case "list", "terminal", "stop":
            return request.count == 1
        case "choose":
            if request["voice"] != nil { return VoiceModel.validVoiceChoice(request) }
            guard request.count == 2, let id = request["model"] else { return false }
            return id == "apple" || VoiceModelLibrary.supportedLanguages[id] != nil
        case "download", "remove":
            guard request.count == 2, let id = request["model"], id != "phonon-31m-en" else { return false }
            return VoiceModelLibrary.supportedLanguages[id] != nil
        case "select", "preview":
            guard request.count == 3, let id = request["model"], let language = request["language"] else { return false }
            let catalog = VoiceModelLibrary.supportedLanguages
            if action == "select", id == "apple" || id == "default" {
                return catalog.values.contains { $0.contains(language) }
            }
            return catalog[id]?.contains(language) == true
        default:
            return false
        }
    }
}

/// A picker change replaces any pending click and can only spend its own value.
final class VoiceModelGesture {
    private let gesture = DocumentClickGesture()
    private var pickerValue: String?
    private var voice: String?

    func record(pickerValue: String?, voice: String? = nil, generation: Int) {
        self.pickerValue = pickerValue
        self.voice = voice
        gesture.record(generation: generation)
    }

    func consume(_ request: [String: String], generation: Int) -> Bool {
        guard gesture.isPending(generation: generation) else { return false }
        defer { clear() }
        if let pickerValue {
            return request["action"] == "choose" && request["model"] == pickerValue && request["voice"] == voice
        }
        return request["action"] != "choose"
    }

    func clear() {
        gesture.clear()
        pickerValue = nil
        voice = nil
    }
}

/// A local, main-window-only capability. The page can name a catalog entry,
/// never a file, executable, command line, access token or preview transcript.
@MainActor
final class VoiceModelBridge: NSObject, WKScriptMessageHandler, WKScriptMessageHandlerWithReply {
    private weak var coordinator: WebWindow.Coordinator?
    private let gesture = VoiceModelGesture()
    private static let intent = "voiceModelIntent"
    private static let refusal = "Voice model request refused."

    init(controller: WKUserContentController, coordinator: WebWindow.Coordinator) {
        self.coordinator = coordinator
        super.init()
        controller.addUserScript(WKUserScript(source: "window.ciaobotSingleVoiceModel = true",
            injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .page))
        let world = WKContentWorld.world(name: "VoiceModelSettings")
        controller.add(self, contentWorld: world, name: Self.intent)
        controller.addUserScript(WKUserScript(source: """
            addEventListener('click', event => {
              if (event.isTrusted && location.pathname === '/settings/advanced' &&
                  !event.target.closest?.('select#voice-model-picker, select#voice-speaker-picker, button[data-dictation-op]')) {
                window.webkit.messageHandlers.voiceModelIntent.postMessage('click')
              }
            }, true)
            addEventListener('change', event => {
              const picker = event.target
              if (event.isTrusted && location.pathname === '/settings/advanced' &&
                  picker instanceof HTMLSelectElement) {
                const request = (() => { \(VoiceModel.pickerRequest) })()
                if (request) window.webkit.messageHandlers.voiceModelIntent.postMessage(request)
              }
            }, true)
            """, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: world))
        controller.addScriptMessageHandler(self, contentWorld: .page, name: "ciaobotVoiceModels")
    }

    private func accepts(_ message: WKScriptMessage) -> Bool {
        let frame = message.frameInfo
        let origin = frame.securityOrigin
        guard let coordinator, coordinator.navigationProfile == .main,
              coordinator.appSettings != nil, let view = message.webView,
              coordinator.acceptsVoice(view: view, main: frame.isMainFrame, scheme: origin.protocol,
                                       host: origin.host, port: origin.port) else { return false }
        return VoiceModelRequest.allowed(action: (message.body as? [String: String])?["action"], path: view.url?.path)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == Self.intent, accepts(message),
              let coordinator, message.webView?.window?.isKeyWindow == true else { return }
        let picker = message.body as? [String: String]
        guard picker?["model"] != nil || message.body as? String == "click" else { return }
        gesture.record(pickerValue: picker?["model"], voice: picker?["voice"],
                       generation: coordinator.committedDocumentGeneration)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard accepts(message), let coordinator, let request = message.body as? [String: String],
              VoiceModelRequest.valid(request), let action = request["action"] else {
            replyHandler(nil, Self.refusal)
            return
        }
        let generation = coordinator.committedDocumentGeneration
        if action != "list" && action != "stop" {
            guard message.webView?.window?.isKeyWindow == true, gesture.consume(request, generation: generation) else {
                replyHandler(nil, Self.refusal)
                return
            }
        }
        Task { @MainActor [weak self] in
            guard let self, self.accepts(message), generation == coordinator.committedDocumentGeneration else {
                replyHandler(nil, Self.refusal)
                return
            }
            let result = await self.perform(request, action: action)
            guard self.accepts(message), generation == coordinator.committedDocumentGeneration else {
                replyHandler(nil, Self.refusal)
                return
            }
            replyHandler(result, nil)
        }
    }

    private func perform(_ request: [String: String], action: String) async -> [String: Any] {
        switch action {
        case "terminal":
            do {
                _ = try await NSWorkspace.shared.openApplication(
                    at: URL(fileURLWithPath: "/System/Applications/Utilities/Terminal.app"),
                    configuration: NSWorkspace.OpenConfiguration())
                return [:]
            } catch { return ["error": "terminal"] }
        case "preview":
            #if canImport(CiaoPhonon)
            guard let model = request["model"], let language = request["language"] else { return ["error": "invalid"] }
            do {
                try await VoiceModelPreview.shared.play(model: model, language: language)
                return [:]
            } catch is CancellationError { return [:] }
            catch { return ["error": "preview"] }
            #else
            return ["error": "preview"]
            #endif
        case "stop":
            reset()
            return [:]
        default:
            return await VoiceModelLibrary.shared.handle(request)
        }
    }

    func reset() {
        gesture.clear()
        #if canImport(CiaoPhonon)
        VoiceModelPreview.shared.stop()
        #endif
    }
}
