import CoreGraphics
import SwiftUI

/// A chat's state in the app's own words, shared by the Chats widgets on both
/// platforms. Home files a chat under one tier, in this order and with this
/// precedence: a question waiting for the owner, then an unread reply, then a
/// running agent, then everything else (`tierEntries` and `statusPhrase` in
/// `web/src/components/HomeRecentChats.vue`, `groupHomeTiers` in
/// `web/src/lib/homeLanes.ts`).
public enum ChatGlanceStatus: String, Codable, CaseIterable, Sendable {
    case needsYou, unread, working, earlier

    /// Home's tier label, lowercase as the app sets it.
    public var heading: String {
        switch self {
        case .needsYou: return tr("needs you")
        case .unread: return tr("unread")
        case .working: return tr("working")
        case .earlier: return tr("earlier")
        }
    }

    /// The status phrase Home prints after the project on a row's sub-line.
    public var phrase: String {
        switch self {
        case .needsYou: return tr("waiting for you")
        case .unread: return tr("new reply")
        case .working: return tr("agent is working")
        case .earlier: return tr("no new activity")
        }
    }

    /// The glyph's accessible name in `ChatSignals.vue`; earlier chats have no glyph.
    public var glyphName: String? {
        switch self {
        case .needsYou: return tr("Needs your answer")
        case .unread: return tr("Unread chat")
        case .working: return tr("Working")
        case .earlier: return nil
        }
    }

    /// The tray menu's SF Symbol for the same glyph, for the one place a widget
    /// cannot draw a shape (the Lock Screen's inline line).
    public var systemImage: String {
        switch self {
        case .needsYou: return "exclamationmark.triangle.fill"
        case .unread: return "eye"
        case .working: return "square.grid.3x3.fill"
        case .earlier: return "checkmark.circle"
        }
    }

    /// Home's two tiers that want the owner, counted by its "need your attention" sentence.
    public var wantsAttention: Bool { self == .needsYou || self == .unread }
}

/// The glanceable sentences of a Home lane (`laneStatusText`).
public enum ChatGlanceWords {
    public static func attention(_ count: Int) -> String {
        count <= 0 ? tr("nothing needs your attention")
            : count == 1 ? tr("1 chat needs your attention") : tr("{n} chats need your attention", ["n": count])
    }

    public static func working(_ count: Int) -> String {
        count <= 0 ? tr("no agents working")
            : count == 1 ? tr("1 agent still working") : tr("{n} agents still working", ["n": count])
    }
}

/// The app's glyph for a chat state, drawn from the web's SVG geometry so
/// the widgets match the sidebar, Home and the tray: a filled alert triangle
/// with a knocked-out "!" for needs you, the eye for unread, the 3x3 pixel
/// grid for working. Widgets cannot animate, so the grid is the app's own
/// still frame (its reduced-motion checker). Every glyph is one filled shape in
/// the foreground style, so it survives the system's tinted and clear modes.
public struct ChatStatusGlyph: View {
    let status: ChatGlanceStatus
    let scale: CGFloat

    /// `scale` 1 is the app's own size beside 13 pt text.
    public init(_ status: ChatGlanceStatus, scale: CGFloat = 1) {
        self.status = status
        self.scale = scale
    }

    public var body: some View {
        switch status {
        case .needsYou: AlertGlyph().frame(width: 12 * scale, height: 10.5 * scale)
        case .unread: EyeGlyph().frame(width: 14 * scale, height: 8.75 * scale)
        case .working: WorkingGlyph(scale: scale)
        case .earlier: EmptyView()
        }
    }
}

/// `ActivityGlyph kind="alert"`: viewBox 16x14.
public struct AlertGlyph: Shape {
    public init() {}
    public func path(in rect: CGRect) -> Path { GlanceGlyphPaths.fit(GlanceGlyphPaths.alert, from: CGRect(x: 0, y: 0, width: 16, height: 14), in: rect) }
}

/// The unread eye in `ChatSignals.vue`: viewBox 16x10.
public struct EyeGlyph: Shape {
    public init() {}
    public func path(in rect: CGRect) -> Path { GlanceGlyphPaths.fit(GlanceGlyphPaths.eye, from: CGRect(x: 0, y: 0, width: 16, height: 10), in: rect) }
}

/// The resting Ciaobot C with its two dots, from `CiaoRing` (the tray's and
/// the web mark's geometry), in the crop the menu-bar template uses.
public struct CiaoMark: Shape {
    public init() {}
    public func path(in rect: CGRect) -> Path { GlanceGlyphPaths.fit(GlanceGlyphPaths.mark, from: CiaoRing.markViewBox, in: rect) }
}

/// `ActivityGlyph kind="working"` held still: 3 pt cells with 1 pt gaps, the
/// even cells lit and the rest at the web's rest opacity.
public struct WorkingGlyph: View {
    let scale: CGFloat
    public init(scale: CGFloat = 1) { self.scale = scale }

    public var body: some View {
        let lit = WorkingGlyphFrame.reducedMotionCells()
        let dim = Set(0..<9).subtracting(lit)
        ZStack {
            GridCells(cells: dim).opacity(WorkingGlyphFrame.dimOpacity)
            GridCells(cells: lit)
        }
        .frame(width: 11 * scale, height: 11 * scale)
    }
}

/// The task rail's "ready to review" mark: a small accent dot.
public struct ReviewDot: View {
    public init() {}
    public var body: some View { Circle().frame(width: 6, height: 6) }
}

private struct GridCells: Shape {
    let cells: Set<Int>
    func path(in rect: CGRect) -> Path {
        let gap = rect.width / 11
        let cell = (rect.width - 2 * gap) / 3
        var path = Path()
        for index in cells.sorted() {
            path.addRect(CGRect(x: rect.minX + CGFloat(index % 3) * (cell + gap),
                                y: rect.minY + CGFloat(index / 3) * (cell + gap),
                                width: cell, height: cell))
        }
        return path
    }
}

enum GlanceGlyphPaths {
    static let alert: CGPath = {
        let triangle = CGMutablePath()
        triangle.move(to: CGPoint(x: 8, y: 1.2))
        triangle.addLine(to: CGPoint(x: 15, y: 12.8))
        triangle.addLine(to: CGPoint(x: 1, y: 12.8))
        triangle.closeSubpath()
        let stroke = triangle.copy(strokingWithWidth: 1.6, lineCap: .butt, lineJoin: .round, miterLimit: 10)
        let knock = CGMutablePath()
        knock.addRect(CGRect(x: 7.2, y: 4.6, width: 1.6, height: 4.4))
        knock.addRect(CGRect(x: 7.2, y: 10, width: 1.6, height: 1.6))
        return triangle.union(stroke).subtracting(knock)
    }()

    static let eye: CGPath = {
        let outline = CGMutablePath()
        outline.move(to: CGPoint(x: 1, y: 5))
        outline.addCurve(to: CGPoint(x: 15, y: 5), control1: CGPoint(x: 4, y: 0.8), control2: CGPoint(x: 12, y: 0.8))
        outline.addCurve(to: CGPoint(x: 1, y: 5), control1: CGPoint(x: 12, y: 9.2), control2: CGPoint(x: 4, y: 9.2))
        outline.closeSubpath()
        let ring = outline.copy(strokingWithWidth: 1.6, lineCap: .butt, lineJoin: .miter, miterLimit: 10)
        let pupil = CGPath(ellipseIn: CGRect(x: 8 - 2.2, y: 5 - 2.2, width: 4.4, height: 4.4), transform: nil)
        return ring.union(pupil)
    }()

    static let mark: CGPath = {
        let shape = CiaoRing.shape(progress: 0)
        let arc = CGMutablePath()
        // The resting C runs from its upper end the long way round to its lower
        // end, as `TrayMarkFrames.draw` strokes it.
        arc.addArc(center: CiaoRing.centre, radius: CiaoRing.radius,
                   startAngle: CiaoRing.radians(CiaoRing.upperEnd), endAngle: CiaoRing.radians(CiaoRing.lowerEnd),
                   clockwise: true)
        var outline = arc.copy(strokingWithWidth: CiaoRing.strokeWidth, lineCap: .round, lineJoin: .round, miterLimit: 10)
        for dot in [shape.dotA, shape.dotB] {
            outline = outline.union(CGPath(ellipseIn: CGRect(x: dot.centre.x - dot.radius, y: dot.centre.y - dot.radius,
                                                             width: dot.radius * 2, height: dot.radius * 2), transform: nil))
        }
        return outline
    }()

    /// Scales `path` from its view box into `rect`, keeping its aspect ratio and centring it.
    static func fit(_ path: CGPath, from box: CGRect, in rect: CGRect) -> Path {
        let scale = min(rect.width / box.width, rect.height / box.height)
        let x = rect.midX - box.midX * scale
        let y = rect.midY - box.midY * scale
        return Path(path).applying(CGAffineTransform(a: scale, b: 0, c: 0, d: scale, tx: x, ty: y))
    }
}
