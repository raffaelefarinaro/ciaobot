import UIKit
import WebKit

/// Only the isolated main-frame listener can request an export. A navigation
/// action alone cannot distinguish a tap from a scripted anchor.click().
@MainActor
final class ViewerDownload: NSObject, WKScriptMessageHandler, WKDownloadDelegate, UIDocumentPickerDelegate {
    struct SettingsBlob: Equatable {
        enum Kind: Equatable { case encryptedBackup, healthReport }
        let name: String
        let kind: Kind

        static func parse(_ raw: String) -> SettingsBlob? {
            guard !raw.isEmpty, raw.count <= 160,
                  raw == raw.trimmingCharacters(in: .whitespacesAndNewlines),
                  !raw.hasPrefix("."), !raw.contains(".."),
                  raw.unicodeScalars.allSatisfy({ scalar in
                      scalar.isASCII && (CharacterSet.alphanumerics.contains(scalar) || scalar == "-" || scalar == "_" || scalar == ".")
                  }) else { return nil }
            if raw.hasPrefix("ciaobot-backup"), raw.hasSuffix(".ciaobak") {
                let rest = raw.dropFirst("ciaobot-backup".count)
                guard rest == ".ciaobak" || rest.hasPrefix("-") else { return nil }
                return SettingsBlob(name: raw, kind: .encryptedBackup)
            }
            if raw.hasPrefix("ciaobot-server-health-"), raw.hasSuffix(".json"),
               raw.count > "ciaobot-server-health-".count + ".json".count {
                return SettingsBlob(name: raw, kind: .healthReport)
            }
            return nil
        }
    }

    private enum Kind {
        case originalHTML
        case settingsBlob(SettingsBlob.Kind)
    }

    private struct PendingRequest {
        let id: UUID
        let url: URL
        let name: String
        let route: URL
        let session: SessionVault.Session
        let kind: Kind
    }

    static let world = WKContentWorld.world(name: "CiaobotViewerDownload")
    private let origin: ServerOrigin
    private let paired: (WKWebView) -> Bool
    private weak var page: WKWebView?
    private var session: SessionVault.Session?
    private var request: PendingRequest?
    private var transfer: WKDownload?
    private var file: TemporaryOriginal?
    var stagedURL: URL? { file?.url }
    private weak var picker: UIDocumentPickerViewController?

    init(controller: WKUserContentController, origin: ServerOrigin, paired: @escaping (WKWebView) -> Bool) {
        self.origin = origin
        self.paired = paired
        super.init()
        controller.add(self, contentWorld: Self.world, name: "viewerDownload")
        controller.addUserScript(WKUserScript(source: """
            addEventListener('click', event => {
              const link = event.target.closest?.('a[download]');
              if (!link || !link.href) return;
              const url = new URL(link.href);
              if (location.pathname === '/settings/advanced' && url.protocol === 'blob:') {
                event.preventDefault();
                window.webkit.messageHandlers.viewerDownload.postMessage({
                  url: url.href,
                  filename: link.getAttribute('download') || '',
                  route: location.href,
                });
                return;
              }
              if (url.pathname !== '/api/workspace-binary' ||
                  url.searchParams.get('download') !== '1' ||
                  !/\\.html?$/i.test(url.searchParams.get('path'))) return;
              event.preventDefault();
              if (event.isTrusted && event.button === 0 && url.origin === location.origin)
                window.webkit.messageHandlers.viewerDownload.postMessage({url: url.href, route: location.href});
            }, true);
            """, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: Self.world))
    }

    static func isOriginal(_ url: URL) -> Bool {
        guard url.path == "/api/workspace-binary",
              let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { return false }
        return query.contains { $0.name == "download" && $0.value == "1" }
            && query.contains {
                guard $0.name == "path", let path = $0.value?.lowercased() else { return false }
                return path.hasSuffix(".html") || path.hasSuffix(".htm")
            }
    }

    static func filename(for url: URL, origin: ServerOrigin) -> String? {
        guard origin.matches(url), isOriginal(url), url.fragment == nil,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.percentEncodedQuery?.contains("+") == false,
              let query = components.queryItems, query.count == 2,
              let path = query.first(where: { $0.name == "path" })?.value,
              let name = path.components(separatedBy: "/").last, !name.isEmpty,
              !name.contains("\\"), name.rangeOfCharacter(from: .controlCharacters) == nil else { return nil }
        return name
    }

    static func isSameOriginBlob(_ url: URL, origin: ServerOrigin) -> Bool {
        guard url.scheme?.lowercased() == "blob" else { return false }
        let raw = url.absoluteString
        guard raw.hasPrefix("blob:") else { return false }
        let innerRaw = String(raw.dropFirst("blob:".count))
        guard let inner = URL(string: innerRaw), inner.user == nil, inner.password == nil,
              inner.scheme != nil, inner.host != nil else { return false }
        return origin.matches(inner)
    }

    static func isSettingsRoute(_ url: URL, origin: ServerOrigin) -> Bool {
        origin.matches(url) && url.path == "/settings/advanced"
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let source = message.frameInfo.securityOrigin
        guard request == nil, origin.allowsBridge(mainFrame: message.frameInfo.isMainFrame,
              scheme: source.protocol, host: source.host, port: source.port),
              let page = message.webView, paired(page), let route = page.url,
              origin.matches(route),
              let body = message.body as? [String: String], body["route"] == route.absoluteString,
              let session, !session.isExpired, !session.value.isEmpty, let raw = body["url"],
              let url = URL(string: raw) else { return }
        let kind: Kind
        let name: String
        if let original = Self.filename(for: url, origin: origin) {
            kind = .originalHTML
            name = original
        } else if Self.isSettingsRoute(route, origin: origin),
                  let rawName = body["filename"], let blob = SettingsBlob.parse(rawName),
                  Self.isSameOriginBlob(url, origin: origin) {
            kind = .settingsBlob(blob.kind)
            name = blob.name
        } else {
            return
        }
        self.page = page
        let id = UUID()
        request = PendingRequest(id: id, url: url, name: name, route: route, session: session, kind: kind)
        withCurrentSession { bridge, page in
            bridge.start(url, id: id, on: page)
        }
    }

    func locationChanged(to url: URL?) {
        if let request, request.route != url { cancel() }
    }

    func sessionChanged(_ session: SessionVault.Session?) {
        self.session = session
        if let request, request.session != session { cancel() }
    }

    private var currentPage: WKWebView? {
        guard let request, let page, page.url == request.route, paired(page),
              session == request.session, !request.session.isExpired else { return nil }
        return page
    }

    // Cookie notifications can lag a network completion. Check WebKit itself
    // before sending the request and before handing the file to another app.
    private func withCurrentSession(_ action: @escaping (ViewerDownload, WKWebView) -> Void) {
        guard let page = currentPage, let id = request?.id else { cancel(); return }
        page.configuration.websiteDataStore.httpCookieStore.getAllCookies { [weak self] cookies in
            guard let self, let request = self.request, request.id == id else { return }
            guard let page = self.currentPage,
                  self.origin.webSession(in: cookies) == request.session else { self.cancel(); return }
            action(self, page)
        }
    }

    private func start(_ url: URL, id: UUID, on page: WKWebView) {
        page.startDownload(using: URLRequest(url: url)) { [weak self] download in
            guard let self, self.request?.id == id else {
                download.cancel(nil)
                return
            }
            self.transfer = download
            download.delegate = self
        }
    }

    func download(_ download: WKDownload, decidedPolicyForHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest) async -> WKDownload.RedirectPolicy {
        if transfer === download { fail() }
        return .cancel
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String) async -> URL? {
        guard transfer === download, let request else { return nil }
        guard validResponse(response, download: download, request: request),
              currentPage != nil, let staging = try? TemporaryOriginal(name: request.name) else {
            fail()
            return nil
        }
        file = staging
        return staging.url
    }

    private func validResponse(_ response: URLResponse, download: WKDownload, request: PendingRequest) -> Bool {
        switch request.kind {
        case .originalHTML:
            guard let http = response as? HTTPURLResponse,
                  http.url == request.url, http.statusCode == 200,
                  http.mimeType == "application/octet-stream",
                  http.value(forHTTPHeaderField: "Content-Disposition")?.lowercased().hasPrefix("attachment;") == true else {
                return false
            }
        case .settingsBlob(let kind):
            let responseURL = response.url ?? download.originalRequest?.url
            guard let responseURL, responseURL == request.url,
                  Self.isSameOriginBlob(responseURL, origin: origin) else { return false }
            if let http = response as? HTTPURLResponse {
                guard http.url == request.url, http.statusCode == 200 else { return false }
            }
            let mime = (response.mimeType ?? "").split(separator: ";").first?
                .trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
            switch kind {
            case .encryptedBackup:
                guard mime == "application/octet-stream" || mime == "application/x-ciaobot-backup" else { return false }
            case .healthReport:
                guard mime == "application/json" || mime == "text/json" else { return false }
            }
        }
        return true
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard transfer === download else { return }
        transfer = nil
        withCurrentSession { bridge, _ in bridge.presentPicker() }
    }

    private func presentPicker() {
        guard let file, let presenter else { cancel(); return }
        let picker = UIDocumentPickerViewController(forExporting: [file.url], asCopy: true)
        picker.delegate = self
        self.picker = picker
        presenter.present(picker, animated: true)
    }

    private var presenter: UIViewController? {
        guard let page = currentPage, let root = page.window?.rootViewController,
              root.presentedViewController == nil else { return nil }
        return root
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        if transfer === download { fail() }
    }

    private func fail() {
        let root = presenter
        transfer = nil
        cancel()
        let alert = UIAlertController(title: tr("Could not download file"), message: tr("Please try again."), preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: tr("OK"), style: .default))
        root?.present(alert, animated: true)
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        if picker === controller { cancel() }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        if picker === controller { cancel() }
    }

    func cancel() {
        request = nil
        transfer?.cancel(nil)
        transfer = nil
        picker?.dismiss(animated: true)
        picker = nil
        file = nil
        page = nil
    }
}

private final class TemporaryOriginal {
    let url: URL
    private let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)

    init(name: String) throws {
        url = directory.appendingPathComponent(name)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
    }

    deinit { try? FileManager.default.removeItem(at: directory) }
}
