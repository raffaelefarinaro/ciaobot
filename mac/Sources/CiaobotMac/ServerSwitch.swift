import CiaobotWidgetData
import Foundation

/// One switch the tray asks the connection screen to make. The screen owns the
/// probe, the teardown and the session; the tray only names the target.
enum ServerSwitchRequest: Equatable {
    /// A saved external host. The screen probes it before it replaces anything.
    case host(Origin)
    case pinnedWidget(PinnedWidgetDestination)
    /// The bundled engine on this Mac (local mode).
    case thisMac
}

extension Notification.Name {
    /// Posted after a tray row queues its request. The connection screen takes
    /// the queued request from `ServerSwitchQueue`; the notification only wakes it.
    static let ciaobotSwitchServer = Notification.Name("CiaobotSwitchServer")
}

/// Holds a tray request until the connection screen takes it. A window whose
/// view was torn down has no observer when the tray posts, so the notification
/// alone could be lost; the queue keeps the request until a view is present.
@MainActor
final class ServerSwitchQueue {
    static let shared = ServerSwitchQueue()

    private(set) var pending: ServerSwitchRequest?

    init() {}

    /// The latest request wins: a second row click before the first is taken
    /// replaces it rather than running both.
    func enqueue(_ request: ServerSwitchRequest) {
        pending = request
    }

    func take() -> ServerSwitchRequest? {
        defer { pending = nil }
        return pending
    }
}

/// The tray's Servers rows, as pure data. Built from the saved host list and
/// the live connection, so a test can prove the rows without a menu.
enum ServerSwitchChoices {
    /// The This Mac row's title. A saved host with this label is disambiguated.
    static var thisMacLabel: String { tr("This Mac") }

    /// Whether an origin is the bundled engine's own, for presentation and
    /// polling. It is when the bundled engine is available and the origin is
    /// loopback on one of the engine's own ports: its private TLS port, its
    /// workspace port, or the port a taken-over 1.x install served on. Such an
    /// origin is named "This Mac" and never listed or polled as a second server.
    /// Any other loopback host (a dev engine on another port) and every other
    /// machine, even a Tailscale or LAN address that reaches this Mac, is a
    /// normal server named by its address. Without the bundled engine nothing
    /// is This Mac, so a saved loopback host stays the person's only server.
    static func isThisMac(_ origin: Origin, ownPorts: Set<Int>, localAvailable: Bool) -> Bool {
        localAvailable && origin.isLoopback && ownPorts.contains(origin.portNumber)
    }

    /// The name a server is shown under: "This Mac" for the bundled engine's
    /// own origin, else the saved label.
    static func displayLabel(for origin: Origin, saved: String, ownPorts: Set<Int>, localAvailable: Bool) -> String {
        isThisMac(origin, ownPorts: ownPorts, localAvailable: localAvailable) ? thisMacLabel : saved
    }

    enum Row: Equatable {
        case thisMac(checked: Bool)
        case host(origin: Origin, label: String, checked: Bool)
    }

    /// `connected` is the live origin only while the app is connected. In local
    /// mode no saved host is checked: the connected server is This Mac.
    static func rows(
        hosts: [HostRecord],
        connected: Origin?,
        localMode: Bool,
        localAvailable: Bool,
        ownPorts: Set<Int>
    ) -> [Row] {
        var hostRows: [(origin: Origin, label: String, checked: Bool)] = []
        var seen = Set<String>()
        for record in hosts {
            // A saved value that no longer parses as its canonical origin is
            // not a choice, and a duplicate never becomes a second row.
            guard let origin = Origin(record.origin),
                  origin.canonicalKey == record.origin,
                  !isThisMac(origin, ownPorts: ownPorts, localAvailable: localAvailable),
                  seen.insert(origin.canonicalKey).inserted else { continue }
            let checked = !localMode && connected?.canonicalKey == origin.canonicalKey
            hostRows.append((
                origin: origin,
                label: MenuTextSanitizer.sanitize(
                    record.label,
                    limit: HostRecord.labelLimit,
                    fallback: HostRecord.defaultLabel(for: origin.canonicalKey)
                ),
                checked: checked
            ))
        }
        // Labels must tell the rows apart. A label that repeats another row's
        // label, or the This Mac row's, gains the origin's host and port, so the
        // row can be told apart and the tooltip names the full origin.
        var counts: [String: Int] = [:]
        if localAvailable { counts[thisMacLabel.lowercased()] = 1 }
        for row in hostRows { counts[row.label.lowercased(), default: 0] += 1 }

        var rows: [Row] = []
        if localAvailable {
            // Connected to a loopback origin is connected to This Mac, even in
            // external mode (a dev engine picked through Change Host).
            let onThisMac = localMode || (connected.map { isThisMac($0, ownPorts: ownPorts, localAvailable: true) } ?? false)
            rows.append(.thisMac(checked: onThisMac))
        }
        let candidates = hostRows.map { row in
            counts[row.label.lowercased(), default: 0] > 1
                ? "\(row.label) (\(HostRecord.defaultLabel(for: row.origin.canonicalKey)))"
                : row.label
        }
        // Different schemes can share a display host. A saved name can also
        // equal another row's expanded name, or even its canonical origin.
        // Reserve every origin so falling back cannot create a new collision.
        let origins = Set(hostRows.map { $0.origin.canonicalKey.lowercased() })
        let groups = Dictionary(grouping: candidates, by: { $0.lowercased() })
        for (row, candidate) in zip(hostRows, candidates) {
            let key = candidate.lowercased()
            let label = origins.contains(key) || groups[key]?.count != 1 ? row.origin.canonicalKey : candidate
            rows.append(.host(origin: row.origin, label: label, checked: row.checked))
        }
        return rows
    }

    /// A section is a choice. With one choice there is nothing to switch to, so
    /// the menu stays exactly as it was.
    static func showsSection(_ rows: [Row]) -> Bool {
        rows.count > 1
    }
}
