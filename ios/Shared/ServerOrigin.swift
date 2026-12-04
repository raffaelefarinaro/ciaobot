import Foundation

/// A canonical server origin: scheme, host and port only. Anything else in a
/// scanned or typed address (a path, a query, credentials) is refused or
/// dropped, so a saved server can never point at a page inside a site.
struct ServerOrigin: Hashable, Codable, CustomStringConvertible {
    let scheme: String
    let host: String
    let port: Int?

    init?(_ raw: String) {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text.count <= 2048 else { return nil }
        if !text.contains("://") { text = "https://" + text }
        guard let components = URLComponents(string: text),
              let scheme = components.scheme?.lowercased(), scheme == "https" || scheme == "http",
              let host = components.host?.lowercased(), !host.isEmpty,
              components.user == nil, components.password == nil else { return nil }
        if let port = components.port, !(1...65535).contains(port) { return nil }
        self.scheme = scheme
        self.host = host
        let defaultPort = scheme == "https" ? 443 : 80
        self.port = components.port == defaultPort ? nil : components.port
    }

    var isSecure: Bool { scheme == "https" }

    var description: String {
        let displayHost = host.contains(":") ? "[\(host)]" : host
        return port.map { "\(scheme)://\(displayHost):\($0)" } ?? "\(scheme)://\(displayHost)"
    }

    var url: URL { URL(string: description)! }

    /// The address without its scheme, for compact display.
    var hostAndPort: String { String(description.dropFirst(scheme.count + 3)) }

    /// The name people recognise: the first label of a Tailscale or Bonjour
    /// name, the address otherwise.
    var defaultLabel: String {
        let trimmed = host.hasSuffix(".ts.net") || host.hasSuffix(".local")
            ? String(host.split(separator: ".").first ?? Substring(host)) : host
        return port.map { "\(trimmed):\($0)" } ?? trimmed
    }

    func url(path: String, query: [URLQueryItem] = []) -> URL {
        var components = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        components.percentEncodedPath = path
        components.queryItems = query.isEmpty ? nil : query
        return components.url!
    }

    func webSocketURL(path: String) -> URL {
        var components = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        components.scheme = isSecure ? "wss" : "ws"
        components.percentEncodedPath = path
        return components.url!
    }

    func matches(_ url: URL) -> Bool {
        guard let other = url.host.flatMap({ _ in ServerOrigin(url.absoluteString) }) else { return false }
        return other == self
    }
}

/// What a scanned QR code can carry. Settings → Access & devices encodes the
/// bare server address; anything else in the code is ignored.
enum PairingCode {
    static func origin(from payload: String) -> ServerOrigin? {
        guard let origin = ServerOrigin(payload) else { return nil }
        // A QR from Settings always names a scheme. Refuse a bare word
        // (a product barcode, a Wi-Fi code) that only parses because a scheme
        // was assumed.
        guard payload.lowercased().hasPrefix("http://") || payload.lowercased().hasPrefix("https://") else { return nil }
        return origin
    }
}
