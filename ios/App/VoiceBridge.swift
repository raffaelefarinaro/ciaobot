import AVFoundation
import Accelerate
import NaturalLanguage
import Speech
import WebKit

enum PhononPlayback {
    enum Result { case finish, fallback, cancelled }

    static func languageCode(_ tag: String) -> String {
        let code = String(tag.lowercased().prefix { $0 != "-" && $0 != "_" })
        return code == "nb" ? "no" : code
    }

    @MainActor
    static func stream(_ parts: [String], directory: URL?, code: String, voice: String?,
                       render: (String, URL?, String, String?, @escaping @MainActor (AVAudioPCMBuffer) -> Void) async throws -> Void = PhononSpeech.render,
                       receive: @escaping @MainActor (Int, AVAudioPCMBuffer) -> Void) async -> Result {
        if Task.isCancelled { return .cancelled }
        if let directory {
            let result = await stream(parts, render: { part, send in
                try await render(part, directory, code, voice, send)
            }, receive: receive)
            if result != .fallback { return result }
        }
        // Toby can only replace failed English synthesis before the first buffer.
        guard code == "en" else { return .fallback }
        return await stream(parts, render: { part, send in
            try await render(part, nil, code, nil, send)
        }, receive: receive)
    }

    static func rate(_ speed: Float) -> Float {
        return min(2, max(0.5, speed))
    }

    @MainActor
    static func stream(
        _ parts: [String],
        render: (String, @escaping @MainActor (AVAudioPCMBuffer) -> Void) async throws -> Void,
        receive: @escaping @MainActor (Int, AVAudioPCMBuffer) -> Void
    ) async -> Result {
        var started = false
        do {
            for (index, part) in parts.enumerated() {
                try Task.checkCancellation()
                var active = true
                defer { active = false }
                try await render(part) { buffer in
                    guard active, !Task.isCancelled, buffer.frameLength > 0 else { return }
                    started = true
                    receive(index, buffer)
                }
            }
        } catch {
            // After any audio, drain the queue rather than repeating the answer.
        }
        if Task.isCancelled { return .cancelled }
        return started ? .finish : .fallback
    }
}

/// A microphone start needs a trusted gesture or foreground AppIntent. Only a real transcript can
/// authorize a manual follow-up; playback alone never grants capture.
struct VoiceActivation {
    private var gestureAt: Date?
    private(set) var homeVoiceAt: Date?
    private var quickAction: (url: URL, continuous: Bool, fromHome: Bool)?
    var pendingHomeVoice: Bool { homeVoiceAt != nil || quickAction?.fromHome == true }
    private enum Preparation { case none, ordinary, widget }
    private var preparation = Preparation.none
    private var manualCapture = false
    private var manualTurn: Date?
    /// A manual turn's answer can take a long task to arrive.
    private static let manualTurnInterval: TimeInterval = 1800
    private static let gestureInterval: TimeInterval = 1

    mutating func record(now: Date = Date(), homeVoice: Bool = false) {
        quickAction = nil
        homeVoiceAt = homeVoice ? now : nil
        gestureAt = homeVoice ? nil : now
    }

    mutating func record(_ action: QuickAction, at url: URL, now: Date = Date(), fromHome: Bool = false) {
        clear()
        guard action != .chat else { return }
        quickAction = (url, action == .dictate, fromHome)
        gestureAt = now
    }

    mutating func consume(at url: URL? = nil, continuous: Bool = false,
                          manual: Bool = false, now: Date = Date()) -> Bool {
        let intent = quickAction
        homeVoiceAt = nil
        let gesture = gestureAt.map { (0...Self.gestureInterval).contains(now.timeIntervalSince($0)) } ?? false
        gestureAt = nil
        quickAction = nil
        if let intent, intent.url != url || intent.continuous != continuous { return false }
        guard gesture || (manual && canListenAgain(now: now)) else { return false }
        endConversation()
        manualCapture = manual
        preparation = intent == nil ? .ordinary : .widget
        return true
    }

    func canStartCapture(foreground: Bool) -> Bool {
        preparation == .ordinary || (preparation == .widget && foreground)
    }

    mutating func captureStarted() { preparation = .none }

    @discardableResult
    mutating func interruptPreparation() -> Bool {
        guard homeVoiceAt != nil || quickAction != nil || preparation == .widget else { return false }
        clear()
        return true
    }

    mutating func endConversation() {
        manualCapture = false
        manualTurn = nil
    }

    mutating func completed(_ type: String?, text: String? = nil, now: Date = Date()) {
        guard type == "final" else { return }
        // One more manual recording may follow the answer to these words.
        manualTurn = manualCapture && text?.isEmpty == false ? now : nil
        manualCapture = false
        preparation = .none
    }

    func canListenAgain(now: Date = Date()) -> Bool {
        guard let manualTurn else { return false }
        return (0...Self.manualTurnInterval).contains(now.timeIntervalSince(manualTurn))
    }

    mutating func interrupt(_ op: String) {
        // Skipping an answer keeps the turn; dropping a recording ends it.
        if op == "cancel" { manualTurn = nil }
    }

    mutating func clear() {
        homeVoiceAt = nil
        quickAction = nil
        gestureAt = nil
        preparation = .none
        endConversation()
    }
}

enum VoiceRecognition {
    case fluid(FluidSpeech.Decoder)
    case analyzer(LiveSpeechAnalyzer)
    case legacy(SFSpeechRecognizer)

    enum Failure: LocalizedError {
        case microphone, speech, unavailable(String)

        var errorDescription: String? {
            switch self {
            case .microphone: return tr("Allow microphone access in Settings.")
            case .speech: return tr("Allow speech recognition in Settings.")
            case .unavailable(let language):
                return tr("On-device speech recognition is unavailable for {language}. Choose a supported language installed on this device.", ["language": language])
            }
        }
    }

    static var usesAnalyzer: Bool {
        if #available(iOS 26, *) { return true }
        return false
    }

    private static let fluidPreparationLimit: Duration = .seconds(2)

    // A task group would still wait for an uncooperative Core ML load on exit.
    // Only this turn's waiter is cancelled; the shared weights can finish warming.
    @MainActor
    private static func boundedDecoder(
        _ decoder: @escaping @MainActor () async throws -> FluidSpeech.Decoder?,
        waitForDeadline: @escaping @Sendable () async throws -> Void
    ) async throws -> FluidSpeech.Decoder? {
        let (results, reply) = AsyncThrowingStream<FluidSpeech.Decoder, Error>.makeStream()
        let preparation = Task {
            guard !Task.isCancelled else { return }
            let decode = try? await decoder()
            if Task.isCancelled {
                reply.finish(throwing: CancellationError())
                return
            }
            if let decode { reply.yield(decode) }
            reply.finish()
        }
        let timer = Task {
            do { try await waitForDeadline() } catch { return }
            reply.finish()
        }
        defer {
            preparation.cancel()
            timer.cancel()
        }
        var iterator = results.makeAsyncIterator()
        return try await iterator.next()
    }

    @MainActor
    static func prepare(
        locale: Locale, modern: Bool = usesAnalyzer,
        dictationLanguage: String? = nil,
        decoder: @escaping @MainActor () async throws -> FluidSpeech.Decoder? = FluidSpeech.decoder,
        waitForFluidDeadline: @escaping @Sendable () async throws -> Void = {
            try await Task.sleep(for: fluidPreparationLimit)
        },
        microphone: () async -> Bool = { await AVAudioApplication.requestRecordPermission() },
        speech: () async -> Bool = {
            await withCheckedContinuation { continuation in
                SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0 == .authorized) }
            }
        },
        start: @MainActor (Locale, @escaping @MainActor (LiveSpeechAnalyzer.Event) -> Void) async -> LiveSpeechAnalyzer? = LiveSpeechAnalyzer.start,
        result: @escaping @MainActor (LiveSpeechAnalyzer.Event) -> Void
    ) async throws -> VoiceRecognition {
        try Task.checkCancellation()
        guard await microphone() else { throw Failure.microphone }
        try Task.checkCancellation()
        if let dictationLanguage, FluidSpeech.supports(dictationLanguage) {
            let decode = try await boundedDecoder(decoder, waitForDeadline: waitForFluidDeadline)
            try Task.checkCancellation()
            if let decode { return .fluid(decode) }
        }
        if modern {
            guard let live = await start(locale, result) else { throw Failure.unavailable(locale.identifier) }
            return .analyzer(live)
        }
        guard await speech() else { throw Failure.speech }
        try Task.checkCancellation()
        guard let recognizer = SFSpeechRecognizer(locale: locale), recognizer.supportsOnDeviceRecognition
        else { throw Failure.unavailable(locale.identifier) }
        return .legacy(recognizer)
    }
}

enum DictationPhase {
    typealias Instant = ContinuousClock.Instant
    case authorizing
    case continuous
    case finalizing(until: Instant)

    var deadline: Instant? {
        switch self {
        case .authorizing, .continuous: return nil
        case .finalizing(let until): return until
        }
    }

    enum FinishAction { case completeEmpty, endAudio, waitForResult }

    mutating func finish(at now: Instant) -> FinishAction {
        switch self {
        case .authorizing: return .completeEmpty
        case .continuous:
            self = .finalizing(until: now + .seconds(8))
            return .endAudio
        case .finalizing: return .waitForResult
        }
    }
}

/// Segment timestamps restart at zero on each new Apple recognition task.
struct DictationWords {
    enum Action: Equatable { case rearm(String), finish(String), failure }
    private var committed = ""
    private var current = VoiceTranscript()
    private(set) var text = ""

    mutating func update(_ hypothesis: VoiceTranscript.Hypothesis, text override: String? = nil) -> String {
        let phrase = current.update(hypothesis, text: override)
        text = [committed, phrase].filter { !$0.isEmpty }.joined(separator: " ")
        return text
    }

    mutating func terminal(final: Bool, phase: DictationPhase?, at now: ContinuousClock.Instant,
                           noSpeech: Bool = false) -> Action {
        let canRearm: Bool
        switch phase {
        case .continuous:
            guard final || (noSpeech && text == committed) else { return .failure }
            canRearm = true
        case .finalizing where !final:
            // A failed replacement task may have appended an unconfirmed suffix.
            // Only a silent task with the preceding final intact is complete.
            return noSpeech && !committed.isEmpty && text == committed ? .finish(committed) : .failure
        default: canRearm = false
        }
        if canRearm {
            committed = text
            current = VoiceTranscript()
            return .rearm(text)
        }
        // A silent replacement task can return "no speech" after endAudio.
        return final || !committed.isEmpty ? .finish(text) : .failure
    }
}

/// Keep the tap live across task boundaries. A final can arrive *after* the
/// next word has started; replay recent whole buffers beyond its last segment.
final class DictationInput {
    private let lock = NSLock()
    private var send: (AVAudioPCMBuffer) -> Void
    private var elapsed = 0.0
    private var tail: [(start: Double, buffer: AVAudioPCMBuffer)] = []

    private let keepTail: Bool

    init(keepTail: Bool = true, send: @escaping (AVAudioPCMBuffer) -> Void) {
        self.send = send
        self.keepTail = keepTail
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        lock.withLock {
            send(buffer)
            guard keepTail else { return }
            if let copy = buffer.copy() as? AVAudioPCMBuffer {
                tail.append((elapsed, copy))
            }
            elapsed += Double(buffer.frameLength) / buffer.format.sampleRate
            tail.removeAll { $0.start < elapsed - 0.8 }
        }
    }

    func replace(after end: Double?, send: @escaping (AVAudioPCMBuffer) -> Void) {
        lock.withLock {
            self.send = send
            elapsed = 0
            if let end, end > 0 {
                for (start, buffer) in tail where start >= end {
                    send(buffer)
                    elapsed += Double(buffer.frameLength) / buffer.format.sampleRate
                }
            }
            tail.removeAll(keepingCapacity: true)
        }
    }
}

enum VoicePlayback {
    struct Chunk {
        let text: String
        let phrases: [String]?
    }

    static func remaining(_ body: [String: Any], standalone: Bool) -> [Chunk] {
        guard let texts = body["remaining"] as? [String],
              texts.allSatisfy({ !$0.isEmpty && $0.utf16.count <= 2000 }) else { return [] }
        let markers = standalone ? body["remainingPhrases"] as? [[String]] : nil
        return texts.enumerated().map { index, text in
            let parts = markers?.count == texts.count ? markers?[index] : nil
            return Chunk(text: text, phrases: phrases(parts, text: text))
        }
    }

    static func phrases(_ value: Any?, text: String) -> [String]? {
        guard let parts = value as? [String], !parts.isEmpty, text.utf16.count <= 2000,
              parts.count <= 1000 else { return nil }
        var remaining = text.utf16.count - (parts.count - 1)
        for part in parts {
            remaining -= part.utf16.count
            guard remaining >= 0, !part.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        }
        return parts.joined(separator: " ").utf16.elementsEqual(text.utf16) ? parts : nil
    }
}

/// A visibility notification can race a WebKit response. A late acknowledgment
/// may only remove its own prefix, never a new request's events.
struct PlaybackEvents {
    // Same-document routing also applies to completion waiting for WebKit.
    var reading: UUID?
    typealias Event = [String: String]
    private(set) var pending = [Event]()
    private var sending: (id: UUID, count: Int)?
    private var resumed = false

    mutating func append(_ event: Event) {
        pending.append(event)
    }

    mutating func begin(resuming: Bool) -> UUID? {
        guard sending == nil else {
            if resuming { resumed = true }
            return nil
        }
        guard !pending.isEmpty else { return nil }
        resumed = false
        let id = UUID()
        sending = (id, pending.count)
        return id
    }

    mutating func finish(_ id: UUID, accepted: Bool) -> Bool {
        guard let sending, sending.id == id else { return false }
        self.sending = nil
        if accepted { pending.removeFirst(sending.count) }
        return !pending.isEmpty && (accepted || resumed)
    }
}

/// Synthesis can be many phrases ahead. A boundary becomes audible when all
/// preceding buffers have played, or immediately on starting an empty queue.
struct PlaybackQueue {
    var paused = false
    private var scheduled = 0
    private var drained = 0
    private var lastPhrase: Int?
    private var boundaries: [Int: Int] = [:]
    var isEmpty: Bool { drained == scheduled }

    mutating func schedule(phrase: Int?) -> Int? {
        defer { scheduled += 1 }
        guard let phrase, phrase != lastPhrase else { return nil }
        lastPhrase = phrase
        if isEmpty && !paused { return phrase }
        boundaries[scheduled] = phrase
        return nil
    }

    mutating func played() -> Int? {
        // A completion dispatched before pause can arrive after it.
        boundaries[drained] = nil
        drained += 1
        return takeBoundary()
    }

    mutating func takeBoundary() -> Int? {
        guard !paused else { return nil }
        return boundaries.removeValue(forKey: drained)
    }
}

enum VoiceMeter {
    static func level(_ buffer: AVAudioPCMBuffer) -> Float {
        guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return 0 }
        var rms: Float = 0
        vDSP_rmsqv(samples, vDSP_Stride(buffer.stride), &rms, vDSP_Length(buffer.frameLength))
        // Map -60...0 dBFS onto the display range.
        return rms > 0 ? min(1, max(0, 1 + log10(rms) / 3)) : 0
    }
}

/// A stopped take owns no audio session. Keep its result in memory across
/// suspension, and retry once if Core ML was interrupted in the background.
@MainActor
final class FluidFinalization {
    enum Output: Equatable {
        case transcript(String), failure
    }

    private(set) var work: Task<Void, Never>?
    private var retry: (() -> Void)?
    private var output: Output?
    private var interrupted = false
    private var delivering = false
    private var resumedDuringDelivery = false
    private(set) var suspended = false
    private let deliver: (Output) -> Void

    init(deliver: @escaping (Output) -> Void) { self.deliver = deliver }

    func start(input: FluidInput, decode: @escaping FluidSpeech.Decoder) {
        work = Task { [weak self] in
            do {
                try Task.checkCancellation()
                let samples = try await input.take()
                guard !Task.isCancelled else { return }
                self?.transcribe(samples, decode: decode, canRetry: true)
            } catch {
                if !Task.isCancelled { self?.finish(.failure) }
            }
        }
    }

    private func transcribe(_ samples: [Float], decode: @escaping FluidSpeech.Decoder, canRetry: Bool) {
        if suspended {
            retry = { [weak self] in self?.transcribe(samples, decode: decode, canRetry: canRetry) }
            return
        }
        interrupted = false
        work = Task { [weak self] in
            do {
                try Task.checkCancellation()
                let text = try await decode(samples)
                if !Task.isCancelled { self?.finish(.transcript(text)) }
            } catch {
                guard !Task.isCancelled, let self else { return }
                if canRetry && self.interrupted {
                    self.transcribe(samples, decode: decode, canRetry: false)
                } else { self.finish(.failure) }
            }
        }
    }

    private func finish(_ result: Output) {
        output = result
        if !suspended { resume() }
    }

    func background() {
        suspended = true
        interrupted = true
    }

    func resume() {
        suspended = false
        let restart = retry
        retry = nil
        restart?()
        guard let output else { return }
        if delivering {
            resumedDuringDelivery = true
            return
        }
        resumedDuringDelivery = false
        delivering = true
        deliver(output)
    }

    func deferred() {
        delivering = false
        if resumedDuringDelivery && !suspended { resume() }
    }

    func cancel() {
        work?.cancel()
        retry = nil
        output = nil
    }
}

/// A pooled page can outlive its time on screen. Bind each operation to both
/// its document and a native token, even if a later page reuses the same JS id.
@MainActor
final class VoiceBridge: NSObject, WKScriptMessageHandler {
    /// Page scripts cannot reach this handler: it lives in an isolated world
    /// and records only genuine taps for the main frame.
    static let intentWorldName = "CiaobotVoice"
    static let intentScript = """
    (() => {
      const send = value => window.webkit.messageHandlers.ciaoVoiceIntent.postMessage(value);
      addEventListener('click', e => {
        if (e.isTrusted) send(location.pathname === '/' && e.target.closest?.('button.voice-start')
          ? 'homeVoice' : 'activate');
      }, true);
      // Hold to talk: this button records from the press, not the click.
      addEventListener('pointerdown', e => {
        if (e.isTrusted && e.button === 0 && e.target.closest?.('button[data-voice-hold]')) send('activate');
      }, true);
      addEventListener('keydown', e => {
        if (e.isTrusted && e.code === 'KeyV' && e.ctrlKey && e.altKey &&
            !e.shiftKey && !e.metaKey && !e.repeat) send('activate');
      }, true);
      addEventListener('pagehide', () => send('hide'), true);
      document.addEventListener('visibilitychange', () => send(document.hidden ? 'hide' : 'visible'));
    })();
    """

    nonisolated static func listenLanguage(_ body: [String: Any]) -> String? {
        guard Set(body.keys).isSubset(of: ["op", "id", "language", "continuous", "manual", "autoSend"]),
              ["continuous", "manual", "autoSend"].allSatisfy({ key in
                  guard let value = body[key] else { return true }
                  guard let number = value as? NSNumber else { return false }
                  return CFGetTypeID(number) == CFBooleanGetTypeID()
              }),
              body["autoSend"] == nil || (manual(body) && body["autoSend"] as? Bool == true),
              manual(body) != (body["continuous"] as? Bool == true) else { return nil }
        return (body["language"] ?? "auto") as? String
    }

    /// A conversation turn that the person ends. Like dictation it waits for
    /// `finish` and uses the chosen model. Its words allow one more manual turn.
    nonisolated static func manual(_ body: [String: Any]) -> Bool { body["manual"] as? Bool == true }

    private let server: Server
    private weak var view: WKWebView?
    private var location: URL?
    private var id: String? { didSet { updateIdleTimer() } }
    private(set) var activation = VoiceActivation()
    var isRequestActive: Bool { id != nil }
    private var conversation = false
    private let idleOwner = UUID()
    private static var idleOwners = Set<UUID>()

    private static func holdIdleTimer(_ hold: Bool, owner: UUID) {
        let wasEmpty = idleOwners.isEmpty
        if hold { idleOwners.insert(owner) } else { idleOwners.remove(owner) }
        if wasEmpty != idleOwners.isEmpty {
            UIApplication.shared.isIdleTimerDisabled = !idleOwners.isEmpty
        }
    }

    private func updateIdleTimer() {
        Self.holdIdleTimer(!backgrounded && (conversation || (id != nil && finalization?.suspended != true)), owner: idleOwner)
    }

    func setConversation(_ active: Bool, at url: URL?) {
        if active { location = url }
        else { activation.endConversation() }
        conversation = active
        updateIdleTimer()
    }

    deinit {
        Task { @MainActor [idleOwner, reading = playbackEvents.reading] in
            VoiceBridge.holdIdleTimer(false, owner: idleOwner)
            if let reading { ListenControls.shared.clear(reading) }
        }
    }
    private var token = UUID()
    private var dictation: DictationPhase?
    private var timer: Task<Void, Never>?
    private var restoreAudioSession: (() -> Void)?
    private var engine: AVAudioEngine?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var recognition: SFSpeechRecognitionTask?
    private var speaker: AVSpeechSynthesizer?
    private var synthesis: Task<Void, Never>?
    private var player: AVAudioPlayerNode?
    private(set) var queue = PlaybackQueue()
    private var remaining: ArraySlice<VoicePlayback.Chunk> = []
    private var playbackRate: Float?
    private var playbackOutput: String?
    private var playbackStarted = false
    private var backgrounded = false
    private(set) var playbackEvents = PlaybackEvents()
    private var rendered = false
    private var language = "auto"
    private var spoken = ""
    private var transcript = DictationWords()
    private var inputStream: DictationInput?
    private var recognizer: SFSpeechRecognizer?
    private var preparing: Task<Void, Never>?
    private var analyzer: LiveSpeechAnalyzer?
    private var fluid: (input: FluidInput, decode: FluidSpeech.Decoder)?
    private var finalization: FluidFinalization?
    private var taskToken = UUID()
    private var captureToken = UUID()
    private var endpoint: VoiceEndpoint?

    init(server: Server) {
        self.server = server
        super.init()
        NotificationCenter.default.addObserver(self, selector: #selector(resumeVoice),
            name: UIScene.didActivateNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(interrupted),
            name: AVAudioSession.interruptionNotification, object: nil)
    }

    @objc private func interrupted(_ notification: Notification) {
        guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              AVAudioSession.InterruptionType(rawValue: raw) == .began else { return }
        if speaker != nil { complete("error", text: tr("Could not resume voice playback.")) }
        else if finalization == nil { stop() }
    }

    private func visible(_ page: WKWebView) -> Bool {
        let model = AppModel.shared
        return model.selected?.id == server.id && model.selected?.origin == server.origin
            && model.webViews.loadedView(for: server.id) === page
            && model.pageState[server.id] == .ready
            && !model.showingAddServer && !model.showingServers && !page.isLoading
            && page.window?.windowScene?.activationState != .background && page.window != nil
            && page.url.map(server.origin.matches) == true
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let frame = message.frameInfo
        let origin = frame.securityOrigin
        guard server.origin.allowsBridge(mainFrame: frame.isMainFrame, scheme: origin.protocol,
                                        host: origin.host, port: origin.port),
              let page = message.webView, visible(page) else { return }
        let foreground = page.window?.windowScene?.activationState == .foregroundActive
        if message.name == "ciaoVoiceIntent" {
            if message.body as? String == "visible" {
                resumeVoice()
                return
            }
            if foreground, message.body as? String == "homeVoice", page.url?.path == "/" {
                recordActivation(homeVoice: true)
            } else if foreground, message.body as? String == "activate" { activation.record() }
            else { activation.clear() }
            return
        }
        guard let body = message.body as? [String: Any] else { return }
        handle(body, from: page, foreground: foreground)
    }

    func recordActivation(now: Date = Date(), homeVoice: Bool = false) {
        activation.record(now: now, homeVoice: homeVoice)
    }

    func interruptQuickAction() {
        if activation.interruptPreparation() { stop() }
    }

    func authorize(_ action: QuickAction, on page: WKWebView, target: URL) -> Bool {
        guard visible(page), page.url == target, page.window?.isKeyWindow == true,
              page.window?.rootViewController?.presentedViewController == nil,
              page.window?.windowScene?.activationState == .foregroundActive else { return false }
        location = target
        activation.record(action, at: target)
        return true
    }

    func handle(_ body: [String: Any], from page: WKWebView, foreground: Bool) {
        guard let op = body["op"] as? String, op == "listen" || body["autoSend"] == nil else { return }
        if op == "conversation" {
            guard let active = body["active"] as? Bool, !active || foreground else { return }
            if active {
                // A page message can beat the deferred WebKit URL observer.
                if activation.pendingHomeVoice { locationChanged(to: page.url) }
                if playbackEvents.reading != nil, speaker != nil { complete("stopped") }
                backgrounded = false
            }
            setConversation(active, at: page.url)
            return
        }
        guard let key = body["id"] as? String, !key.isEmpty else { return }
        switch op {
        case "appendSpeech":
            guard foreground, !backgrounded, key == id, speaker != nil, page === view, page.url == location else { return }
            remaining.append(contentsOf: VoicePlayback.remaining(body, standalone: true))
        case "pause", "resume":
            guard foreground, key == id, speaker != nil else { return }
            setPaused(op == "pause")
        case "stop" where key == id && speaker != nil:
            complete(playbackEvents.reading == nil ? "end" : "stopped")
        case "finish" where key == id && speaker == nil:
            finish()
        case "cancel" where key == id && speaker == nil:
            activation.interrupt("cancel")
            complete("error", cancelled: true)
        case "listen", "speak":
            guard foreground else {
                // An answer can end under Control Center: let the page offer Resume.
                if op == "listen" { refuse(key, on: page) }
                return
            }
            let language: String
            if op == "listen" {
                guard let selected = Self.listenLanguage(body) else { return }
                language = selected
                let manual = Self.manual(body)
                // Do not even interrupt playback for an unauthorized start.
                guard activation.consume(at: page.url, continuous: !manual,
                                         manual: conversation && manual) else {
                    refuse(key, on: page)
                    return
                }
            } else {
                language = body["language"] as? String ?? "auto"
            }
            if id != nil { complete(speaker == nil ? "error" : "end", cancelled: true) }
            backgrounded = false
            playbackEvents = PlaybackEvents()
            id = key
            view = page
            location = page.url
            if op == "listen" {
                dictation = .authorizing
                if body["autoSend"] as? Bool == true, VoiceEndpointAssets.available {
                    endpoint = VoiceEndpoint { [weak self, captureToken] event in
                        guard let self, self.captureToken == captureToken, self.endpoint != nil,
                              self.inputStream != nil || event == .endpointFailed else { return }
                        if event == .endpointFailed { self.endpoint = nil }
                        self.emit(event.rawValue)
                    }
                }
                emit("preparing")
                preparing = Task { [weak self, token] in
                    await self?.listen(language, token: token)
                }
            } else {
                let text = body["text"] as? String ?? ""
                // Older clients mark conversation replies with a monitor field.
                if !conversation, !text.isEmpty, body["monitor"] == nil, body["standalone"] as? Bool == true {
                    playbackEvents.reading = UUID()
                }
                let phrases = VoicePlayback.phrases(body["phrases"], text: text)
                remaining = VoicePlayback.remaining(body, standalone: true)[...]
                playbackRate = body["rate"] as? Float
                playbackOutput = body["output"] as? String
                speak(text, phrases: phrases, language: language, rate: playbackRate, output: playbackOutput)
            }
        default: break
        }
    }

    func remoteControl(_ action: ListenControls.Action) {
        guard playbackEvents.reading != nil, playbackStarted, speaker != nil, !conversation else { return }
        switch action {
        case .play: setPaused(false)
        case .pause: setPaused(true)
        case .toggle: setPaused(!queue.paused)
        case .stop: complete("stopped")
        }
    }

    private func setPaused(_ pause: Bool) {
        guard pause != queue.paused else { return }
        queue.paused = pause
        if let reading = playbackEvents.reading {
            ListenControls.shared.update(reading, paused: pause)
            emit(pause ? "paused" : "resumed")
        }
        if pause {
            player?.pause()
        } else if rendered && queue.isEmpty {
            chunkFinished()
        } else if !queue.isEmpty {
            play()
            if let index = queue.takeBoundary() { emit("phrase", text: String(index)) }
        }
    }

    private func play() {
        guard let player else { return }
        if !player.isPlaying { player.play() }
        if !playbackStarted, let reading = playbackEvents.reading {
            ListenControls.shared.start(reading, bridge: self)
        }
        playbackStarted = true
    }

    /// Answer a listen that has no fresh tap, for example after Home created the
    /// chat. Otherwise the page waits for `recording` and cannot offer Resume.
    private func refuse(_ key: String, on page: WKWebView) {
        guard let url = page.url else { return }
        page.callAsyncJavaScript("""
            if (location.href === expected) window.dispatchEvent(new CustomEvent('ciao-voice', {detail}));
            """, arguments: ["expected": url.absoluteString, "detail": Self.refusal(key)],
            in: nil, in: .page, completionHandler: nil)
    }

    nonisolated static func refusal(_ key: String) -> [String: String] {
        ["id": key, "type": "error", "reason": "activation", "text": tr("Select the microphone to start dictation.")]
    }

    func locationChanged(to url: URL?) {
        // Provisional navigation and server changes independently call stop().
        // Bind only the trusted Home voice tap to the first paired chat,
        // retaining its original deadline and the one-shot manual restriction.
        if let tap = activation.homeVoiceAt {
            guard let url, server.origin.matches(url), WebViewPool.chatID(in: url) != nil
            else { activation.clear(); return }
            stop()
            location = url
            activation.record(.voice, at: url, now: tap, fromHome: true)
            return
        }
        guard location != url else { return }
        guard playbackEvents.reading != nil, !conversation, let url, server.origin.matches(url),
              view?.url == url else { stop(); return }
        activation.clear()
        location = url
        deliverPlaybackEvents(resuming: true)
    }

    private func emit(_ type: String, text: String? = nil, mic: Float? = nil, output: Float? = nil) {
        guard let id, let view, let location else { return }
        // A command can arrive after pushState but before the URL observer runs.
        // Queue it now; delivery still requires the updated, visible paired URL.
        guard view.url == location || playbackEvents.reading != nil else { return }
        activation.completed(type, text: text)
        if speaker != nil || type == "chunk" {
            if ["chunk", "phrase", "paused", "resumed", "stopped", "end", "error"].contains(type) {
                var event = ["id": id, "type": type]
                event["text"] = text
                playbackEvents.append(event)
                deliverPlaybackEvents()
                return
            }
            if backgrounded { return }
        }
        var detail: [String: Any] = ["id": id, "type": type]
        detail["text"] = text
        detail["mic"] = mic
        detail["output"] = output
        view.callAsyncJavaScript("""
            if (location.href === expected) window.dispatchEvent(new CustomEvent('ciao-voice', {detail}));
            """, arguments: ["expected": location.absoluteString, "detail": detail],
            in: nil, in: .page, completionHandler: nil)
    }

    // WebKit can hide before the scene backgrounds, and thaw after activation.
    // Keep ordered transitions until the original visible page acknowledges them,
    // independently of the audio graph, which must be released on the last buffer.
    private func deliverPlaybackEvents(resuming: Bool = false) {
        guard !backgrounded,
              let view, let location, view.url == location, visible(view),
              view.window?.windowScene?.activationState == .foregroundActive,
              let batch = playbackEvents.begin(resuming: resuming) else { return }
        view.callAsyncJavaScript("""
            if (location.href !== expected || document.hidden) return false;
            for (const detail of events) window.dispatchEvent(new CustomEvent('ciao-voice', {detail}));
            return true;
            """, arguments: ["expected": location.absoluteString, "events": playbackEvents.pending],
            in: nil, in: .page) { [weak self] response in
                let accepted = (try? response.get()) as? Bool == true
                guard let self, self.playbackEvents.finish(batch, accepted: accepted) else { return }
                self.deliverPlaybackEvents()
            }
    }

    func background() {
        backgrounded = true
        activation.clear()
        setConversation(false, at: nil)
        if let finalization {
            // finish() already removed the tap and released the audio session.
            finalization.background()
            return
        }
        guard speaker != nil else {
            if id != nil { stop() }
            return
        }
        // Only an already audible Listen can be resumed from system controls.
        guard playbackStarted, !queue.paused || playbackEvents.reading != nil else { complete("end"); return }
    }

    @objc private func resumeVoice() {
        guard let view, view.url == location, visible(view),
              view.window?.windowScene?.activationState == .foregroundActive else { return }
        backgrounded = false
        deliverPlaybackEvents(resuming: true)
        finalization?.resume()
        updateIdleTimer()
    }

    private func deliver(_ result: FluidFinalization.Output) {
        guard let finalization, let id, let view, let location, view.url == location, visible(view),
              view.window?.windowScene?.activationState == .foregroundActive else {
            finalization?.deferred()
            return
        }
        let type: String
        let text: String
        switch result {
        case .transcript(let transcript): (type, text) = ("final", transcript)
        case .failure: (type, text) = ("error", tr("On-device dictation failed."))
        }
        // Scene activation and WebKit visibility can arrive in either order.
        // Retain the result until the same visible document accepts it.
        view.callAsyncJavaScript("""
            if (location.href !== expected || document.hidden) return false;
            window.dispatchEvent(new CustomEvent('ciao-voice', {detail}));
            return true;
            """, arguments: ["expected": location.absoluteString, "detail": ["id": id, "type": type, "text": text]],
            in: nil, in: .page) { [weak self, weak finalization] response in
                guard let self, let finalization, self.finalization === finalization else { return }
                switch response {
                case .success(let accepted) where accepted as? Bool == true:
                    self.activation.completed(type, text: text)
                    self.complete(type, emitted: true)
                case .failure where !finalization.suspended:
                    self.complete("error", text: tr("Could not return the dictation to this page."))
                default:
                    finalization.deferred()
                }
            }
    }

    func stop() {
        activation.clear()
        setConversation(false, at: nil)
        if id != nil {
            let playbackExit = playbackEvents.reading == nil ? "end" : "stopped"
            complete(speaker == nil ? "error" : playbackExit)
        }
        // A new document at the same URL must never inherit the previous ID.
        playbackEvents = PlaybackEvents()
    }

    private func complete(_ type: String, text: String? = nil, cancelled: Bool = false, emitted: Bool = false) {
        if type == "error" && !cancelled { setConversation(false, at: nil) }
        dictation = nil
        if !emitted { emit(type, text: text) }
        finalization?.cancel()
        finalization = nil
        id = nil
        timer?.cancel()
        timer = nil
        token = UUID()
        remaining = []
        if let reading = playbackEvents.reading { ListenControls.shared.clear(reading) }
        playbackStarted = false
        preparing?.cancel()
        preparing = nil
        stopPlayback()
        endAudio()
        fluid?.input.cancel()
        fluid = nil
        captureToken = UUID()
        analyzer?.cancel()
        analyzer = nil
        recognition?.cancel()
        recognition = nil
        transcript = DictationWords()
    }

    private func stopPlayback() {
        guard speaker != nil else { return }
        synthesis?.cancel()
        synthesis = nil
        speaker?.stopSpeaking(at: .immediate)
        speaker = nil
        if let player {
            player.stop()
            engine?.mainMixerNode.removeTap(onBus: 0)
            self.player = nil
        }
        spoken = ""
        queue = PlaybackQueue()
        rendered = false
    }

    // Only a natural drain advances the message. Stop, an interruption or a
    // failed render must never start the next chunk. Keep the session active
    // across graphs (the next language or voice may use a different format).
    func chunkFinished() {
        guard speaker != nil else { return }
        guard let next = remaining.popFirst() else { complete("end"); return }
        token = UUID()
        stopPlayback()
        engine?.stop()
        emit("chunk")
        speak(next.text, phrases: next.phrases, language: language, rate: playbackRate,
              output: playbackOutput)
    }

    private func finish() {
        switch dictation?.finish(at: .now) {
        case .completeEmpty: complete("final", text: "")
        case .endAudio:
            endAudio()
            if let fluid {
                // Batch inference on a long recording can exceed Apple's
                // eight-second final-result grace period. Cancel with the turn.
                let pending = FluidFinalization { [weak self] result in self?.deliver(result) }
                finalization = pending
                pending.start(input: fluid.input, decode: fluid.decode)
                self.fluid = nil
                return
            }
            analyzer?.finish()
            scheduleDeadline()
        case .waitForResult, nil: break
        }
    }

    // The final-result wait after Stop.
    private func scheduleDeadline() {
        timer?.cancel()
        guard let deadline = dictation?.deadline else { return }
        timer = Task { [weak self, token] in
            do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
            guard !Task.isCancelled, let self, self.token == token else { return }
            switch self.dictation {
            case .finalizing: self.complete("error", text: tr("Dictation timed out."))
            case .authorizing, .continuous, nil: break
            }
        }
    }

    private func endAudio() {
        endpoint?.cancel()
        endpoint = nil
        engine?.stop()
        if inputStream != nil { engine?.inputNode.removeTap(onBus: 0) }
        self.engine = nil
        request?.endAudio()
        request = nil
        inputStream = nil
        recognizer = nil
        restoreAudioSession?()
        restoreAudioSession = nil
    }

    static func dictationRequest() -> SFSpeechAudioBufferRecognitionRequest {
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        return request
    }

    // AVAudioEngine invokes the tap on its audio thread, outside the main actor.
    private nonisolated static func installTap(_ node: AVAudioNode,
                                               stream: DictationInput? = nil,
                                               endpoint: VoiceEndpoint? = nil,
                                               report: @escaping @MainActor (Float) -> Void) {
        node.installTap(onBus: 0, bufferSize: 1024, format: nil) { buffer, _ in
            stream?.append(buffer)
            endpoint?.append(buffer)
            let level = VoiceMeter.level(buffer)
            DispatchQueue.main.async { report(level) }
        }
    }

    private func configureSession(_ category: AVAudioSession.Category, mode: AVAudioSession.Mode) throws {
        let session = AVAudioSession.sharedInstance()
        if restoreAudioSession == nil {
            let old = (session.category, session.mode, session.categoryOptions)
            restoreAudioSession = {
                try? session.setActive(false, options: .notifyOthersOnDeactivation)
                try? session.setCategory(old.0, mode: old.1, options: old.2)
            }
        }
        try session.setCategory(category, mode: mode)
        try session.setActive(true)
    }

    private func prepareRecognition(_ language: String) async -> VoiceRecognition? {
        let capture = captureToken
        let locale = language == "auto" ? Locale.current : Locale(identifier: language)
        do {
            let source = try await VoiceRecognition.prepare(locale: locale,
                dictationLanguage: language) { [weak self] event in
                guard let self, self.captureToken == capture else { return }
                self.analyzed(event)
            }
            guard captureToken == capture, !Task.isCancelled else {
                if case .analyzer(let live) = source { live.cancel() }
                return nil
            }
            preparing = nil
            guard let view, visible(view), location == view.url else {
                if case .analyzer(let live) = source { live.cancel() }
                stop()
                return nil
            }
            return source
        } catch {
            guard captureToken == capture, !Task.isCancelled else { return nil }
            preparing = nil
            complete("error", text: error.localizedDescription)
            return nil
        }
    }

    private func analyzed(_ event: LiveSpeechAnalyzer.Event) {
        switch event {
        case .partial(let text):
            if endpoint != nil { emit("hypothesis", text: text) }
        case .final(let text): complete("final", text: text)
        case .error: complete("error", text: tr("On-device dictation failed."))
        }
    }

    private func listen(_ language: String, token: UUID) async {
        guard self.token == token,
              let source = await prepareRecognition(language) else { return }
        guard self.token == token, !Task.isCancelled, let view, visible(view), view.url == location,
              activation.canStartCapture(foreground: view.window?.windowScene?.activationState == .foregroundActive
                && view.window?.isKeyWindow == true && view.window?.rootViewController?.presentedViewController == nil)
        else {
            if case .analyzer(let live) = source { live.cancel() }
            if self.token == token { stop() }
            return
        }
        activation.captureStarted()
        do {
            try configureSession(.record, mode: .measurement)
            let engine = AVAudioEngine()
            self.engine = engine
            guard capture(engine, source: source) else {
                complete("error", text: tr("No microphone available."))
                return
            }
            try engine.start()
            dictation = .continuous
            emit("recording", text: fluid == nil ? nil : "fluid")
        } catch {
            complete("error", text: tr("Could not start the microphone."))
        }
    }

    private func capture(_ engine: AVAudioEngine, source: VoiceRecognition) -> Bool {
        let recognizer: SFSpeechRecognizer
        switch source {
        case .fluid(let decode):
            let input = FluidInput { [weak self, token] failure in
                guard self?.token == token else { return }
                self?.complete("error", text: failure.message)
            }
            fluid = (input, decode)
            return attach(engine, stream: DictationInput(keepTail: false, send: input.append))
        case .analyzer(let live):
            analyzer = live
            return attach(engine, stream: DictationInput(keepTail: false, send: live.append))
        case .legacy(let legacy): recognizer = legacy
        }
        let request = Self.dictationRequest()
        let stream = DictationInput(send: request.append)
        guard attach(engine, stream: stream) else { return false }
        transcript = DictationWords()
        self.recognizer = recognizer
        self.request = request
        startTask(recognizer, request)
        return true
    }

    private func attach(_ engine: AVAudioEngine, stream: DictationInput) -> Bool {
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { return false }
        inputStream = stream
        Self.installTap(input, stream: stream, endpoint: endpoint) { [weak self, captureToken] level in
            guard let self, self.captureToken == captureToken, self.inputStream != nil else { return }
            self.emit("level", mic: level)
        }
        return true
    }

    private func startTask(_ recognizer: SFSpeechRecognizer, _ request: SFSpeechAudioBufferRecognitionRequest) {
        taskToken = UUID()
        recognition = recognizer.recognitionTask(with: request) { [weak self, captureToken, taskToken] result, error in
            DispatchQueue.main.async {
                guard let self, self.captureToken == captureToken, self.taskToken == taskToken else { return }
                self.recognized(result, error: error as NSError?)
            }
        }
    }

    private func recognized(_ result: SFSpeechRecognitionResult?, error: NSError?) {
        let failed = error != nil
        if let result {
            let hypothesis = VoiceTranscript.Hypothesis(result)
            let text = transcript.update(hypothesis)
            if endpoint != nil { emit("hypothesis", text: text) }
        }
        if failed || result?.isFinal == true {
            // Apple also ends a task after a long pause with "No speech detected".
            terminal(result, noSpeech: error?.domain == "kAFAssistantErrorDomain" && error?.code == 1110)
        }
    }

    private func terminal(_ result: SFSpeechRecognitionResult?, noSpeech: Bool = false) {
        switch transcript.terminal(final: result?.isFinal == true, phase: dictation, at: .now, noSpeech: noSpeech) {
        case .finish(let text): complete("final", text: text)
        case .failure: complete("error", text: tr("On-device dictation failed."))
        case .rearm(let text):
            guard let recognizer, let inputStream else { complete("final", text: text); return }
            let next = Self.dictationRequest()
            inputStream.replace(after: result.map { VoiceTranscript.Hypothesis($0) }?.end, send: next.append)
            request = next
            startTask(recognizer, next)
        }
    }

    private func speak(_ text: String, phrases: [String]?, language: String, rate: Float?, output: String?) {
        guard !text.isEmpty else { complete("end"); return }
        let speaker = AVSpeechSynthesizer()
        self.speaker = speaker
        let tag = language == "auto"
            ? NLLanguageRecognizer.dominantLanguage(for: text)?.rawValue ?? AVSpeechSynthesisVoice.currentLanguageCode()
            : language
        self.language = language
        spoken = text
        engine = AVAudioEngine()
        do { try configureSession(.playback, mode: .spokenAudio) }
        catch { complete("error", text: tr("Could not activate voice playback.")); return }
        let code = PhononPlayback.languageCode(tag)
        if PhononSpeech.isAvailable, let model = IOSVoiceModelLibrary.shared.selection(language: code, output: output) {
            let speed = PhononPlayback.rate(rate ?? 1)
            // English on purpose: the page recognises this text and translates it.
            emit("loading", text: "Preparing Phonon…")
            synthesis = Task { [weak self, token] in
                let directory = await IOSVoiceModelLibrary.shared.directory(for: model)
                let voice = IOSVoiceModelLibrary.shared.voice(for: model, directory: directory)
                let result = await PhononPlayback.stream(phrases ?? [text], directory: directory, code: code, voice: voice) { [weak self] index, buffer in
                    guard let self, self.token == token, self.speaker === speaker else { return }
                    if self.player == nil { self.emit("ready") }
                    self.enqueue(buffer, rate: speed, phrase: phrases == nil ? nil : index)
                }
                guard let self, self.token == token, self.speaker === speaker else { return }
                self.synthesis = nil
                switch result {
                case .finish: self.enqueue(nil)
                case .fallback:
                    self.emit("fallback", text: tr("Phonon unavailable. Using Apple voice."))
                    self.speakApple(rate: rate, phrases: phrases, tag: tag)
                case .cancelled: break
                }
            }
            return
        }
        speakApple(rate: rate, phrases: phrases, tag: tag)
    }

    private func speakApple(rate: Float?, phrases: [String]?, tag: String, index: Int = 0) {
        guard let speaker else { return }
        let utterance = AVSpeechUtterance(string: phrases?[index] ?? spoken)
        utterance.voice = AVSpeechSynthesisVoice(language: tag)
        let speed = AVSpeechUtteranceDefaultSpeechRate * (rate ?? 1)
        utterance.rate = min(AVSpeechUtteranceMaximumSpeechRate, max(AVSpeechUtteranceMinimumSpeechRate, speed))
        var finished = false
        Self.render(speaker, utterance: utterance) { [weak self, token] buffer in
            guard !finished, let self, self.token == token, self.speaker != nil else { return }
            if let buffer, buffer.frameLength > 0 {
                self.enqueue(buffer, phrase: phrases == nil ? nil : index)
                return
            }
            finished = true
            if let phrases, index + 1 < phrases.count {
                self.speakApple(rate: rate, phrases: phrases, tag: tag, index: index + 1)
            } else {
                self.enqueue(nil)
            }
        }
    }

    private nonisolated static func render(_ speaker: AVSpeechSynthesizer, utterance: AVSpeechUtterance,
                                           receive: @escaping @MainActor (AVAudioPCMBuffer?) -> Void) {
        speaker.write(utterance) { buffer in
            DispatchQueue.main.async { receive(buffer as? AVAudioPCMBuffer) }
        }
    }

    // Synthesis runs ahead of the speaker. Meter the rendered mixer and wait for
    // the last buffer to reach the device before handing the turn back to JS.
    func enqueue(_ buffer: AVAudioPCMBuffer?, rate: Float = 1, phrase: Int? = nil) {
        guard let engine, speaker != nil else { return }
        guard let buffer, buffer.frameLength > 0 else {
            guard player != nil else { complete("error", text: tr("The voice produced no audio.")); return }
            rendered = true
            if queue.isEmpty && !queue.paused { chunkFinished() }
            return
        }
        if player == nil {
            do {
                try startPlayer(engine, format: buffer.format, rate: rate)
            } catch {
                complete("error", text: tr("Could not start voice playback."))
                return
            }
        }
        guard let player else { return }
        let starting = queue.schedule(phrase: phrase)
        Self.schedule(buffer, on: player) { [weak self, token] in
            guard let self, self.token == token, self.player != nil else { return }
            if let index = self.queue.played() { self.emit("phrase", text: String(index)) }
            if self.rendered && self.queue.isEmpty && !self.queue.paused { self.chunkFinished() }
        }
        if !queue.paused { play() }
        if let starting { emit("phrase", text: String(starting)) }
    }

    private func startPlayer(_ engine: AVAudioEngine, format: AVAudioFormat, rate: Float) throws {
        let node = AVAudioPlayerNode()
        engine.attach(node)
        if rate == 1 {
            engine.connect(node, to: engine.mainMixerNode, format: format)
        } else {
            let pitch = AVAudioUnitTimePitch()
            pitch.rate = rate
            engine.attach(pitch)
            engine.connect(node, to: pitch, format: format)
            engine.connect(pitch, to: engine.mainMixerNode, format: format)
        }
        player = node
        Self.installTap(engine.mainMixerNode) { [weak self, token] level in
            guard let self, self.token == token, self.player != nil else { return }
            self.emit("level", output: level)
        }
        try engine.start()
    }

    private nonisolated static func schedule(_ buffer: AVAudioPCMBuffer, on player: AVAudioPlayerNode,
                                             played: @escaping @MainActor @Sendable () -> Void) {
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { @Sendable _ in
            DispatchQueue.main.async { played() }
        }
    }
}
