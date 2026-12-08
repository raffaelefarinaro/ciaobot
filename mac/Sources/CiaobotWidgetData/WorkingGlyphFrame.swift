import Foundation

/// The working glyph of the tray menu and the widgets is the web UI's
/// `ActivityGlyph` chase. The web constant `WORKING_CHASE` is indexed by
/// *cell*: `chase[cell]` is the
/// animation step of that row-major cell, and `-1` marks the dim centre, which
/// is fixed and never lights. The eight perimeter cells take one step each, so
/// eight 0.15 s steps are the 1.2 s linear cycle.
public enum WorkingGlyphFrame {
    /// `WORKING_CHASE` from `web/src/components/ActivityGlyph.vue`.
    public static let chase: [Int] = [0, 1, 2, 7, -1, 3, 6, 5, 4]
    public static let cycle: TimeInterval = 1.2
    public static let step: TimeInterval = 0.15
    /// The center of the row-major 3x3 grid.
    public static let dimCentre = 4
    /// The opacity of an unlit cell (`--pixel-rest` in ActivityGlyph.vue).
    public static let dimOpacity: Double = 0.18
    /// A `Date`-based elapsed time near the current epoch carries roughly a
    /// quarter-microsecond of double resolution, which is enough to land an
    /// exact 0.15 s step one tick low. This tolerance is tiny next to a frame
    /// but far larger than that error.
    private static let boundaryTolerance: Double = 1e-4

    /// The cell that is fully lit at `elapsed`. The dim centre is never lit by
    /// the chase; `nil` is reserved for that fixed centre, and the eight
    /// perimeter steps always select a cell.
    public static func litCell(at elapsed: TimeInterval) -> Int? {
        let phase = elapsed.truncatingRemainder(dividingBy: cycle)
        let normalized = phase < 0 ? phase + cycle : phase
        let order = Int((normalized / step + boundaryTolerance).rounded(.down))
        guard let cell = chase.firstIndex(of: order), cell != dimCentre else { return nil }
        return cell
    }

    /// The web UI's reduced-motion freeze: the even cells stay lit as a
    /// checker, including the centre, and nothing animates.
    public static func reducedMotionCells() -> Set<Int> {
        Set(chase.indices.filter { $0 % 2 == 0 })
    }
}
