import LocalAuthentication
import Security
import WebKit

/// Only the native app can read the login secret. The ordinary session cookie
/// continues to use SessionVault so widgets never need to prompt for Face ID.
struct BiometricKeychain {
    let server: Server

    func query(revokeOnly: Bool) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: revokeOnly ? "ciaobot.revoke" : "ciaobot.biometric",
         kSecAttrAccount as String: server.id.uuidString + ":" + server.origin.description]
    }

    func remove() {
        for kind in [true, false] { SecItemDelete(query(revokeOnly: kind) as CFDictionary) }
    }

    func save(_ pair: BiometricAPI.Pair) -> Bool {
        guard let acl = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly,
                                                        .biometryCurrentSet, nil) else { return false }
        var secret = query(revokeOnly: false)
        secret[kSecAttrAccessControl as String] = acl
        secret[kSecValueData as String] = Data(pair.credential.utf8)
        var marker = query(revokeOnly: true)
        marker[kSecAttrAccessible as String] = kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly
        marker[kSecValueData as String] = Data(pair.revocation.utf8)
        remove()
        guard SecItemAdd(secret as CFDictionary, nil) == errSecSuccess,
              SecItemAdd(marker as CFDictionary, nil) == errSecSuccess else {
            remove()
            return false
        }
        return true
    }

    func read(context: LAContext? = nil) -> (OSStatus, String?) {
        var lookup = query(revokeOnly: context == nil)
        if let context { lookup[kSecUseAuthenticationContext as String] = context }
        lookup[kSecReturnData as String] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(lookup as CFDictionary, &item)
        return (status, (item as? Data).flatMap { String(data: $0, encoding: .utf8) })
    }
}

struct BiometricAPI {
    struct Pair: Decodable {
        let credential: String
        let revocation: String
    }
    enum Action {
        case register(password: String, session: String)
        case login(String)
        case revoke(String)
    }
    let origin: ServerOrigin

    func request(_ action: Action) throws -> URLRequest {
        guard origin.isSecure else { throw URLError(.secureConnectionFailed) }
        let route: String, body: [String: String]
        switch action {
        case .register(let password, _): route = "register"; body = ["token": password]
        case .login(let credential): route = "login"; body = ["credential": credential]
        case .revoke(let revocation): route = "revoke"; body = ["revocation": revocation]
        }
        var request = URLRequest(url: origin.url(path: "/api/auth/biometric/" + route))
        request.httpMethod = "POST"
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(origin.description, forHTTPHeaderField: "Origin")
        if case .register(_, let session) = action {
            request.setValue("\(SessionVault.cookieName)=\(session)", forHTTPHeaderField: "Cookie")
        }
        request.httpBody = try JSONEncoder().encode(body)
        return request
    }

    func send(_ action: Action) async throws -> (Data, HTTPURLResponse) {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForResource = 12
        let session = URLSession(configuration: config, delegate: MacVoiceSource.NoRedirect(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (bytes, response) = try await session.bytes(for: request(action))
        guard let http = response as? HTTPURLResponse, let url = http.url, origin.matches(url)
        else { throw URLError(.badServerResponse) }
        var body = Data()
        for try await byte in bytes {
            guard body.count < 16384 else { throw URLError(.dataLengthExceedsMaximum) }
            body.append(byte)
        }
        return (body, http)
    }

    func cookie(_ response: HTTPURLResponse) -> HTTPCookie? {
        guard response.statusCode == 200, let url = response.url, origin.isSecure, origin.matches(url),
              let header = response.value(forHTTPHeaderField: "Set-Cookie") else { return nil }
        return HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": header], for: url).first {
            $0.isSecure && $0.isHTTPOnly && $0.path == "/" && !$0.value.isEmpty && origin.webSession(in: [$0]) != nil
        }
    }
}

@MainActor
final class BiometricLogin: NSObject, WKScriptMessageHandlerWithReply {
    private let server: Server
    private let paired: (WKWebView) -> Bool
    private let keys: BiometricKeychain
    private let api: BiometricAPI
    private var attempt: Task<Void, Never>?
    private var loginURL: URL?
    private var prompt: LAContext?
    private weak var consentAlert: UIAlertController?
    private var consent: CheckedContinuation<Bool, Never>?

    private func resolveConsent(_ accepted: Bool) {
        consent?.resume(returning: accepted)
        consent = nil
        consentAlert = nil
    }

    func locationChanged(to url: URL?) {
        if loginURL != url { cancel() }
    }

    func cancel() {
        attempt?.cancel()
        prompt?.invalidate()
        consentAlert?.dismiss(animated: false)
        resolveConsent(false)
    }

    init(server: Server, paired: @escaping (WKWebView) -> Bool) {
        self.server = server
        self.paired = paired
        keys = BiometricKeychain(server: server)
        api = BiometricAPI(origin: server.origin)
    }

    static func enabled(_ server: Server) -> Bool {
        BiometricKeychain(server: server).read().1 != nil
    }

    static func disable(_ server: Server) {
        let keys = BiometricKeychain(server: server)
        let revocation = keys.read().1
        keys.remove()
        if let revocation {
            Task { _ = try? await BiometricAPI(origin: server.origin).send(.revoke(revocation)) }
        }
    }

    private func active(_ page: WKWebView) -> Bool {
        let model = AppModel.shared
        return !Task.isCancelled && !AppLock.shared.locked && paired(page) && page.url.map(server.origin.matches) == true &&
            page.url?.path == "/login" && (loginURL == nil || page.url == loginURL) &&
            model.selected?.id == server.id && !model.showingServers && !model.showingAddServer &&
            page.window?.isKeyWindow == true && page.window?.windowScene?.activationState == .foregroundActive &&
            page.window?.rootViewController?.presentedViewController == nil
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        let frame = message.frameInfo, source = frame.securityOrigin
        guard attempt == nil, server.origin.isSecure,
              server.origin.allowsBridge(mainFrame: frame.isMainFrame, scheme: source.protocol,
                                         host: source.host, port: source.port),
              let page = message.webView, paired(page), page.url?.path == "/login", page.url.map(server.origin.matches) == true
        else { replyHandler("", nil); return }
        let context = LAContext()
        context.localizedFallbackTitle = ""
        guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
        else { replyHandler("", nil); return }
        let method = context.biometryType == .faceID ? "Face ID" : "Touch ID"
        // The sign-in form can mount behind the app lock or before the
        // scene becomes active. Offer a retry there without starting a prompt.
        let labelOnly = message.body as? Bool == true
        guard !labelOnly, active(page) else {
            replyHandler((labelOnly || message.body is NSNull) && Self.enabled(server) ? method : "", nil)
            return
        }
        loginURL = page.url
        prompt = context
        attempt = Task {
            defer { attempt = nil; prompt = nil; loginURL = nil; context.invalidate() }
            if message.body is NSNull, let marker = keys.read().1 {
                let result = await login(page, context: context, marker: marker, method: method)
                replyHandler(result, nil)
            } else {
                if let password = message.body as? String, !password.isEmpty, !Self.enabled(server) {
                    await offer(page, password: password, method: method, context: context)
                }
                replyHandler("", nil)
            }
        }
    }

    private func verify(_ context: LAContext) async -> Bool {
        let reason = tr("Sign in to {server}", ["server": server.origin.hostAndPort])
        guard (try? await context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics,
                                                  localizedReason: reason)) == true else { return false }
        // LocalAuthentication may finish just before UIKit reactivates the scene.
        if UIApplication.shared.applicationState == .inactive {
            for _ in 0..<20 {
                try? await Task.sleep(for: .milliseconds(50))
                if UIApplication.shared.applicationState != .inactive { break }
            }
        }
        return UIApplication.shared.applicationState == .active
    }

    private func login(_ page: WKWebView, context: LAContext, marker: String, method: String) async -> String {
        guard await verify(context), active(page), keys.read().1 == marker else { return method }
        context.interactionNotAllowed = true
        let (status, credential) = keys.read(context: context)
        if status == errSecItemNotFound { Self.disable(server); return "" }
        guard let credential, let (_, response) = try? await api.send(.login(credential)),
              active(page), keys.read().1 == marker else { return method }
        if response.statusCode == 401 { Self.disable(server); return "" }
        guard let cookie = api.cookie(response) else { return method }
        await page.configuration.websiteDataStore.httpCookieStore.setCookie(cookie)
        return "authenticated"
    }

    private func offer(_ page: WKWebView, password: String, method: String, context: LAContext) async {
        let cookies = await page.configuration.websiteDataStore.httpCookieStore.allCookies()
        guard let session = server.origin.webSession(in: cookies), active(page),
              let presenter = page.window?.rootViewController else { return }
        let title = tr("Use {method} for future sign-ins?", ["method": method])
        let detail = tr("Only on this device for {server}. Your password won’t be saved.",
                        ["server": server.origin.hostAndPort])
        let accepted: Bool = await withCheckedContinuation { reply in
            let alert = UIAlertController(title: title, message: detail, preferredStyle: .alert)
            consent = reply
            consentAlert = alert
            alert.addAction(UIAlertAction(title: tr("Cancel"), style: .cancel) { [weak self] _ in self?.resolveConsent(false) })
            alert.addAction(UIAlertAction(title: tr("Turn On"), style: .default) { [weak self] _ in self?.resolveConsent(true) })
            presenter.present(alert, animated: true)
        }
        guard accepted, !Task.isCancelled, await verify(context), active(page) else { return }
        if let (data, response) = try? await api.send(.register(password: password, session: session.value)),
           response.statusCode == 200, let pair = try? JSONDecoder().decode(BiometricAPI.Pair.self, from: data) {
            if active(page), keys.save(pair) { return }
            _ = try? await api.send(.revoke(pair.revocation))
        }
        if active(page) {
            let alert = UIAlertController(title: tr("Couldn’t enable {method}", ["method": method]),
                                          message: tr("Use your password next time."), preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: tr("OK"), style: .default))
            presenter.present(alert, animated: true)
        }
    }
}
