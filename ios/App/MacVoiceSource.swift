import Foundation

/// The paired Mac supplies files only. The app owns the catalog and verifies
/// each file before publishing it to either local speech engine.
struct MacVoiceSource: Sendable {
    static let fluid = "fluid-speech-pro"
    let server: Server

    final class NoRedirect: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask,
                        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                        completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }

    func request(model: String? = nil, index: Int? = nil) throws -> URLRequest {
        guard server.origin.isSecure else { throw URLError(.secureConnectionFailed) }
        var path = "/api/voice-models"
        if let model, let index, index >= 0,
           model == Self.fluid || VoiceModel.catalog.contains(where: { $0.id == model && model != VoiceModel.bundled }) {
            path += "/\(model)/files/\(index)"
        } else if model != nil || index != nil { throw URLError(.badURL) }
        guard let cookie = SessionVault.cookieHeader(serverID: server.id) else {
            throw URLError(.userAuthenticationRequired)
        }
        var request = URLRequest(url: server.origin.url(path: path), cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpShouldHandleCookies = false
        request.setValue(cookie, forHTTPHeaderField: "Cookie")
        request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        return request
    }

    func available() async throws -> Set<String> {
        struct Inventory: Decodable { let models: Set<String> }
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForResource = 12
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        let session = URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (bytes, response) = try await session.bytes(for: request())
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        var body = Data()
        for try await byte in bytes {
            guard body.count < 16384 else { throw URLError(.dataLengthExceedsMaximum) }
            body.append(byte)
        }
        return try JSONDecoder().decode(Inventory.self, from: body).models
    }

    func download(model: String, index: Int, size: Int64, to target: URL,
                  progress: @escaping @Sendable (Int64) -> Void) async throws {
        try await FluidSpeechAssets.retrying {
            try await FluidSpeechAssets.receive(request(model: model, index: index), size: size,
                                                target: target, report: progress)
        }
    }
}
