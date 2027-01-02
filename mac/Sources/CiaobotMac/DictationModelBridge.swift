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
    case status, download, cancel, remove, apple, fluid, nano
    case downloadNano = "download-nano", cancelNano = "cancel-nano", removeNano = "remove-nano"

    enum Action { case status, select, download, cancel, remove }
    var action: Action {
        switch self {
        case .status: .status
        case .apple, .fluid, .nano: .select
        case .download, .downloadNano: .download
        case .cancel, .cancelNano: .cancel
        case .remove, .removeNano: .remove
        }
    }
    /// The model the operation is about; Apple Dictation has none.
    var model: FluidSpeechAssets.Model? {
        switch self {
        case .status, .apple: nil
        case .download, .cancel, .remove, .fluid: .fluid
        case .downloadNano, .cancelNano, .removeNano, .nano: .nano
        }
    }

    static func request(_ body: Any, at url: URL?) -> Self? {
        guard url?.path == "/settings/advanced", url?.fragment == "voice-models",
              let fields = body as? [String: String], fields.count == 1,
              let op = fields["op"] else { return nil }
        return Self(rawValue: op)
    }

    func allowed(in state: String?, canRemove: Bool = false) -> Bool {
        switch action {
        case .status: true
        case .download: state == "absent" || state == "error"
        case .cancel: state == "downloading"
        case .select: state == "installed"
        case .remove: state == "installed" || (state == "error" && canRemove)
        }
    }
}

/// The page repeats a status read while the connected Mac is being asked for
/// its models. Each answer settles one read, so polling ends and Recheck asks again.
struct MacInventoryPoll {
    private var answer: TimeInterval?
    private var known = false

    mutating func answered(at now: TimeInterval) {
        answer = now
        known = true
    }

    mutating func reported() { answer = nil }

    mutating func pending(asking: Bool, downloading: Bool, at now: TimeInterval) -> Bool {
        if asking { return true }
        defer { answer = nil }
        if let answer, now - answer < 5 { return false }
        // Progress is read every second; the Mac need not be asked that often.
        return !(downloading && known)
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
    private func cancellationToken(_ model: FluidSpeechAssets.Model) -> UUID? {
        source.flatMap { FluidSpeechAssets.cancellationToken(model, for: $0.server.id) }
    }
    /// Models the connected Mac has, or nil until it answered once for this page.
    private var available: Set<String>?
    private var inventory: Task<Bool, Never>?
    private var poll = MacInventoryPoll()
    private func refresh(_ source: MacVoiceSource) -> Task<Bool, Never> {
        if let inventory { return inventory }
        let task = Task { @MainActor [weak self] in
            let models = try? await source.available()
            guard !Task.isCancelled, let self else { return false }
            self.available = models ?? []
            self.inventory = nil
            self.poll.answered(at: ProcessInfo.processInfo.systemUptime)
            return true
        }
        inventory = task
        return task
    }
    #endif

    /// Fluid's status at the top level, as pages before Cohere Nano expect, and Nano's beside it.
    private var snapshot: [String: Any] {
        var status = status(.fluid)
        status["nano"] = self.status(.nano)
        status["engine"] = FluidSpeechAssets.engine
        #if os(iOS)
        status["macSource"] = true
        #endif
        return status
    }

    private func status(_ model: FluidSpeechAssets.Model) -> [String: Any] {
        var status = FluidSpeechAssets.status(model)
        status["engine"] = nil
        #if os(iOS)
        status["canCancel"] = cancellationToken(model) != nil
        status["available"] = available?.contains(model.rawValue) == true
        #endif
        return status
    }

    #if os(iOS)
    /// Asks the Mac when needed. True tells the page to read the status again soon.
    private func inventoryPending(_ source: MacVoiceSource) -> Bool {
        let downloading = FluidSpeechAssets.Model.allCases.contains {
            FluidSpeechAssets.status($0)["state"] as? String == "downloading"
        }
        guard poll.pending(asking: inventory != nil, downloading: downloading,
                           at: ProcessInfo.processInfo.systemUptime) else { return false }
        _ = refresh(source)
        return true
    }

    private static func missing(_ model: FluidSpeechAssets.Model) -> Bool {
        ["absent", "error"].contains(FluidSpeechAssets.status(model)["state"] as? String)
    }
    #endif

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
        available = nil
        poll = MacInventoryPoll()
        #endif
    }

    private func allowed(_ op: DictationModelOperation) -> Bool {
        #if os(iOS)
        if op.action == .download,
           source == nil || op.model.map({ available?.contains($0.rawValue) == true }) != true { return false }
        #endif
        // Apple can replace any installed model.
        return (op.model.map { [$0] } ?? FluidSpeechAssets.Model.allCases).contains {
            let status = FluidSpeechAssets.status($0)
            return op.allowed(in: status["state"] as? String, canRemove: status["canRemove"] as? Bool == true)
        }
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
        cancelIntent = op.action == .cancel ? op.model.flatMap(cancellationToken) : nil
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
            let models = FluidSpeechAssets.Model.allCases
            if let source, models.contains(where: Self.missing) {
                // An installed model works without the Mac, so its settings never wait for it.
                if !models.allSatisfy(Self.missing) {
                    let pending = inventoryPending(source)
                    var reply = snapshot
                    reply["inventoryPending"] = pending
                    replyHandler(reply, nil)
                    return
                }
                let document = generation
                let request = refresh(source)
                Task { @MainActor in
                    guard await request.value, self.generation == document, self.operation(message) == .status else {
                        replyHandler(nil, refusal)
                        return
                    }
                    self.poll.reported()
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
        if op.action == .select {
            guard FluidSpeechAssets.select(op.model) else {
                replyHandler(nil, refusal)
                return
            }
            FluidSpeech.invalidate()
            FluidSpeech.prewarm()
            replyHandler(snapshot, nil)
            return
        }
        guard let model = op.model else {
            replyHandler(nil, refusal)
            return
        }
        if op.action == .cancel {
            #if os(iOS)
            guard let source, let token = cancelIntent, token == cancellationToken(model) else {
                replyHandler(nil, refusal)
                return
            }
            FluidSpeechAssets.cancel(model, owner: source.server.id, token: token)
            #else
            FluidSpeechAssets.cancel(model)
            #endif
            replyHandler(snapshot, nil)
            return
        }
        confirming = true
        let document = generation
        confirm(model, removing: op.action == .remove, on: view) { [weak self] approved in
            self?.confirming = false
            guard let self, self.generation == document, self.operation(message) == op else {
                replyHandler(nil, refusal)
                return
            }
            if approved && self.allowed(op) {
                if op.action == .remove {
                    if FluidSpeechAssets.selected == model { FluidSpeech.invalidate() }
                    FluidSpeechAssets.remove(model)
                } else {
                    #if os(iOS)
                    if let source = self.source { FluidSpeechAssets.download(model, from: source) }
                    #else
                    FluidSpeechAssets.download(model)
                    #endif
                }
            }
            replyHandler(self.snapshot, nil)
        }
    }

    private func confirm(_ model: FluidSpeechAssets.Model, removing: Bool, on view: WKWebView, completion: @escaping (Bool) -> Void) {
        let action = removing ? tr("Remove") : tr("Download")
        let title = removing ? tr("Remove {model}?", ["model": model.name]) : tr("Download {model}?", ["model": model.name])
        #if os(iOS)
        let detail = removing
            ? (FluidSpeechAssets.selected == model ? tr("All servers on this device will use Apple dictation. You can copy the model again from your Mac.") : tr("You can copy the model again from your Mac."))
            : source.map {
                tr("Copy about {size} MB from {server}? Dictation runs on this device for all servers.",
                   ["size": model.megabytes, "server": $0.server.origin.description])
            } ?? tr("Copy about {size} MB from your Mac? Dictation runs on this device for all servers.", ["size": model.megabytes])
        #else
        let detail = removing
            ? (FluidSpeechAssets.selected == model ? tr("All servers on this device will use Apple dictation. You can download the model again.") : tr("You can download the model again."))
            : tr("Download about {size} MB from Hugging Face for on-device dictation across all servers? Wi-Fi is recommended.",
                 ["size": model.megabytes])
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
