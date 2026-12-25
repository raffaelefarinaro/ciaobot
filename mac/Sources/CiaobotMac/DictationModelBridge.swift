import WebKit
#if os(iOS)
import UIKit
#else
import AppKit
#endif
#if canImport(CiaobotWidgetData)
import CiaobotWidgetData
#endif

enum DictationModelOperation: String {
    case status, download, cancel, remove, apple, fluid

    static func request(_ body: Any, at url: URL?) -> Self? {
        guard url?.path == "/settings/advanced", url?.fragment == "voice-models",
              let fields = body as? [String: String], fields.count == 1,
              let op = fields["op"] else { return nil }
        return Self(rawValue: op)
    }

    func allowed(in state: String?, canRemove: Bool = false) -> Bool {
        switch self {
        case .status: true
        case .download: state == "absent" || state == "error"
        case .cancel: state == "downloading"
        case .apple, .fluid: state == "installed"
        case .remove: state == "installed" || (state == "error" && canRemove)
        }
    }
}

/// Only the isolated world can record the user's click. The page can never
/// supply a model URL, a destination, or the text of the confirmation.
@MainActor
final class DictationModelBridge: NSObject, WKScriptMessageHandler, WKScriptMessageHandlerWithReply {
    private static let world = WKContentWorld.world(name: "DictationSettings")
    private static let intent = "dictationModelIntent"
    private static let handler = "ciaobotDictationModel"
    private let accepts: (WKWebView, WKSecurityOrigin) -> Bool
    private var gesture: (op: DictationModelOperation, time: TimeInterval)?
    private var generation = 0
    private var confirming = false
    #if os(iOS)
    var source: MacVoiceSource?
    private var cancelIntent: UUID?
    private var cancellationToken: UUID? {
        source.flatMap { FluidSpeechAssets.cancellationToken(for: $0.server.id) }
    }
    private var available = false
    private var inventory: Task<Bool, Never>?
    private func refresh(_ source: MacVoiceSource) -> Task<Bool, Never> {
        if let inventory { return inventory }
        let task = Task { @MainActor [weak self] in
            let models = try? await source.available()
            guard !Task.isCancelled, let self else { return false }
            self.available = models?.contains(MacVoiceSource.fluid) == true
            self.inventory = nil
            return true
        }
        inventory = task
        return task
    }
    #endif

    private var snapshot: [String: Any] {
        var status = FluidSpeechAssets.status
        #if os(iOS)
        status["macSource"] = true
        status["canCancel"] = cancellationToken != nil
        status["available"] = available
        #endif
        return status
    }

    static func install(in controller: WKUserContentController,
                        accepts: @escaping (WKWebView, WKSecurityOrigin) -> Bool) -> DictationModelBridge? {
        #if arch(arm64) && !targetEnvironment(simulator)
        guard #available(macOS 15, iOS 18, *) else { return nil }
        return DictationModelBridge(controller, accepts: accepts)
        #else
        return nil
        #endif
    }

    private init(_ controller: WKUserContentController,
                 accepts: @escaping (WKWebView, WKSecurityOrigin) -> Bool) {
        self.accepts = accepts
        super.init()
        controller.add(self, contentWorld: Self.world, name: Self.intent)
        controller.addUserScript(WKUserScript(source: """
            addEventListener('click', event => {
              if (!event.isTrusted || location.pathname !== '/settings/advanced' ||
                  location.hash !== '#voice-models') return
              const op = event.target.closest?.('button[data-dictation-op]')?.dataset.dictationOp
              if (op) window.webkit.messageHandlers.dictationModelIntent.postMessage({op})
            }, true)
            """, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: Self.world))
        controller.addScriptMessageHandler(self, contentWorld: .page, name: Self.handler)
    }

    static func uninstall(from controller: WKUserContentController) {
        controller.removeScriptMessageHandler(forName: intent, contentWorld: world)
        controller.removeScriptMessageHandler(forName: handler, contentWorld: .page)
    }

    func reset() {
        generation += 1
        gesture = nil
        #if os(iOS)
        inventory?.cancel()
        cancelIntent = nil
        inventory = nil
        available = false
        #endif
    }

    private func allowed(_ op: DictationModelOperation) -> Bool {
        #if os(iOS)
        if op == .download && (!available || source == nil) { return false }
        #endif
        let status = FluidSpeechAssets.status
        return op.allowed(in: status["state"] as? String, canRemove: status["canRemove"] as? Bool == true)
    }

    private func operation(_ message: WKScriptMessage) -> DictationModelOperation? {
        guard message.frameInfo.isMainFrame, let view = message.webView, !view.isLoading,
              accepts(view, message.frameInfo.securityOrigin) else { return nil }
        return DictationModelOperation.request(message.body, at: view.url)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        gesture = nil
        guard message.name == Self.intent, message.webView?.window?.isKeyWindow == true,
              let op = operation(message), op != .status, !confirming else { return }
        #if os(iOS)
        cancelIntent = op == .cancel ? cancellationToken : nil
        #endif
        gesture = (op, ProcessInfo.processInfo.systemUptime)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        let refusal = "Dictation model request refused."
        guard message.name == Self.handler, let op = operation(message) else {
            replyHandler(nil, refusal)
            return
        }
        if op == .status {
            #if os(iOS)
            if let source, let state = snapshot["state"] as? String, state == "absent" || state == "error" {
                let document = generation
                let request = refresh(source)
                Task { @MainActor in
                    guard await request.value, self.generation == document, self.operation(message) == .status else {
                        replyHandler(nil, refusal)
                        return
                    }
                    replyHandler(self.snapshot, nil)
                }
                return
            }
            #endif
            replyHandler(snapshot, nil)
            return
        }
        let click = gesture
        gesture = nil
        guard !confirming, let click, click.op == op, ProcessInfo.processInfo.systemUptime - click.time <= 1,
              let view = message.webView, view.window?.isKeyWindow == true,
              allowed(op) else {
            replyHandler(nil, refusal)
            return
        }
        if op == .apple || op == .fluid {
            guard FluidSpeechAssets.select(op == .apple ? .apple : .fluid) else {
                replyHandler(nil, refusal)
                return
            }
            if op == .apple { FluidSpeech.invalidate() }
            else { FluidSpeech.prewarm() }
            replyHandler(snapshot, nil)
            return
        }
        if op == .cancel {
            #if os(iOS)
            guard let source, let token = cancelIntent, token == cancellationToken else {
                replyHandler(nil, refusal)
                return
            }
            FluidSpeechAssets.cancel(owner: source.server.id, token: token)
            #else
            FluidSpeechAssets.cancel()
            #endif
            replyHandler(snapshot, nil)
            return
        }
        confirming = true
        let document = generation
        confirm(removing: op == .remove, on: view) { [weak self] approved in
            self?.confirming = false
            guard let self, self.generation == document, self.operation(message) == op else {
                replyHandler(nil, refusal)
                return
            }
            if approved && self.allowed(op) {
                if op == .remove {
                    FluidSpeech.invalidate()
                    FluidSpeechAssets.remove()
                } else {
                    #if os(iOS)
                    if let source = self.source { FluidSpeechAssets.download(from: source) }
                    #else
                    FluidSpeechAssets.download()
                    #endif
                }
            }
            replyHandler(self.snapshot, nil)
        }
    }

    private func confirm(removing: Bool, on view: WKWebView, completion: @escaping (Bool) -> Void) {
        let action = removing ? tr("Remove") : tr("Download")
        let title = removing ? tr("Remove Fluid Speech Pro?") : tr("Download Fluid Speech Pro?")
        #if os(iOS)
        let detail = removing
            ? tr("All servers on this device will use Apple dictation. You can copy the model again from your Mac.")
            : source.map {
                tr("Copy about 652 MB from {server}? Dictation runs on this device for all servers.",
                   ["server": $0.server.origin.description])
            } ?? tr("Copy about 652 MB from your Mac? Dictation runs on this device for all servers.")
        #else
        let detail = removing
            ? tr("All servers on this device will use Apple dictation. You can download the model again.")
            : tr("Download about 652 MB from Hugging Face for on-device dictation across all servers? Wi-Fi is recommended.")
        #endif
        #if os(iOS)
        guard let presenter = view.window?.rootViewController, presenter.presentedViewController == nil,
              presenter.viewIfLoaded?.window === view.window else {
            completion(false)
            return
        }
        let alert = UIAlertController(title: title, message: detail, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: tr("Cancel"), style: .cancel) { _ in completion(false) })
        alert.addAction(UIAlertAction(title: action, style: removing ? .destructive : .default) { _ in completion(true) })
        presenter.present(alert, animated: true)
        #else
        guard let window = view.window, window.attachedSheet == nil else { completion(false); return }
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = detail
        alert.addButton(withTitle: action).hasDestructiveAction = removing
        alert.addButton(withTitle: tr("Cancel"))
        alert.beginSheetModal(for: window) { completion($0 == .alertFirstButtonReturn) }
        #endif
    }
}
