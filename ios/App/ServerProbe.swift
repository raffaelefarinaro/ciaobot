import Foundation

/// Confirms an address answers as a Ciaobot engine before it is saved, using
/// the one status route every engine serves without a session.
enum ServerProbe {
    enum Result { case ok, failure(String) }

    static func check(_ origin: ServerOrigin) async -> Result {
        var request = URLRequest(url: origin.url(path: "/api/startup-status"), timeoutInterval: 10)
        request.httpShouldHandleCookies = false
        do {
            let (data, response) = try await URLSession(configuration: .ephemeral).data(for: request)
            guard let http = response as? HTTPURLResponse, http.statusCode == 200,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  json["phases"] != nil || json["overall_ready"] != nil else {
                return .failure("\(origin.host) answered, but it isn't a Ciaobot server.")
            }
            return .ok
        } catch let error as URLError {
            switch error.code {
            case .serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateHasUnknownRoot:
                return .failure("\(origin.host) has a certificate this phone doesn't trust.")
            case .appTransportSecurityRequiresSecureConnection:
                return .failure("iOS only allows plain HTTP to local network addresses. Use the HTTPS address.")
            case .notConnectedToInternet, .cannotFindHost, .cannotConnectToHost, .timedOut:
                return .failure("Can't reach \(origin.host). Check that this phone is on the same network or Tailscale is connected.")
            default:
                return .failure(error.localizedDescription)
            }
        } catch {
            return .failure(error.localizedDescription)
        }
    }

    /// Whether Ciaobot itself answers, not just the path to the computer.
    /// Through Tailscale the computer can be reachable while Ciaobot is off
    /// (an empty 502), and a cached page shell can still "load", so a finished
    /// navigation alone doesn't prove the server is up.
    static func isUp(_ origin: ServerOrigin) async -> Bool {
        if case .ok = await check(origin) { return true }
        return false
    }

    static func downReason(_ origin: ServerOrigin) -> String {
        "Ciaobot isn't answering on \(origin.hostAndPort). Make sure it's open on that computer, then try again."
    }
}
