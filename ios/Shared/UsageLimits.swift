import Foundation

/// `GET /api/openusage/limits`: what is left in the OpenUsage accounts chosen
/// for a workspace. Every rule about what may still be shown takes the moment
/// the widget draws, because WidgetKit can keep a timeline long after its refresh.
struct UsageLimits: Decodable, Equatable {
    static let kind = "CiaobotUsageRemaining"
    /// A reading the widget has held this long is marked out of date (Android agrees).
    static let freshFor: TimeInterval = 3600
    /// After this long without a refresh the widget stops showing figures.
    static let keepFor: TimeInterval = 24 * 3600
    /// More accounts than the large size can hold at any text size.
    static let maximumShown = 12

    struct Window: Decodable, Equatable {
        let remaining: Double
        let resetsAt: Date?

        init(remaining: Double, resetsAt: Date?) {
            self.remaining = remaining
            self.resetsAt = resetsAt
        }

        private enum Keys: String, CodingKey { case remaining, resets_at }
        init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: Keys.self)
            remaining = try values.decode(Double.self, forKey: .remaining)
            guard (0...100).contains(remaining) else { throw CiaoClientError.invalidResponse }
            resetsAt = try values.decodeIfPresent(String.self, forKey: .resets_at).flatMap(UsageLimits.date)
        }

        var isLow: Bool { remaining <= 10 }
    }

    /// A window at one moment. A reading ends when its window resets.
    enum Reading: Equatable {
        case notReported, passed, current(Window)

        var window: Window? {
            if case .current(let window) = self { return window }
            return nil
        }
    }

    struct Account: Decodable, Equatable, Identifiable {
        let key: String
        let label: String
        let session: Window?
        let weekly: Window?
        let fetchedAt: Date
        let stale: Bool
        var id: String { key }

        init(key: String, label: String, session: Window?, weekly: Window?, fetchedAt: Date, stale: Bool = false) {
            self.key = key
            self.label = label
            self.session = session
            self.weekly = weekly
            self.fetchedAt = fetchedAt
            self.stale = stale
        }

        private enum Keys: String, CodingKey { case key, label, session, weekly, fetched_at, stale }
        init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: Keys.self)
            key = try values.decode(String.self, forKey: .key)
            label = NativeDisplayText.sanitize(try values.decode(String.self, forKey: .label), limit: 40, fallback: "—")
            session = try values.decodeIfPresent(Window.self, forKey: .session)
            weekly = try values.decodeIfPresent(Window.self, forKey: .weekly)
            stale = try values.decode(Bool.self, forKey: .stale)
            guard let date = UsageLimits.date(try values.decode(String.self, forKey: .fetched_at)) else {
                throw CiaoClientError.invalidResponse
            }
            fetchedAt = date
        }

        func reading(_ window: Window?, at date: Date) -> Reading {
            guard let window else { return .notReported }
            if let reset = window.resetsAt, reset <= date { return .passed }
            return .current(window)
        }

        func isOutOfDate(at date: Date, loaded: Date) -> Bool {
            stale || date.timeIntervalSince(loaded) >= UsageLimits.freshFor
                || [session, weekly].contains { reading($0, at: date) == .passed }
        }
    }

    let accounts: [Account]
    let selected: [String]?

    /// The chosen accounts, in the server's order.
    var visible: [Account] { accounts.filter { selected?.contains($0.key) == true } }

    /// The first `count` accounts and how many that leaves out.
    static func page(_ accounts: [Account], fitting count: Int) -> (shown: [Account], more: Int) {
        let shown = Array(accounts.prefix(max(0, count)))
        return (shown, accounts.count - shown.count)
    }

    /// The moments the picture changes without a refresh: a window resets, the
    /// reading becomes old and then ages.
    func changes(from loaded: Date) -> [Date] {
        let resets = visible.prefix(Self.maximumShown).flatMap { [$0.session?.resetsAt, $0.weekly?.resetsAt] }.compactMap { $0 }
        let ages = [15, 30, 45].map { loaded.addingTimeInterval($0 * 60) } + (1..<24).map { loaded.addingTimeInterval(Double($0) * 3600) }
        let end = loaded.addingTimeInterval(Self.keepFor)
        return Set(resets + ages).filter { $0 > loaded && $0 < end }.sorted()
    }

    static func query(_ workspace: String) -> [URLQueryItem] { [.init(name: "workspace", value: workspace)] }

    /// The engine sends 0 to 9 fractional digits, which `ISO8601DateFormatter`
    /// reads only as none or three.
    static func date(_ text: String) -> Date? {
        var whole = text
        var fraction = 0.0
        if let range = text.range(of: #"\.\d{1,9}(?=Z$|[+-]\d\d:\d\d$)"#, options: .regularExpression) {
            fraction = Double("0" + text[range]) ?? 0
            whole.removeSubrange(range)
        }
        return ISO8601DateFormatter().date(from: whole)?.addingTimeInterval(fraction)
    }

    /// The gallery placeholder and the app's Debug preview.
    static func example(now: Date = Date()) -> UsageLimits {
        func window(_ remaining: Double, _ hours: Double) -> Window {
            Window(remaining: remaining, resetsAt: now.addingTimeInterval(hours * 3600))
        }
        let accounts = [
            Account(key: "a", label: "Claude", session: window(72, 3), weekly: window(41, 80), fetchedAt: now),
            Account(key: "b", label: "Codex", session: window(88, 4), weekly: window(63, 120), fetchedAt: now),
            Account(key: "c", label: "Ollama", session: window(95, 2), weekly: nil, fetchedAt: now),
        ]
        return UsageLimits(accounts: accounts, selected: accounts.map(\.key))
    }
}

/// What the widget says instead of figures.
enum UsageLimitsMessage: Equatable {
    case noServer, signedOut, notConnected, unavailable, noneSelected, noReadings

    init(_ error: Error) {
        switch error {
        case CiaoClientError.signedOut: self = .signedOut
        case CiaoClientError.server(409, _): self = .notConnected
        default: self = .unavailable
        }
    }

    /// Nil when there are accounts to show. The order is the web card's.
    init?(_ limits: UsageLimits) {
        if limits.accounts.isEmpty { self = .noReadings }
        else if limits.visible.isEmpty { self = .noneSelected }
        else { return nil }
    }

    var text: String {
        switch self {
        case .noServer: return tr("Add a server")
        case .signedOut: return tr("Sign in to see usage")
        case .notConnected: return tr("Turn on usage in Ciaobot settings")
        case .unavailable: return tr("Usage unavailable")
        case .noneSelected: return tr("Choose accounts in Settings")
        case .noReadings: return tr("No readings yet")
        }
    }

    /// The tap lands on the setting that fixes it.
    var opensSettings: Bool { self == .notConnected || self == .noneSelected }
}
