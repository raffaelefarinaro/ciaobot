import SwiftUI
import AppKit
import WebKit
import CiaobotWidgetData

/// The brand colours the iOS connecting screen uses, so the Mac cover reads
/// as the same app in either appearance.
enum BrandColor {
    static let canvas = adaptive(
        light: NSColor(srgbRed: 0.957, green: 0.957, blue: 0.980, alpha: 1),
        dark: NSColor(srgbRed: 0.102, green: 0.102, blue: 0.180, alpha: 1)
    )
    static let ink = adaptive(
        light: NSColor(srgbRed: 0.102, green: 0.102, blue: 0.180, alpha: 1),
        dark: NSColor(srgbRed: 0.910, green: 0.910, blue: 0.941, alpha: 1)
    )
    static let mutedInk = adaptive(
        light: NSColor(srgbRed: 0.373, green: 0.376, blue: 0.490, alpha: 1),
        dark: NSColor(srgbRed: 0.706, green: 0.706, blue: 0.769, alpha: 1)
    )
    static let accent = adaptive(
        light: NSColor(srgbRed: 0.761, green: 0.255, blue: 0.047, alpha: 1),
        dark: NSColor(srgbRed: 0.984, green: 0.573, blue: 0.235, alpha: 1)
    )

    private static func adaptive(light: NSColor, dark: NSColor) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light
        })
    }
}

/// The Ciaobot mark closing into a ring and opening again while a server page
/// loads. The geometry and timing follow the iOS `RingMark` so both clients
/// show the same motion.
struct RingMark: View {
    var size: CGFloat
    var animating = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TimelineView(.animation(paused: !moving)) { timeline in
            Canvas { context, canvas in
                RingMark.draw(moving ? RingMark.progress(at: timeline.date) : 0, in: &context, size: canvas)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    private var moving: Bool { animating && !reduceMotion }

    // One cycle: close (1.3 s), hold, open (1.3 s), hold.
    static func progress(at date: Date) -> Double {
        let close = 1.3, hold = 0.35
        let period = 2 * (close + hold)
        let t = date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: period)
        if t < close { return t / close }
        if t < close + hold { return 1 }
        if t < 2 * close + hold { return 1 - (t - close - hold) / close }
        return 0
    }

    /// The same crop the iOS mark uses, in `CiaoRing`'s SVG coordinates.
    private static let crop = CGRect(x: 260, y: 250, width: 720, height: 720)

    static func draw(_ progress: Double, in context: inout GraphicsContext, size: CGSize) {
        let side = min(size.width, size.height)
        guard side > 0 else { return }
        let scale = side / crop.width
        context.translateBy(x: (size.width - side) / 2, y: (size.height - side) / 2)
        context.scaleBy(x: scale, y: scale)
        context.translateBy(x: -crop.minX, y: -crop.minY)

        let shape = CiaoRing.shape(progress: progress)
        let centre = CiaoRing.centre
        context.translateBy(x: centre.x, y: centre.y)
        context.rotate(by: .degrees(Double(shape.rotate)))
        context.translateBy(x: -centre.x, y: -centre.y)

        let stroke = StrokeStyle(lineWidth: CiaoRing.strokeWidth, lineCap: .round)
        let ink = GraphicsContext.Shading.color(BrandColor.ink)
        let accent = GraphicsContext.Shading.color(BrandColor.accent)

        // The C's body runs the long way round from the lower end to the
        // upper end, opposite the gap the ring closes across.
        context.stroke(
            arc(from: Double(CiaoRing.lowerEnd) - 360, to: Double(CiaoRing.upperEnd)),
            with: ink,
            style: stroke
        )
        for arc in [shape.arcA, shape.arcB].compactMap({ $0 }) {
            context.stroke(Self.arc(from: Double(arc.start), to: Double(arc.end)), with: accent, style: stroke)
        }
        for dot in [shape.dotA, shape.dotB] {
            let rect = CGRect(
                x: dot.centre.x - dot.radius,
                y: dot.centre.y - dot.radius,
                width: dot.radius * 2,
                height: dot.radius * 2
            )
            context.fill(Path(ellipseIn: rect), with: accent)
        }
    }

    /// A sampled circular arc in SVG coordinates (y grows downwards), matching
    /// the iOS mark's own path builder.
    private static func arc(from: Double, to: Double) -> Path {
        var path = Path()
        let steps = max(2, Int(abs(to - from) / 3))
        for i in 0...steps {
            let angle = CGFloat(from + (to - from) * Double(i) / Double(steps))
            let radians = CiaoRing.radians(angle)
            let point = CGPoint(
                x: CiaoRing.centre.x + CiaoRing.radius * cos(radians),
                y: CiaoRing.centre.y + CiaoRing.radius * sin(radians)
            )
            if i == 0 { path.move(to: point) } else { path.addLine(to: point) }
        }
        return path
    }
}

/// Covers a server page until it has loaded once: the mark closing into a
/// ring and opening again while it connects, then a slow hint if it takes a
/// while. The toolbar stays available to switch servers throughout.
struct ServerConnectingView: View {
    @ObservedObject private var language = InterfaceLanguage.shared
    let label: String
    let origin: Origin
    @State private var slow = false

    var body: some View {
        VStack(spacing: 0) {
            Spacer(minLength: 24)
            VStack(spacing: 8) {
                RingMark(size: 112)
                Text(tr("Saying ciao to {server}…", ["server": label]))
                    .font(.title2.weight(.semibold))
                    .foregroundStyle(BrandColor.ink)
                    .multilineTextAlignment(.center)
                    .padding(.top, 26)
                Text(label == origin.hostAndPort ? " " : origin.hostAndPort)
                    .font(.system(.footnote, design: .monospaced))
                    .foregroundStyle(BrandColor.mutedInk)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .accessibilityElement(children: .combine)
            Spacer(minLength: 24)
            Text(slow ? hint : " ")
                .font(.footnote)
                .foregroundStyle(BrandColor.mutedInk)
                .multilineTextAlignment(.center)
                .animation(.easeOut, value: slow)
                .padding(.bottom, 24)
        }
        .padding(.horizontal, 24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(BrandColor.canvas)
        .task(id: origin.canonicalKey) {
            slow = false
            do {
                try await Task.sleep(for: .seconds(6))
            } catch {
                return
            }
            slow = true
        }
    }

    private var hint: String {
        origin.usesTLS
            ? tr("Taking a while? Check that Tailscale is on and the computer is awake.")
            : tr("Taking a while? Check that Ciaobot is still running.")
    }
}

/// The connected main window's web view with the loading cover on top until
/// the new server's first page finishes loading. The view is replaced by its
/// `.id` on every new session, so switching servers starts covered again.
struct ServerPageView: View {
    let origin: Origin
    let label: String
    let tlsIdentity: LocalEngineTLSIdentity?
    let storage: SessionStorage
    let websiteDataStore: WKWebsiteDataStore?
    let viewTracker: SessionViewTracker?
    let onFailure: (String) -> Void
    let onWebViewReady: (WKWebView) -> Void
    let appSettings: AppSettingsBridge?
    let nativeDrop: NativeDropBridge?
    @State private var loaded = false

    var body: some View {
        ZStack {
            WebWindow(
                origin: origin,
                tlsIdentity: tlsIdentity,
                storage: storage,
                websiteDataStore: websiteDataStore,
                onFailure: onFailure,
                viewTracker: viewTracker,
                onWebViewReady: onWebViewReady,
                appSettings: appSettings,
                nativeDrop: nativeDrop,
                onLoadFinished: { loaded = true }
            )
            if !loaded {
                ServerConnectingView(label: label, origin: origin)
                    .transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .animation(.easeOut(duration: 0.2), value: loaded)
    }
}
