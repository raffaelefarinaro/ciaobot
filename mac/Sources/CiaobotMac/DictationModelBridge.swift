import WebKit
#if os(iOS)
import UIKit
#else
import AppKit
#endif

enum DictationModelOperation: String {
    case status, download, cancel, remove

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
    }

    private func allowed(_ op: DictationModelOperation) -> Bool {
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
            replyHandler(FluidSpeechAssets.status, nil)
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
        if op == .cancel {
            FluidSpeechAssets.cancel()
            replyHandler(FluidSpeechAssets.status, nil)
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
                    FluidSpeechAssets.download()
                }
            }
            replyHandler(FluidSpeechAssets.status, nil)
        }
    }

    private func confirm(removing: Bool, on view: WKWebView, completion: @escaping (Bool) -> Void) {
        let action = removing ? "Remove" : "Download"
        let title = "\(action) Fluid Speech Pro?"
        let detail = removing
            ? "All servers on this device will use Apple dictation. You can download the model again."
            : "Download about 652 MB from Hugging Face for on-device dictation across all servers? Wi-Fi is recommended."
        #if os(iOS)
        guard let presenter = view.window?.rootViewController, presenter.presentedViewController == nil,
              presenter.viewIfLoaded?.window === view.window else {
            completion(false)
            return
        }
        let alert = UIAlertController(title: title, message: detail, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completion(false) })
        alert.addAction(UIAlertAction(title: action, style: removing ? .destructive : .default) { _ in completion(true) })
        presenter.present(alert, animated: true)
        #else
        guard let window = view.window, window.attachedSheet == nil else { completion(false); return }
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = detail
        alert.addButton(withTitle: action).hasDestructiveAction = removing
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: window) { completion($0 == .alertFirstButtonReturn) }
        #endif
    }
}
