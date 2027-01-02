import WidgetKit

/// Widgets reloaded from one place. The engine's live events land in bursts
/// (a turn ends, its feed refresh and a task write arrive within a second), so
/// requests coalesce into one reload per half second per kind; each caller writes
/// the shared snapshot before asking, so the reload that runs reads the newest
/// file. Matches the Mac's `WidgetFeed` reload path.
@MainActor
enum WidgetReloads {
    private static let coalescer = WidgetReloadCoalescer(delay: 0.5) { kinds in
        kinds.forEach { WidgetCenter.shared.reloadTimelines(ofKind: $0) }
    }

    static func request(_ kinds: String...) {
        coalescer.request(Set(kinds))
    }

    /// Reloads now, for the end of a background refresh where the process may
    /// be suspended before a delayed request would fire.
    static func reloadNow(_ kinds: String...) {
        coalescer.request(Set(kinds))
        coalescer.flush()
    }
}
