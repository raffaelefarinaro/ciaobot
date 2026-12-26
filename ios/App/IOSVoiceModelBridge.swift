import SwiftUI
import UIKit
import WebKit

struct IOSVoiceModelGesture {
    private var pending: (request: [String: String], at: ContinuousClock.Instant)?

    static func request(_ body: Any, at url: URL?) -> [String: String]? {
        guard url?.path == "/settings/advanced", url?.fragment == "voice-models",
              let request = body as? [String: String], let action = request["action"] else { return nil }
        if action == "list" || action == "cancel" { return request.count == 1 ? request : nil }
        if request["voice"] != nil { return VoiceModel.validVoiceChoice(request) ? request : nil }
        guard request.count == 2, let id = request["model"] else { return nil }
        if action == "choose" && id == "apple" { return request }
        guard VoiceModel.catalog.contains(where: { $0.id == id }),
              action == "choose" || (id != VoiceModel.bundled && ["download", "remove"].contains(action))
        else { return nil }
        return request
    }

    mutating func record(_ request: [String: String], now: ContinuousClock.Instant = .now) {
        pending = (request, now)
    }

    mutating func consume(_ request: [String: String], now: ContinuousClock.Instant = .now) -> Bool {
        defer { pending = nil }
        guard let pending else { return false }
        return pending.request == request && (.zero ... .seconds(1)).contains(now - pending.at)
    }
}

@MainActor
final class IOSVoiceModelBridge: NSObject, WKScriptMessageHandler, WKScriptMessageHandlerWithReply {
    private static let world = WKContentWorld.world(name: "VoiceModelSettings")
    private static let intent = "voiceModelIntent"
    private static let handler = "ciaobotVoiceModels"
    private static let refusal = "Voice model request refused."
    private let server: Server
    private let paired: (WKWebView) -> Bool
    private var gesture = IOSVoiceModelGesture()
    private var available = Set<String>()
    private var generation = 0
    private var work: Task<Void, Never>?
    private weak var alert: UIViewController?
    private var transfer: VoiceTransfer?
    private var confirmation: ((Bool) -> Void)?

    static func attribution(for id: String) -> String {
        if id == VoiceModel.bundled { return tr("Gradium Phonon 31M and Toby · Included · Apache 2.0") }
        return """
            \(tr("Gradium · Unmodified model"))
            https://huggingface.co/gradium/\(id)
            \(tr("CC BY-NC 4.0 · Noncommercial use only"))
            https://creativecommons.org/licenses/by-nc/4.0/
            """
    }

    private init(server: Server, paired: @escaping (WKWebView) -> Bool) {
        self.server = server
        self.paired = paired
    }

    @discardableResult
    static func install(on controller: WKUserContentController, server: Server,
                        paired: @escaping (WKWebView) -> Bool) -> IOSVoiceModelBridge? {
        #if arch(arm64) && !targetEnvironment(simulator)
        let bridge = IOSVoiceModelBridge(server: server, paired: paired)
        controller.addUserScript(WKUserScript(source: "window.ciaobotSingleVoiceModel = true",
            injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .page))
        controller.add(bridge, contentWorld: world, name: intent)
        controller.addUserScript(WKUserScript(source: """
            (() => {
              const send = value => window.webkit.messageHandlers.voiceModelIntent.postMessage(value)
              const allowed = event => event.isTrusted && !document.hidden &&
                location.pathname === '/settings/advanced' && location.hash === '#voice-models'
              addEventListener('click', event => {
                if (!allowed(event)) return
                const button = event.target.closest?.('button[data-voice-op]')
                if (button && ['download', 'remove'].includes(button.dataset.voiceOp))
                  send({action: button.dataset.voiceOp, model: button.dataset.model})
              }, true)
              addEventListener('change', event => {
                const picker = event.target
                if (allowed(event) && picker instanceof HTMLSelectElement) {
                  const request = (() => { \(VoiceModel.pickerRequest) })()
                  if (request) send(request)
                }
              }, true)
              addEventListener('pagehide', () => send('reset'), true)
              document.addEventListener('visibilitychange', () => { if (document.hidden) send('reset') })
            })()
            """, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: world))
        controller.addScriptMessageHandler(bridge, contentWorld: .page, name: handler)
        return bridge
        #else
        return nil
        #endif
    }

    static func uninstall(from controller: WKUserContentController) {
        controller.removeScriptMessageHandler(forName: intent, contentWorld: world)
        controller.removeScriptMessageHandler(forName: handler, contentWorld: .page)
    }

    func reset() {
        generation += 1
        gesture = IOSVoiceModelGesture()
        work?.cancel()
        work = nil
        confirmation?(false)
        confirmation = nil
        alert?.dismiss(animated: false)
        alert = nil
        transfer = nil
    }

    private func request(_ message: WKScriptMessage) -> [String: String]? {
        let frame = message.frameInfo
        let origin = frame.securityOrigin
        guard server.origin.allowsBridge(mainFrame: frame.isMainFrame, scheme: origin.protocol,
                                         host: origin.host, port: origin.port),
              let view = message.webView, !view.isLoading, paired(view),
              view.window?.isKeyWindow == true, view.url.map(server.origin.matches) == true else { return nil }
        return IOSVoiceModelGesture.request(message.body, at: view.url)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == Self.intent, message.frameInfo.isMainFrame else { return }
        if message.body as? String == "reset" { reset(); return }
        gesture = IOSVoiceModelGesture()
        guard work == nil, let request = request(message), !["list", "cancel"].contains(request["action"]) else { return }
        gesture.record(request)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.name == Self.handler, let request = request(message), let view = message.webView else {
            replyHandler(nil, Self.refusal)
            return
        }
        if request["action"] == "cancel" {
            // Only a running transfer can be cancelled. Its own request reports the outcome.
            guard transfer != nil else { replyHandler(nil, Self.refusal); return }
            work?.cancel()
            replyHandler(IOSVoiceModelLibrary.shared.snapshot(available: available, error: "cancelled"), nil)
            return
        }
        guard work == nil, request["action"] == "list" || gesture.consume(request) else {
            replyHandler(nil, Self.refusal)
            return
        }
        generation += 1
        work = Task { [self, generation] in
            defer { if self.generation == generation { self.work = nil } }
            let valid = { self.generation == generation && self.request(message) == request }
            guard valid() else { replyHandler(nil, Self.refusal); return }
            let library = IOSVoiceModelLibrary.shared
            if let id = request["model"], let action = request["action"] {
                if let voice = request["voice"], !library.offers(voice, for: id) {
                    replyHandler(library.snapshot(available: available, error: "invalid"), nil)
                    return
                }
                let approved = await confirm(action: action, id: id, voice: request["voice"], view: view)
                guard valid() else { replyHandler(nil, Self.refusal); return }
                guard approved else {
                    replyHandler(library.snapshot(available: available, error: "cancelled"), nil)
                    return
                }
                if action == "download", let model = VoiceModel.catalog.first(where: { $0.id == id }) {
                    let transfer = VoiceTransfer(model)
                    self.transfer = transfer
                    // The Mac serves the page, so an older one may not draw progress itself.
                    let inline = await Self.report(transfer.fraction, to: view)
                    guard valid(), !Task.isCancelled else {
                        self.transfer = nil
                        replyHandler(nil, Self.refusal)
                        return
                    }
                    if !inline { showProgress(of: transfer, on: view) }
                }
            }
            var inventory = available
            let result = await library.handle(request, source: MacVoiceSource(server: server),
                                              available: &inventory) { [weak self, weak view] bytes in
                Task { @MainActor in
                    guard let self, self.generation == generation, let transfer = self.transfer else { return }
                    let shown = transfer.percent
                    transfer.received = bytes
                    guard transfer.percent != shown, self.alert == nil, let view else { return }
                    if await Self.report(transfer.fraction, to: view) { return }
                    // The person left the page that showed the transfer. Keep it visible and cancellable.
                    guard self.generation == generation, self.transfer === transfer, self.alert == nil,
                          view.window?.rootViewController?.presentedViewController == nil else { return }
                    self.showProgress(of: transfer, on: view)
                }
            }
            guard self.generation == generation else { replyHandler(nil, Self.refusal); return }
            alert?.dismiss(animated: true)
            alert = nil
            transfer = nil
            guard valid() else { replyHandler(nil, Self.refusal); return }
            available = inventory
            replyHandler(result, nil)
        }
    }

    private func confirm(action: String, id: String, voice: String?, view: WKWebView) async -> Bool {
        guard let presenter = view.window?.rootViewController, presenter.presentedViewController == nil,
              presenter.viewIfLoaded?.window === view.window else { return false }
        let label = id == "apple" ? "Apple" : id == VoiceModel.bundled ? "Phonon · Toby" : voice.map { "\($0) · \(id)" } ?? id
        let (title, verb) = switch action {
        case "remove": (tr("Remove {model}?", ["model": label]), tr("Remove"))
        case "download": (tr("Download and use {model}?", ["model": label]), tr("Download and use"))
        default: (tr("Use {model}?", ["model": label]), tr("Use"))
        }
        var detail = action == "remove" ? tr("Remove this model from this device for all servers?")
            : tr("This voice will apply to all servers on this device. Apple handles unsupported languages.")
        if action == "download", let model = VoiceModel.catalog.first(where: { $0.id == id }) {
            detail += "\n\n" + tr("Download {size} from {server}.", ["size": VoiceTransfer.size(VoiceTransfer(model).total),
                                                                     "server": server.origin.description])
        }
        if id != "apple" && action != "remove" {
            detail += "\n\n" + Self.attribution(for: id)
        }
        let prompt = UIAlertController(title: title, message: detail, preferredStyle: .alert)
        alert = prompt
        return await withCheckedContinuation { continuation in
            confirmation = { continuation.resume(returning: $0) }
            let finish: @MainActor (Bool) -> Void = { [weak self, weak prompt, weak presenter] approved in
                guard let self, let prompt, self.alert === prompt else { return }
                let reply = self.confirmation
                self.confirmation = nil
                self.alert = nil
                // Finish dismissing the prompt before presenting download progress.
                if let transition = prompt.transitionCoordinator,
                   transition.animate(alongsideTransition: nil, completion: { _ in reply?(approved) }) { return }
                if let presenter, presenter.presentedViewController === prompt {
                    presenter.dismiss(animated: true) { reply?(approved) }
                } else {
                    reply?(approved)
                }
            }
            prompt.addAction(UIAlertAction(title: tr("Cancel"), style: .cancel) { _ in finish(false) })
            prompt.addAction(UIAlertAction(title: verb, style: action == "remove" ? .destructive : .default) { _ in
                finish(true)
            })
            presenter.present(prompt, animated: true)
        }
    }

    /// True when the page shows the transfer in its own settings row.
    private static func report(_ fraction: Double, to view: WKWebView) async -> Bool {
        let shown = try? await view.callAsyncJavaScript(
            "return window.ciaobotVoiceDownload?.(fraction) === true",
            arguments: ["fraction": fraction], contentWorld: .page)
        return shown as? Bool == true
    }

    private func showProgress(of transfer: VoiceTransfer, on view: WKWebView) {
        let sheet = VoiceDownloadSheet.controller(for: transfer) { [weak self] in self?.work?.cancel() }
        alert = sheet
        view.window?.rootViewController?.present(sheet, animated: true)
    }
}

/// Bytes received of one voice model, against its catalog size.
@MainActor
final class VoiceTransfer: ObservableObject {
    let total: Int64
    @Published var received: Int64 = 0

    init(_ model: VoiceModel) {
        total = model.files.reduce(Int64(0)) { $0 + Int64($1.size) }
    }

    var fraction: Double { total > 0 ? min(1, max(0, Double(received) / Double(total))) : 0 }

    var percent: Int { Int(fraction * 100) }

    var status: String {
        tr("{done} of {total}", ["done": Self.size(min(received, total)), "total": Self.size(total)])
    }

    /// `ByteCountFormatter` has no locale: it always writes the system's.
    static func size(_ bytes: Int64) -> String {
        NativeLanguage.current == "en" ? ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
            : bytes.formatted(.byteCount(style: .file).locale(NativeLanguage.locale))
    }
}

struct VoiceDownloadSheet: View {
    @ObservedObject var transfer: VoiceTransfer
    let cancel: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(tr("Downloading voice model…")).font(.headline)
            ProgressView(value: transfer.fraction)
                .animation(.linear(duration: 0.2), value: transfer.fraction)
                .accessibilityLabel(tr("Download progress"))
            HStack {
                Text(transfer.status)
                Spacer()
                Text(transfer.fraction, format: .percent.precision(.fractionLength(0)).locale(NativeLanguage.locale))
            }
            .font(.subheadline.monospacedDigit())
            .foregroundStyle(.secondary)
            Button(role: .cancel, action: cancel) {
                Text(tr("Cancel")).frame(maxWidth: .infinity, minHeight: 32)
            }
            .buttonStyle(.bordered)
            .padding(.top, 6)
        }
        .padding(24)
        .frame(maxHeight: .infinity, alignment: .top)
    }

    /// Only Cancel or the end of the transfer closes the sheet, never a swipe.
    static func controller(for transfer: VoiceTransfer, cancel: @escaping () -> Void) -> UIViewController {
        let host = UIHostingController(rootView: VoiceDownloadSheet(transfer: transfer, cancel: cancel))
        host.isModalInPresentation = true
        host.sheetPresentationController?.detents = [.custom { _ in 210 }]
        return host
    }
}
