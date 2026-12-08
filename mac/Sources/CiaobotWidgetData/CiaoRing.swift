import CoreGraphics
import Foundation

/// The geometry of the Ciaobot mark's close-into-a-ring motion, ported from
/// `web/src/lib/ciaoRing.ts` (keep the two in step). `shape(progress:)` for
/// a progress in 0...1 describes the mark at that point: 0 is the resting C
/// with its two dots, 1 is the closed ring. Coordinates are the web mark's SVG
/// units (y grows downwards); angles are degrees. Pure: no AppKit.
public enum CiaoRing {
    public static let centre = CGPoint(x: 630, y: 616)
    public static let radius: CGFloat = 295
    public static let strokeWidth: CGFloat = 110
    /// The angle of the C's upper end.
    public static let upperEnd: CGFloat = -72.48
    /// The angle of the C's lower end.
    public static let lowerEnd: CGFloat = 62.0
    public static let meet: CGFloat = (upperEnd + lowerEnd) / 2
    /// The share of the motion spent landing the dots on the C's ends.
    public static let landShare: CGFloat = 0.35
    /// A landed dot has the stroke's half width.
    public static let landedDotRadius: CGFloat = 55
    /// The square of SVG space the menu-bar template and the widgets' mark
    /// crop to: it holds the resting C and every frame of the motion.
    public static let markViewBox = CGRect(x: 226, y: 214, width: 788, height: 788)

    public struct DotSpec {
        public let angle: CGFloat
        public let distance: CGFloat
        public let radius: CGFloat
    }

    public static let dotA = DotSpec(angle: -48.4, distance: 361, radius: 91)
    public static let dotB = DotSpec(angle: 38.3, distance: 297, radius: 56)

    public struct Dot: Equatable {
        public let centre: CGPoint
        public let radius: CGFloat
    }

    /// An arc of the ring from `start` to `end` degrees, swept towards
    /// increasing angles.
    public struct Arc: Equatable {
        public let start: CGFloat
        public let end: CGFloat
    }

    public struct Shape: Equatable {
        /// Rotation of the whole mark, degrees around `centre`.
        public let rotate: CGFloat
        /// The arcs growing from each landed dot; nil until the dots land.
        public let arcA: Arc?
        public let arcB: Arc?
        public let dotA: Dot
        public let dotB: Dot
    }

    public static func shape(progress: Double) -> Shape {
        let p = clamp(CGFloat(progress))
        let land = smooth(p / landShare)
        let grow = inOut(clamp((p - landShare) / (1 - landShare)))
        let tipA = upperEnd + (meet - upperEnd) * grow
        let tipB = lowerEnd + (meet - lowerEnd) * grow
        let growing = grow > 0
        return Shape(
            rotate: 360 * inOut(p),
            arcA: growing ? Arc(start: upperEnd, end: tipA) : nil,
            arcB: growing ? Arc(start: tipB, end: lowerEnd) : nil,
            dotA: dot(dotA, end: upperEnd, land: land, tip: tipA, growing: growing),
            dotB: dot(dotB, end: lowerEnd, land: land, tip: tipB, growing: growing)
        )
    }

    private static func dot(_ spec: DotSpec, end: CGFloat, land: CGFloat, tip: CGFloat, growing: Bool) -> Dot {
        let angle = growing ? tip : lerp(spec.angle, end, land)
        let distance = growing ? radius : lerp(spec.distance, radius, land)
        return Dot(
            centre: CGPoint(
                x: centre.x + distance * cos(radians(angle)),
                y: centre.y + distance * sin(radians(angle))
            ),
            radius: lerp(spec.radius, landedDotRadius, land)
        )
    }

    public static func radians(_ degrees: CGFloat) -> CGFloat { degrees * .pi / 180 }
    private static func lerp(_ a: CGFloat, _ b: CGFloat, _ t: CGFloat) -> CGFloat { a + (b - a) * t }
    private static func clamp(_ t: CGFloat) -> CGFloat { max(0, min(1, t)) }
    private static func smooth(_ t: CGFloat) -> CGFloat {
        let c = clamp(t)
        return c * c * (3 - 2 * c)
    }
    private static func inOut(_ t: CGFloat) -> CGFloat {
        t < 0.5 ? 4 * t * t * t : 1 - pow(-2 * t + 2, 3) / 2
    }
}
