import SwiftUI

/// The Ciaobot mark in motion, as on the website: the C spins, its two dots
/// glide onto its open ends and spread into a closed ring, then it opens back
/// into the C. Geometry matches site/assets/site.js and web/src/components/CiaoMark.vue.
/// Reduce Motion keeps the still C.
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

    private static let cx = 630.0, cy = 616.0, r = 295.0
    private static let a0 = -72.48, a1 = 62.0
    private static let land = 0.35

    private static func point(_ angle: Double, _ distance: Double = r) -> CGPoint {
        let a = angle * .pi / 180
        return CGPoint(x: cx + distance * cos(a), y: cy + distance * sin(a))
    }

    private static func arc(_ from: Double, _ to: Double) -> Path {
        var path = Path()
        let steps = max(2, Int(abs(to - from) / 3))
        for i in 0...steps {
            let p = point(from + (to - from) * Double(i) / Double(steps))
            if i == 0 { path.move(to: p) } else { path.addLine(to: p) }
        }
        return path
    }

    private static func clamp(_ t: Double) -> Double { min(1, max(0, t)) }
    private static func smooth(_ t: Double) -> Double { let t = clamp(t); return t * t * (3 - 2 * t) }
    private static func inOut(_ t: Double) -> Double { t < 0.5 ? 4 * t * t * t : 1 - pow(-2 * t + 2, 3) / 2 }
    private static func lerp(_ a: Double, _ b: Double, _ t: Double) -> Double { a + (b - a) * t }

    static func draw(_ p: Double, in context: inout GraphicsContext, size: CGSize) {
        let scale = min(size.width, size.height) / 720
        context.scaleBy(x: scale, y: scale)
        context.translateBy(x: -260, y: -250)
        context.translateBy(x: cx, y: cy)
        context.rotate(by: .degrees(360 * inOut(p)))
        context.translateBy(x: -cx, y: -cy)

        let stroke = StrokeStyle(lineWidth: 110, lineCap: .round)
        let ink = GraphicsContext.Shading.color(Color("InkColor"))
        let accent = GraphicsContext.Shading.color(.accentColor)
        context.stroke(arc(a1 - 360, a0), with: ink, style: stroke)

        let landed = smooth(p / land)
        let grow = inOut(clamp((p - land) / (1 - land)))
        let meet = (a0 + a1) / 2
        let tipA = a0 + (meet - a0) * grow, tipB = a1 + (meet - a1) * grow
        if grow > 0 {
            context.stroke(arc(a0, tipA), with: accent, style: stroke)
            context.stroke(arc(tipB, a1), with: accent, style: stroke)
        }
        // Each dot: resting angle, distance and radius; then its end of the C.
        for (rest, end, tip) in [((-48.4, 361.0, 91.0), a0, tipA), ((38.3, 297.0, 56.0), a1, tipB)] {
            let angle = grow > 0 ? tip : lerp(rest.0, end, landed)
            let distance = grow > 0 ? r : lerp(rest.1, r, landed)
            let radius = lerp(rest.2, 55, landed)
            let c = point(angle, distance)
            context.fill(Path(ellipseIn: CGRect(x: c.x - radius, y: c.y - radius, width: 2 * radius, height: 2 * radius)), with: accent)
        }
    }
}
