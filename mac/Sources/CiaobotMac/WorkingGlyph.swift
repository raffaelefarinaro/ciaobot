import AppKit
import CiaobotWidgetData

/// Draws the 3x3 pixel grid. The protocol is injected so a controller test can
/// record frames without asking AppKit to draw anything.
@MainActor
protocol MenuGlyphRendering: AnyObject {
    func glyphImage(litCell: Int?, size: CGFloat, reduceMotion: Bool) -> NSImage?
}

/// The menu's 3 pt cells with 1 pt gaps (an 11 pt square), drawn in one alpha
/// so the template tint carries the row's accent. Unlit cells use the web's
/// 0.18 rest opacity; reduced motion draws the even-cell checker instead.
@MainActor
final class WorkingGlyphRenderer: MenuGlyphRendering {
    static let pointSize: CGFloat = 11
    static let gap: CGFloat = 1
    static let dimOpacity = CGFloat(WorkingGlyphFrame.dimOpacity)

    // Stateless, so the default argument on the glyph helpers can build one
    // from a nonisolated context; drawing stays on the main actor.
    nonisolated init() {}

    func glyphImage(litCell: Int?, size: CGFloat, reduceMotion: Bool) -> NSImage? {
        let canvas = max(size, 1)
        let cell = max(1, (canvas - 2 * Self.gap) / 3)
        let lit: Set<Int> = reduceMotion
            ? WorkingGlyphFrame.reducedMotionCells()
            : (litCell.map { Set([$0]) } ?? [])

        let image = NSImage(size: NSSize(width: canvas, height: canvas))
        image.lockFocus()
        defer { image.unlockFocus() }
        for index in 0..<9 {
            let row = index / 3
            let column = index % 3
            // NSImage's drawing origin is bottom-left; row 0 is the top row.
            let y = canvas - CGFloat(row + 1) * cell - CGFloat(row) * Self.gap
            let rect = NSRect(
                x: CGFloat(column) * (cell + Self.gap),
                y: y,
                width: cell,
                height: cell
            )
            NSColor.black
                .withAlphaComponent(lit.contains(index) ? 1 : Self.dimOpacity)
                .setFill()
            NSBezierPath(rect: rect).fill()
        }
        image.isTemplate = true
        return image
    }
}

/// A repeat ticker the menu controller owns while its menu is open. Injecting
/// it keeps menu tests free of real timers and proves a closed menu runs none.
@MainActor
protocol MenuTicking: AnyObject {
    var isRunning: Bool { get }
    func start(interval: TimeInterval, tick: @escaping () -> Void)
    func stop()
}

@MainActor
final class RunLoopMenuTicker: MenuTicking {
    private var timer: Timer?

    // The timer starts only on the main actor; the empty initializer is
    // nonisolated so it can be a default argument.
    nonisolated init() {}

    var isRunning: Bool { timer != nil }

    func start(interval: TimeInterval, tick: @escaping () -> Void) {
        stop()
        let timer = Timer(timeInterval: interval, repeats: true) { _ in
            // The timer block is nonisolated; hop to the main actor before
            // touching the menu, like the chat list's own timer does.
            Task { @MainActor in tick() }
        }
        timer.tolerance = min(interval * 0.1, 0.02)
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    func stop() {
        timer?.invalidate()
        timer = nil
    }

    deinit {
        timer?.invalidate()
    }
}
