import SwiftUI
import WidgetKit

struct UsageRemainingEntry: TimelineEntry {
    enum Content {
        case limits(UsageLimits, loaded: Date)
        case message(UsageLimitsMessage)
    }

    let date: Date
    var server: Server?
    var workspace: String?
    var color: String?
    let content: Content

    /// One load as a timeline: the same reading redrawn as it ages, then no figures.
    static func timeline(_ limits: UsageLimits, loaded: Date, server: Server, workspace: String, color: String?) -> [UsageRemainingEntry] {
        func entry(_ date: Date, _ content: Content) -> UsageRemainingEntry {
            UsageRemainingEntry(date: date, server: server, workspace: workspace, color: color, content: content)
        }
        if let message = UsageLimitsMessage(limits) { return [entry(loaded, .message(message))] }
        return ([loaded] + limits.changes(from: loaded)).map { entry($0, .limits(limits, loaded: loaded)) }
            + [entry(loaded.addingTimeInterval(UsageLimits.keepFor), .message(.unavailable))]
    }

    var url: URL {
        guard let server else { return DeepLink.addServer.url }
        var settings = false
        if case .message(let message) = content { settings = message.opensSettings }
        return DeepLink.usage(server: server.id, workspace: workspace, settings: settings).url
    }
}

/// What is left in the chosen OpenUsage accounts, as `OpenUsageLimits.vue`
/// draws it. Each size keeps as many whole accounts as fit and counts the rest.
struct UsageRemainingView: View {
    @Environment(\.widgetFamily) private var environmentFamily
    @Environment(\.widgetRenderingMode) private var rendering
    @Environment(\.redactionReasons) private var redaction
    @Environment(\.colorScheme) private var scheme
    /// Three columns fit the smallest iPhone widget only with headings below caption2.
    @ScaledMetric(relativeTo: .caption2) private var smallHeading = 9.5
    @ScaledMetric(relativeTo: .caption) private var smallName = 43.0
    let entry: UsageRemainingEntry
    /// The app's Debug preview draws every family on one screen.
    var familyOverride: WidgetFamily?

    private var family: WidgetFamily { familyOverride ?? environmentFamily }
    private var accent: Color { GlancePalette.color(entry.color, scheme: scheme) }
    /// `--error-text` in web/src/styles/app.css.
    private var error: Color { Color(hex: scheme == .dark ? "#FF7F75" : "#B3201F") }

    var body: some View {
        VStack(alignment: .leading, spacing: family == .systemLarge ? 10 : 4) {
            header
            switch entry.content {
            case .message(let message):
                Text(message.text).font(.headline).minimumScaleFactor(0.7)
                    .frame(maxHeight: .infinity)
            case .limits(let limits, let loaded):
                accounts(limits.visible, loaded: loaded)
                    .privacySensitive()
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        // Beyond this size not even one account would fit.
        .dynamicTypeSize(...DynamicTypeSize.xxLarge)
        .widgetURL(entry.url)
    }

    /// The small header has room for the title, and in German not for the mark.
    @ViewBuilder private var header: some View {
        if family == .systemSmall {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 6) {
                    CiaoMark().fill(rendering == .fullColor ? accent : Color.primary)
                        .frame(width: 17, height: 17).accessibilityHidden(true)
                    Text(tr("Usage remaining")).font(.caption.weight(.semibold)).lineLimit(1)
                }
                Text(tr("Usage remaining")).font(.caption.weight(.semibold)).lineLimit(1).minimumScaleFactor(0.6)
                    .frame(height: 17)
            }
        } else {
            GlanceHeader(tr("Usage remaining"), source: entry.server?.label ?? "", accent: accent)
        }
    }

    @ViewBuilder private func accounts(_ all: [UsageLimits.Account], loaded: Date) -> some View {
        switch family {
        case .systemSmall:
            // Columns hold more accounts, where the language's words fit them.
            ViewThatFits(in: .horizontal) {
                whole(all) { columns($0, loaded: loaded, bars: false) }
                whole(all) { stacked($0, loaded: loaded) }
            }
        case .systemLarge: whole(all) { blocks($0, loaded: loaded) }
        default: whole(all) { columns($0, loaded: loaded, bars: true) }
        }
    }

    private func whole<Rows: View>(_ all: [UsageLimits.Account], @ViewBuilder rows: @escaping ([UsageLimits.Account]) -> Rows) -> some View {
        ViewThatFits(in: .vertical) {
            ForEach(Array(stride(from: min(all.count, UsageLimits.maximumShown), through: 1, by: -1)), id: \.self) { count in
                let page = UsageLimits.page(all, fitting: count)
                VStack(alignment: .leading, spacing: family == .systemLarge ? 8 : 3) {
                    rows(page.shown)
                    if page.more > 0 {
                        Text(tr("+{n} more", ["n": page.more])).font(.caption2).foregroundStyle(.secondary)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
            }
            // Not one account fits at this text size: count them instead of cutting one.
            Text(tr("+{n} more", ["n": all.count])).font(.caption2).foregroundStyle(.secondary)
        }
    }

    // MARK: Layouts

    /// Small and medium: the windows name the columns once.
    private func columns(_ rows: [UsageLimits.Account], loaded: Date, bars: Bool) -> some View {
        let readings = rows.map { [$0.reading($0.session, at: entry.date), $0.reading($0.weekly, at: entry.date)] }
        let low = bars && readings.joined().contains { $0.window?.isLow == true }
        return Grid(alignment: .leading, horizontalSpacing: bars ? 14 : 4, verticalSpacing: 4) {
            GridRow {
                Color.clear.frame(width: 1, height: 1)
                Text(tr("Session")).gridColumnAlignment(bars ? .leading : .trailing)
                Text(tr("Weekly")).gridColumnAlignment(bars ? .leading : .trailing)
            }
            .font(bars ? .caption2 : .system(size: smallHeading)).foregroundStyle(.secondary).lineLimit(1).accessibilityHidden(true)
            ForEach(Array(rows.enumerated()), id: \.element.id) { index, account in
                GridRow {
                    if bars {
                        name(account, loaded: loaded)
                    } else {
                        // A numbered name may shrink a little before the columns give way.
                        name(account, loaded: loaded).minimumScaleFactor(0.8)
                            .frame(minWidth: 0, idealWidth: smallName, maxWidth: .infinity, alignment: .leading)
                    }
                    ForEach([0, 1], id: \.self) { column in
                        let reading = readings[index][column]
                        if bars {
                            HStack(spacing: 8) {
                                bar(reading)
                                // As wide as the widest figure, so every bar has one length.
                                value(.current(.init(remaining: low ? 10 : 100, resetsAt: nil)), word: true).hidden()
                                    .overlay(alignment: .trailing) { value(reading, word: true) }
                            }
                            .accessibilityHidden(true)
                        } else {
                            value(reading, word: false).accessibilityHidden(true)
                        }
                    }
                }
                if account.isOutOfDate(at: entry.date, loaded: loaded) {
                    GridRow {
                        age(account)
                            .frame(minWidth: 0, idealWidth: 0, maxWidth: .infinity, alignment: .leading)
                            .gridCellColumns(3)
                    }
                }
            }
        }
    }

    /// Small, in languages whose column names are too long.
    private func stacked(_ rows: [UsageLimits.Account], loaded: Date) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(rows) { account in
                VStack(alignment: .leading, spacing: 0) {
                    name(account, loaded: loaded)
                    line(tr("Session"), account.reading(account.session, at: entry.date), word: false)
                    line(tr("Weekly"), account.reading(account.weekly, at: entry.date), word: false)
                    if account.isOutOfDate(at: entry.date, loaded: loaded) { age(account) }
                }
            }
        }
    }

    private func blocks(_ rows: [UsageLimits.Account], loaded: Date) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(rows) { account in
                VStack(alignment: .leading, spacing: 5) {
                    Divider()
                    HStack(alignment: .firstTextBaseline) {
                        name(account, loaded: loaded)
                        Spacer(minLength: 8)
                        if account.isOutOfDate(at: entry.date, loaded: loaded) { age(account) }
                    }
                    HStack(alignment: .top, spacing: 16) {
                        block(tr("Session"), account.reading(account.session, at: entry.date))
                        block(tr("Weekly"), account.reading(account.weekly, at: entry.date))
                    }
                    .accessibilityHidden(true)
                }
            }
        }
    }

    private func block(_ title: String, _ reading: UsageLimits.Reading) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            line(title, reading, word: true)
            bar(reading)
            Text(detail(reading)).font(.caption2).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.7).fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // MARK: Pieces

    /// Speaks for the whole account; the figures beside it stay silent.
    private func name(_ account: UsageLimits.Account, loaded: Date) -> some View {
        Text(account.label).font(.caption.weight(.semibold)).lineLimit(1)
            .accessibilityLabel(redaction.isEmpty ? spoken(account, loaded: loaded) : tr("Usage remaining"))
    }

    /// Text that may shrink keeps its height, so it shrinks for width only.
    private func line(_ title: String, _ reading: UsageLimits.Reading, word: Bool) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 4) {
            Text(title).font(.caption2).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.7).fixedSize(horizontal: false, vertical: true).layoutPriority(1)
            Spacer(minLength: 2)
            value(reading, word: word)
        }
        .accessibilityHidden(true)
    }

    /// Low is red and says so, or is underlined where a word has no room.
    private func value(_ reading: UsageLimits.Reading, word: Bool) -> some View {
        let low = reading.window?.isLow == true
        return Text((low && word ? tr("Low") + " " : "") + percent(reading))
            .font(.caption.weight(.semibold).monospacedDigit())
            .underline(low && !word, pattern: .dot)
            .foregroundStyle(low ? error : reading.window == nil ? Color.secondary : Color.primary)
            .lineLimit(1).fixedSize()
    }

    /// A shape is not redacted with the text beside it, so it empties itself.
    private func bar(_ reading: UsageLimits.Reading) -> some View {
        let window = redaction.isEmpty ? reading.window : nil
        return Capsule().fill(Color.primary.opacity(0.14))
            .overlay(alignment: .leading) {
                GeometryReader { proxy in
                    Capsule()
                        .fill(rendering != .fullColor ? Color.primary : window?.isLow == true ? error : accent)
                        .frame(width: proxy.size.width * (window?.remaining ?? 0) / 100)
                }
            }
            .clipShape(Capsule())
            .frame(height: 6)
            .accessibilityHidden(true)
    }

    private func age(_ account: UsageLimits.Account) -> some View {
        Text(tr("Out of date") + " · " + RelativeTime.short(account.fetchedAt, now: entry.date))
            .font(.caption2).foregroundStyle(error).lineLimit(1).minimumScaleFactor(0.7).fixedSize(horizontal: false, vertical: true)
            .accessibilityHidden(true)
    }

    // MARK: Words

    private func percent(_ reading: UsageLimits.Reading) -> String {
        guard let window = reading.window else { return "—" }
        return (window.remaining / 100).formatted(.percent.precision(.fractionLength(0))
            .rounded(rule: .toNearestOrAwayFromZero).locale(NativeLanguage.locale))
    }

    private func detail(_ reading: UsageLimits.Reading) -> String {
        switch reading {
        case .notReported: return tr("Not reported")
        case .passed: return tr("Out of date")
        case .current(let window):
            guard let reset = window.resetsAt else { return tr("Reset time unavailable") }
            return tr("Resets {time}", ["time": reset.formatted(.dateTime.month(.abbreviated).day().hour().minute().locale(NativeLanguage.locale))])
        }
    }

    private func spoken(_ account: UsageLimits.Account, loaded: Date) -> String {
        func window(_ title: String, _ value: UsageLimits.Window?) -> String {
            let reading = account.reading(value, at: entry.date)
            guard let window = reading.window else { return "\(title): \(detail(reading))" }
            return "\(title): \(percent(reading))" + (window.isLow ? " (\(tr("Low")))" : "")
                + (family == .systemLarge ? ", \(detail(reading))" : "")
        }
        var parts = [account.label, window(tr("Session"), account.session), window(tr("Weekly"), account.weekly)]
        if account.isOutOfDate(at: entry.date, loaded: loaded) {
            let relative = RelativeDateTimeFormatter()
            relative.locale = NativeLanguage.locale
            parts.append(tr("Out of date") + ", " + relative.localizedString(for: account.fetchedAt, relativeTo: entry.date))
        }
        return parts.joined(separator: ". ")
    }
}
