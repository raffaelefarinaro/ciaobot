import Foundation

/// A feed refresh for an older reply may finish after a follow-up starts.
struct ReviewCandidate {
    private var generation = UUID()
    private(set) var completed = false

    @discardableResult
    mutating func reset() -> UUID {
        generation = UUID()
        completed = false
        return generation
    }

    mutating func confirm(_ reply: UUID?, needsInput: Bool?) -> Bool {
        guard reply == generation, needsInput == false else { return false }
        completed = true
        return true
    }
}

/// Local usage only. StoreKit decides whether a request actually appears.
struct ReviewPrompt {
    private let defaults: UserDefaults
    private static let minimumDays = 3
    private static let cooldown: TimeInterval = 180 * 24 * 60 * 60

    init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    func recordReply(at now: Date = Date(), calendar: Calendar = .current) {
        if let previous = defaults.object(forKey: "review.lastReply") as? Date,
           calendar.isDate(previous, inSameDayAs: now) { return }
        defaults.set(now, forKey: "review.lastReply")
        defaults.set(min(Self.minimumDays, defaults.integer(forKey: "review.days") + 1), forKey: "review.days")
    }

    func eligible(version: String, at now: Date = Date()) -> Bool {
        guard !version.isEmpty, defaults.integer(forKey: "review.days") >= Self.minimumDays,
              defaults.string(forKey: "review.version") != version else { return false }
        if let previous = defaults.object(forKey: "review.lastRequest") as? Date,
           now.timeIntervalSince(previous) < Self.cooldown { return false }
        return true
    }

    func takeRequest(version: String, at now: Date = Date()) -> Bool {
        guard eligible(version: version, at: now) else { return false }
        defaults.set(version, forKey: "review.version")
        defaults.set(now, forKey: "review.lastRequest")
        defaults.set(0, forKey: "review.days")
        return true
    }
}
