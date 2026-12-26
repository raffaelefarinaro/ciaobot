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
                return .failure(tr("{server} answered, but it isn't a Ciaobot server.", ["server": origin.host]))
            }
            return .ok
        } catch let error as URLError {
            switch error.code {
            case .serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateHasUnknownRoot:
                return .failure(tr("{server} has a certificate this phone doesn't trust.", ["server": origin.host]))
            case .appTransportSecurityRequiresSecureConnection:
                return .failure(tr("iOS only allows plain HTTP to local network addresses. Use the HTTPS address."))
            case .notConnectedToInternet, .cannotFindHost, .cannotConnectToHost, .timedOut:
                return .failure(tr("Can't reach {server}. Check that this phone is on the same network or Tailscale is connected.", ["server": origin.host]))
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
}

/// Why a server's page isn't showing. Kept as the reason, not its words, so
/// the connecting screen follows a later change of language.
enum PageFailure: Equatable {
    case notAnswering(ServerOrigin)
    case offline
    case insecure
    case unreachable(ServerOrigin)
    case untrusted
    case other(String)

    var message: String {
        switch self {
        case .notAnswering(let origin):
            return tr("Ciaobot isn't answering on {server}. Make sure it's open on that computer, then try again.", ["server": origin.hostAndPort])
        case .offline: return tr("This phone is offline.")
        case .insecure:
            return tr("iOS only allows plain HTTP to addresses on your local network. Use the HTTPS (Tailscale) address.")
        case .unreachable(let origin):
            return origin.isSecure ? tr("Make sure Tailscale is on and the computer is awake.")
                : tr("Make sure this phone is on the same network as the computer.")
        case .untrusted: return tr("Its certificate isn't trusted by this phone.")
        case .other(let message): return message
        }
    }
}
