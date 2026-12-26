import CiaobotWidgetData
import SwiftUI
import AppKit

/// What the connection screen says about the last "Use Ciaobot on This Mac"
/// check: a running check, or a settled result that stays until the next one.
/// A plain value so the mapping from a takeover outcome to title, reason and
/// next action is tested without rendering the view.
struct ConnectionResult: Equatable, Identifiable {
    enum Kind: Equatable {
        /// The check is running.
        case checking
        /// Nothing is wrong; the existing install stays or the move finished.
        case info
        /// Nothing was lost; trying again may work.
        case attention
        /// The move failed in a way that needs the user to act elsewhere.
        case failure
    }

    let id = UUID()
    let kind: Kind
    let title: String
    /// The fixed copy of the outcome (`TakeoverCopy`), unchanged.
    let reason: String
    /// What to do next when the reason alone does not say it.
    let nextStep: String?
    private(set) var upgradeGuide: URL?
    /// True when another run of the same check can get past this result.
    let canTryAgain: Bool
    /// The existing Ciaobot's address, when it answered.
    let existingAddress: String?
    let checkedAt: Date
    /// True for a completed move: nothing to act on, so the banner clears
    /// itself and shows no "Checked" line.
    let succeeded: Bool

    /// Seconds before a completed-move banner clears itself. Warnings and
    /// errors stay until dismissed.
    static let successAutoClearSeconds: TimeInterval = 12
    var autoClearDelay: TimeInterval? { succeeded ? Self.successAutoClearSeconds : nil }

    static var dismissTitle: String { tr("Dismiss") }

    static var checkingTitle: String { tr("Checking the Ciaobot on this Mac…") }
    static var tryAgainTitle: String { tr("Try again") }

    static func checking(title: String = checkingTitle, now: Date = Date()) -> ConnectionResult {
        ConnectionResult(kind: .checking, title: title, reason: "", nextStep: nil,
                         canTryAgain: false, existingAddress: nil, checkedAt: now, succeeded: false)
    }

    /// The result card for a settled takeover, or nil when the screen says
    /// nothing (no old install, or the user chose Later).
    init?(outcome: EngineTakeover.Outcome, now: Date = Date()) {
        guard let reason = TakeoverCopy.notice(for: outcome) else { return nil }
        let origin: Origin?
        let detail: Detail
        switch outcome {
        case .notNeeded, .deferred:
            return nil
        case .done:
            origin = nil
            detail = Detail(.info, TakeoverCopy.doneTitle)
        case .rolledBack("legacy_upgrade_failed", let old, let message):
            origin = old
            detail = Detail(.attention, tr("The upgrade didn’t finish"), retry: true,
                            nextStep: message.isEmpty ? tr("Use Ciaobot on This Mac to try again.") : message)
        case .rolledBack(_, let old, _):
            origin = old
            detail = Detail(.attention, tr("Moving into the app did not finish"), retry: true)
        case .refused(let code, let old, let advice):
            origin = old
            detail = Self.detail(forRefusal: code, advice: advice)
        }
        self.init(kind: detail.kind, title: detail.title, reason: reason, nextStep: detail.nextStep,
                  canTryAgain: detail.retry, existingAddress: origin?.url.absoluteString, checkedAt: now,
                  succeeded: { if case .done = outcome { return true } else { return false } }())
        if case .refused("engine_too_old", _, _) = outcome, detail.nextStep == Self.upgradeFallback {
            upgradeGuide = URL(string: "https://www.raffaelefarinaro.com/ciaobot/migrate.html#bridge")
        }
    }

    private init(kind: Kind, title: String, reason: String, nextStep: String?,
                 canTryAgain: Bool, existingAddress: String?, checkedAt: Date, succeeded: Bool) {
        self.succeeded = succeeded
        self.kind = kind
        self.title = title
        self.reason = reason
        self.nextStep = nextStep
        self.canTryAgain = canTryAgain
        self.existingAddress = existingAddress
        self.checkedAt = checkedAt
    }

    private struct Detail {
        let kind: Kind
        let title: String
        let retry: Bool
        let nextStep: String?
        init(_ kind: Kind, _ title: String, retry: Bool = false, nextStep: String? = nil) {
            self.kind = kind
            self.title = title
            self.retry = retry
            self.nextStep = nextStep
        }
    }

    private static var keepUsing: String { tr("Keep using your existing Ciaobot: enter its address below.") }
    private static var upgradeFallback: String { tr("Update to Ciaobot 1.10.0, then try again.") }

    private static func detail(forRefusal code: String, advice: String = "") -> Detail {
        let text = TakeoverCopy.cleanedAdvice(advice)
        let step = text.isEmpty ? nil : text
        if code == "rollback_failed" {
            return Detail(.failure, tr("Your existing Ciaobot could not be restored"), nextStep: step)
        }
        if code == "rollback_unconfirmed" {
            return Detail(.failure, tr("Ciaobot couldn’t confirm that your setup was restored"))
        }
        if code == "plan_failed" {
            return Detail(.attention, tr("Ciaobot couldn’t finish checking this Mac"), retry: true,
                          nextStep: tr("Check that your workspace drive is connected and its files are readable. If the check keeps failing, contact support."))
        }
        if TakeoverRefusal.stateUnknown.contains(code) {
            return Detail(.attention, tr("Could not check your existing Ciaobot"), retry: true, nextStep: step)
        }
        switch code {
        case "downgrade":
            return Detail(.info, tr("Your Ciaobot on this Mac is newer"), nextStep: keepUsing)
        case "engine_too_old":
            return Detail(.attention, tr("Ciaobot can’t upgrade this installation yet"),
                          retry: true, nextStep: step ?? upgradeFallback)
        case "custom_data_location":
            return Detail(.info, tr("Your data is in a custom location"), nextStep: keepUsing)
        case "port_mismatch":
            return Detail(.info, tr("Your Ciaobot uses a different port"), nextStep: keepUsing)
        case "legacy_desktop", "unknown_program":
            return Detail(.info, tr("Your Ciaobot was installed another way"), nextStep: keepUsing)
        case "no_workspace":
            return Detail(.info, tr("Your Ciaobot data was not found"), nextStep: keepUsing)
        case "unfinished_migration":
            return Detail(.attention, tr("A Ciaobot 1.10 update is not finished"), retry: true,
                          nextStep: step ?? tr("Open Ciaobot 1.10, finish its update task, then try again."))
        case "legacy_upgrade_failed":
            return Detail(.attention, tr("The upgrade didn’t finish"), retry: true, nextStep: step)
        case "upgrade_confirmation_required":
            return Detail(.attention, tr("Review the upgrade again"), retry: true)
        case "blockers_unavailable":
            return Detail(.attention, tr("Ciaobot couldn’t check for active chats"), retry: true,
                          nextStep: tr("Open your existing Ciaobot and let any active chats finish, then try again."))
        case "service_missing":
            return Detail(.attention, tr("Your older Ciaobot's service is missing"), retry: true,
                          nextStep: step ?? TakeoverCopy.serviceMissingFallback)
        case "already_settled":
            return Detail(.info, tr("The move already completed"), retry: true)
        case "plist_changed":
            return Detail(.attention, tr("Your Ciaobot changed during the check"), retry: true)
        case "plist_changed_stopped":
            return Detail(.failure, tr("Your previous Ciaobot was changed"))
        case "moved_not_ready":
            return Detail(.failure, tr("Ciaobot moved in but could not start"), retry: true)
        case "cancelled_past_trash":
            return Detail(.attention, tr("The move did not finish"), retry: true)
        default:
            return Detail(.attention, tr("Ciaobot could not be moved in just now"), retry: true)
        }
    }

    /// "Checked just now" is what tells a repeated, identical result from a
    /// stale one. Past a minute the clock time stays put.
    func checkedLabel(now: Date) -> String {
        let seconds = now.timeIntervalSince(checkedAt)
        if seconds < 10 { return tr("Checked just now") }
        if seconds < 60 { return tr("Checked {n} seconds ago", ["n": Int(seconds)]) }
        return tr("Checked at {time}", ["time": checkedAt.formatted(
            Date.FormatStyle(date: .omitted, time: .shortened, locale: NativeLanguage.locale))])
    }

    /// One announcement for VoiceOver when the result changes.
    var announcement: String {
        kind == .checking ? title : [title, reason, nextStep].compactMap { $0 }.joined(separator: " ")
    }
}

/// What the sign-in persistence control shows for the address in the field.
/// The toggle appears only where it can matter; elsewhere one line says why.
enum SignInPersistenceHint: Equatable {
    case hidden
    /// The toggle, with the full explanation as its help text.
    case toggle(help: String)
    case line(String)

    static var httpsOnlyLine: String { tr("Signed-in sessions are kept only for https addresses.") }

    static func make(origin: Origin?, canPersist: Bool, explanation: String) -> SignInPersistenceHint {
        guard let origin else { return .hidden }
        if !origin.usesTLS { return .line(httpsOnlyLine) }
        return canPersist ? .toggle(help: explanation) : .line(explanation)
    }
}

/// When a banner clears itself. Pure so a stale timer, a replaced banner and a
/// dismissal are tested without a view.
enum BannerClearPolicy {
    /// A timer started for `timerResult` clears the banner only if that same
    /// result is still showing and it is a completed move; a dismissal (nil) or a
    /// newer result (other id, such as a warning) is left alone.
    static func shouldClear(current: ConnectionResult?, timerResult: ConnectionResult) -> Bool {
        timerResult.autoClearDelay != nil && current?.id == timerResult.id
    }
}

/// Whether the app menu's Forget Saved Sign-In is available: a saved sign-in
/// exists for the running local engine and nothing else is running.
enum ForgetMenuPolicy {
    static func isEnabled(mode: EngineMode, hasOrigin: Bool, busy: Bool, hasSavedLocalSignIn: Bool) -> Bool {
        mode == .local && hasOrigin && !busy && hasSavedLocalSignIn
    }
}

/// The result card as a banner: Dismiss, plus the self-clear of a completed
/// move. One place for all three sites, so they cannot drift.
struct ResultBanner: View {
    let result: ConnectionResult
    @Binding var current: ConnectionResult?
    var onTryAgain: (() -> Void)?
    var tryAgainDisabled = false

    var body: some View {
        ConnectionResultCard(result: result, onTryAgain: onTryAgain, tryAgainDisabled: tryAgainDisabled,
                             onDismiss: { current = nil })
            .id(result.id)
            .task(id: result.id) {
                guard let delay = result.autoClearDelay else { return }
                try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
                guard !Task.isCancelled,
                      BannerClearPolicy.shouldClear(current: current, timerResult: result) else { return }
                withAnimation(.easeOut(duration: 0.2)) { current = nil }
            }
    }
}

/// The result card of the connection screen: an icon, a title, one reason, the
/// next step, and Try again where a retry can help. System fonts and colors.
struct ConnectionResultCard: View {
    @ObservedObject private var language = InterfaceLanguage.shared
    let result: ConnectionResult
    /// Try again is offered only where running the check is safe: not over a
    /// live connection.
    var onTryAgain: (() -> Void)?
    var tryAgainDisabled = false
    /// Set where the card is a banner above the session: adds a close button.
    var onDismiss: (() -> Void)?

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            icon.frame(width: 22, height: 22)
            VStack(alignment: .leading, spacing: 6) {
                Text(result.title).font(.headline)
                if result.kind != .checking {
                    if result.kind == .failure, let detail = result.nextStep {
                        Text(verbatim: detail).foregroundStyle(.secondary).textSelection(.enabled)
                        Text(result.reason)
                    } else {
                        Text(result.reason).foregroundStyle(.secondary)
                        if let nextStep = result.nextStep { Text(verbatim: nextStep).textSelection(.enabled) }
                    }
                    if let guide = result.upgradeGuide {
                        Link(tr("How to upgrade to 1.10.0"), destination: guide)
                    }
                    if let address = result.existingAddress {
                        Text(tr("Your existing Ciaobot: {address}", ["address": address])).foregroundStyle(.secondary)
                    }
                    HStack(spacing: 12) {
                        if result.canTryAgain, let onTryAgain {
                            Button(ConnectionResult.tryAgainTitle, action: onTryAgain)
                                .disabled(tryAgainDisabled)
                                .accessibilityHint(tr("Runs the check on the Ciaobot on this Mac again."))
                        }
                        if !result.succeeded {
                            TimelineView(.periodic(from: result.checkedAt, by: 5)) { context in
                                Text(result.checkedLabel(now: context.date))
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                    .padding(.top, 2)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            if let onDismiss {
                Button(action: onDismiss) {
                    Image(systemName: "xmark")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 28, height: 28)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .help(ConnectionResult.dismissTitle)
                .accessibilityLabel(ConnectionResult.dismissTitle)
            }
        }
        .padding(12)
        .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(.separator))
        .accessibilityElement(children: .contain)
        .onAppear { announce() }
    }

    @ViewBuilder
    private var icon: some View {
        switch result.kind {
        case .checking: ProgressView().controlSize(.small)
        case .info: Image(systemName: "info.circle.fill").foregroundStyle(.secondary).imageScale(.large)
        case .attention: Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange).imageScale(.large)
        case .failure: Image(systemName: "xmark.octagon.fill").foregroundStyle(.red).imageScale(.large)
        }
    }

    private func announce() {
        NSAccessibility.post(
            element: NSApp as Any,
            notification: .announcementRequested,
            userInfo: [.announcement: result.announcement, .priority: NSAccessibilityPriorityLevel.high.rawValue]
        )
    }
}
