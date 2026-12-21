import AppKit
import Combine
import XCTest

@testable import CiaobotMac

@MainActor
final class ServerSwitcherTests: XCTestCase {
    private func switcher(_ labels: [String], wide: Bool = true, connected: Bool = true) -> ServerSwitcher {
        let rows: [ServerSwitchChoices.Row] = [.thisMac(checked: connected)] + labels.enumerated().map {
            .host(origin: Origin("https://server\($0.offset).example")!, label: $0.element, checked: false)
        }
        return ServerSwitcher(rows: rows, wide: wide, busy: false, offersThisMac: true,
                              select: { _ in XCTFail() }, manage: { XCTFail() })
    }

    func testSegmentsRequireRoomAndAConnectedChoice() {
        XCTAssertTrue(switcher(["Mac mini"]).showsSegments)
        XCTAssertTrue(switcher(["Home", "Work", "Lab"]).showsSegments)
        XCTAssertFalse(switcher([]).showsSegments)
        XCTAssertFalse(switcher(["Mac mini"], wide: false).showsSegments)
        XCTAssertFalse(switcher(["Mac mini"], connected: false).showsSegments)
        XCTAssertFalse(switcher(["A", "B", "C", "D"]).showsSegments)
        XCTAssertFalse(switcher(["A very long saved server name"]).showsSegments)
        XCTAssertFalse(switcher(["WWWWWW", "WWWWWWW", "WWWWWWWW"]).showsSegments)
    }

    func testRequestsFollowTheVerifiedOriginEvenWithDuplicateNames() throws {
        let remote = try XCTUnwrap(Origin("https://mini.example"))
        let rows = ServerSwitchChoices.rows(
            hosts: [HostRecord(origin: remote.canonicalKey, label: "This Mac")],
            connected: remote, localMode: false, localAvailable: true, ownPorts: []
        )
        XCTAssertNil(rows[1].switchRequest(offersThisMac: true))
        XCTAssertEqual(rows[1].serverHelp, remote.canonicalKey)
        XCTAssertEqual(rows[0].switchRequest(offersThisMac: true), .thisMac)
        XCTAssertNil(ServerSwitchChoices.Row.thisMac(checked: true).switchRequest(offersThisMac: true))
    }

    func testFailedLocalStartupHasNoSelectionOrLocalActionButCanLeave() throws {
        let rows = switcher(["Mini"], connected: false).rows
        let failed = ServerSwitcher(rows: rows, wide: true, busy: false, offersThisMac: false,
                                    select: { _ in XCTFail() }, manage: { XCTFail() })
        XCTAssertFalse(failed.showsSegments)
        XCTAssertEqual(failed.title, "Not connected")
        XCTAssertFalse(rows.contains(where: \.current))
        XCTAssertNil(rows[0].switchRequest(offersThisMac: false))
        let target = try XCTUnwrap(Origin("https://server0.example"))
        XCTAssertEqual(rows[1].switchRequest(offersThisMac: false), .host(target))
        XCTAssertEqual(rows[0].switchRequest(offersThisMac: true), .thisMac)
    }

    func testArrowFocusIsBoundedAndDoesNotChangeTheConnection() {
        let rows = switcher(["Home", "Lab"]).rows
        let next = ServerSegments.neighbor(of: rows[0].id, in: rows, forward: true)
        XCTAssertEqual(next, rows[1].id)
        XCTAssertEqual(ServerSegments.neighbor(of: rows[1].id, in: rows, forward: false), rows[0].id)
        XCTAssertEqual(ServerSegments.neighbor(of: rows[0].id, in: rows, forward: false), rows[0].id)
        XCTAssertEqual(ServerSegments.neighbor(of: rows[2].id, in: rows, forward: true), rows[2].id)
        XCTAssertNil(ServerSegments.neighbor(of: "forgotten", in: rows, forward: false))
        XCTAssertEqual(rows.filter(\.current), [.thisMac(checked: true)])
    }
}

/// The pure rules behind the tray's Servers section: which rows exist, which
/// one is checked, and when the section is shown at all.
final class ServerSwitchChoicesTests: XCTestCase {
    private let local = "http://127.0.0.1:8443"
    private let remote = "https://vps.example:8443"

    private func record(_ origin: String, label: String? = nil) -> HostRecord {
        HostRecord(origin: origin, label: label ?? HostRecord.defaultLabel(for: origin))
    }

    func testOneHostWithNoLocalEngineHidesTheSection() {
        let rows = ServerSwitchChoices.rows(
            hosts: [record(remote)],
            connected: Origin(remote),
            localMode: false,
            localAvailable: false,
            ownPorts: []
        )
        XCTAssertFalse(ServerSwitchChoices.showsSection(rows))
    }

    func testTwoHostsShowTwoRowsAndCheckOnlyTheConnectedOne() throws {
        let rows = ServerSwitchChoices.rows(
            hosts: [record(local), record(remote)],
            connected: Origin(remote),
            localMode: false,
            localAvailable: false,
            ownPorts: []
        )
        XCTAssertTrue(ServerSwitchChoices.showsSection(rows))
        XCTAssertEqual(rows, [
            .host(origin: try XCTUnwrap(Origin(local)), label: "127.0.0.1:8443", checked: false),
            .host(origin: try XCTUnwrap(Origin(remote)), label: "vps.example:8443", checked: true),
        ])
    }

    func testARemoteHostOnTheDefaultHTTPSPortStaysAListedRowWhenConnected() throws {
        let origin = try XCTUnwrap(Origin("https://mac.tailnet.ts.net:443"))
        let rows = ServerSwitchChoices.rows(
            hosts: [HostRecord(origin: origin.canonicalKey, label: "MacMini Home")],
            connected: origin,
            localMode: false,
            localAvailable: true,
            ownPorts: ports
        )
        XCTAssertEqual(rows, [
            .thisMac(checked: false),
            .host(origin: origin, label: "MacMini Home", checked: true),
        ])
    }

    func testALocalCapableMacAddsThisMacFirstAndChecksItInLocalMode() throws {
        let rows = ServerSwitchChoices.rows(
            hosts: [record(remote)],
            connected: nil,
            localMode: true,
            localAvailable: true,
            ownPorts: []
        )
        XCTAssertTrue(ServerSwitchChoices.showsSection(rows))
        XCTAssertEqual(rows, [
            .thisMac(checked: true),
            .host(origin: try XCTUnwrap(Origin(remote)), label: "vps.example:8443", checked: false),
        ], "Local mode checks This Mac and never a saved host, even one with the same address shape")
    }

    private let ports: Set<Int> = [61190, 8445]

    func testALoopbackOriginOnAnOwnPortIsThisMacOnlyWhenTheBundledEngineIsAvailable() throws {
        let spellings = [
            "http://127.0.0.1:8445", "https://127.0.0.1:61190", "http://localhost:8445",
            "http://[::1]:8445", "https://localhost:61190",
        ]
        for text in spellings {
            let origin = try XCTUnwrap(Origin(text), text)
            XCTAssertTrue(ServerSwitchChoices.isThisMac(origin, ownPorts: ports, localAvailable: true), text)
            XCTAssertFalse(ServerSwitchChoices.isThisMac(origin, ownPorts: ports, localAvailable: false), text)
            XCTAssertEqual(ServerSwitchChoices.displayLabel(for: origin, saved: "x", ownPorts: ports, localAvailable: true), "This Mac")
            XCTAssertEqual(ServerSwitchChoices.displayLabel(for: origin, saved: "x", ownPorts: ports, localAvailable: false), "x")
        }
    }

    func testADevEngineOnAnotherLoopbackPortIsNotThisMac() throws {
        for text in ["http://127.0.0.1:8543", "http://localhost:9000"] {
            let origin = try XCTUnwrap(Origin(text), text)
            XCTAssertFalse(ServerSwitchChoices.isThisMac(origin, ownPorts: ports, localAvailable: true), text)
            XCTAssertEqual(ServerSwitchChoices.displayLabel(for: origin, saved: "127.0.0.1:8543", ownPorts: ports, localAvailable: true), "127.0.0.1:8543")
        }
    }

    func testAnotherMachineIsNeverThisMacEvenOnAnOwnPort() throws {
        for text in ["https://100.64.1.2:8445", "https://mac.tailnet.ts.net:8445", "https://192.168.1.20:8445"] {
            let origin = try XCTUnwrap(Origin(text), text)
            XCTAssertFalse(ServerSwitchChoices.isThisMac(origin, ownPorts: ports, localAvailable: true), text)
        }
    }

    func testOnlySavedLoopbackHostsOnOwnPortsAreHiddenWhenThisMacIsAvailable() throws {
        let rows = ServerSwitchChoices.rows(
            hosts: [record("http://127.0.0.1:8445"), record("http://localhost:8543"), record("https://mac.tailnet.ts.net:8445")],
            connected: Origin("https://127.0.0.1:61190"),
            localMode: true,
            localAvailable: true,
            ownPorts: ports
        )
        XCTAssertEqual(rows, [
            .thisMac(checked: true),
            .host(origin: try XCTUnwrap(Origin("http://localhost:8543")), label: "localhost:8543", checked: false),
            .host(origin: try XCTUnwrap(Origin("https://mac.tailnet.ts.net:8445")), label: "mac.tailnet.ts.net:8445", checked: false),
        ], "The dev engine and the Tailscale host on the same port stay servers")
    }

    func testASavedLoopbackHostIsKeptWhenThisMacCannotRunTheEngine() throws {
        let rows = ServerSwitchChoices.rows(
            hosts: [record("http://127.0.0.1:8445"), record(remote)],
            connected: Origin("http://127.0.0.1:8445"),
            localMode: false,
            localAvailable: false,
            ownPorts: ports
        )
        XCTAssertEqual(rows, [
            .host(origin: try XCTUnwrap(Origin("http://127.0.0.1:8445")), label: "127.0.0.1:8445", checked: true),
            .host(origin: try XCTUnwrap(Origin(remote)), label: "vps.example:8443", checked: false),
        ])
    }

    func testBeingConnectedToAnOwnPortInExternalModeChecksThisMacButADevEngineDoesNot() throws {
        let own = ServerSwitchChoices.rows(
            hosts: [record(remote)], connected: Origin("http://127.0.0.1:8445"),
            localMode: false, localAvailable: true, ownPorts: ports
        )
        XCTAssertEqual(own.first, .thisMac(checked: true))
        let dev = ServerSwitchChoices.rows(
            hosts: [record("http://127.0.0.1:8543")], connected: Origin("http://127.0.0.1:8543"),
            localMode: false, localAvailable: true, ownPorts: ports
        )
        XCTAssertEqual(dev.first, .thisMac(checked: false))
        XCTAssertEqual(dev.last, .host(origin: try XCTUnwrap(Origin("http://127.0.0.1:8543")), label: "127.0.0.1:8543", checked: true))
    }

    @MainActor
    func testTheConnectedTitleNamesThisMacOnlyForTheEnginesOwnPorts() {
        let raw = AppSessionStatus.Connection.connected("https://127.0.0.1:61190")
        XCTAssertEqual(MenuBarController.statusTitle(for: raw, localAvailable: true, ownPorts: ports), "Connected to This Mac")
        XCTAssertEqual(MenuBarController.statusTitle(for: raw, localAvailable: false, ownPorts: ports), "Connected to https://127.0.0.1:61190")
        let dev = AppSessionStatus.Connection.connected("http://127.0.0.1:8543")
        XCTAssertEqual(MenuBarController.statusTitle(for: dev, localAvailable: true, ownPorts: ports), "Connected to http://127.0.0.1:8543")
        let remoteHost = AppSessionStatus.Connection.connected("https://vps.example:8443")
        XCTAssertEqual(MenuBarController.statusTitle(for: remoteHost, localAvailable: true, ownPorts: ports), "Connected to https://vps.example:8443")
    }

    func testALocalCapableMacWithNoSavedHostHasOneChoiceAndNoSection() {
        let rows = ServerSwitchChoices.rows(hosts: [], connected: nil, localMode: false, localAvailable: true, ownPorts: [])
        XCTAssertFalse(ServerSwitchChoices.showsSection(rows), "One choice is not a switch")
    }

    func testAnOriginThatNoLongerParsesIsNotShown() throws {
        let rows = ServerSwitchChoices.rows(
            hosts: [record("https://vps.example:8443/admin"), record(remote)],
            connected: Origin(remote),
            localMode: false,
            localAvailable: true,
            ownPorts: []
        )
        XCTAssertEqual(rows.count, 2, "The unparsable origin must not become a row")
        XCTAssertEqual(rows.last, .host(origin: try XCTUnwrap(Origin(remote)), label: "vps.example:8443", checked: true))
    }

    func testAHostileLabelIsSanitizedBeforeItBecomesARowTitle() throws {
        let hostile = "Work\nServer\u{202E}evil\u{200B}"
        let rows = ServerSwitchChoices.rows(
            hosts: [record(remote, label: hostile)],
            connected: nil,
            localMode: false,
            localAvailable: true,
            ownPorts: []
        )
        guard case .host(_, let label, _) = try XCTUnwrap(rows.last) else {
            return XCTFail("The saved host row is missing")
        }
        XCTAssertEqual(label, "Work Serverevil", "Line breaks become spaces; bidi and zero-width format characters are removed")
        XCTAssertFalse(label.contains("\n"))
        XCTAssertFalse(label.unicodeScalars.contains { $0.value == 0x202E || $0.value == 0x200B })
    }
}

extension ServerSwitchChoicesTests {
    func testSameDisplayHostWithDifferentSchemesUsesCanonicalOrigins() {
        let keys = ["http://localhost:80", "https://localhost:443"]
        let rows = ServerSwitchChoices.rows(hosts: keys.map { record($0) }, connected: Origin(keys[1]),
                                            localMode: false, localAvailable: false, ownPorts: [])
        XCTAssertEqual(rows.map(\.label), keys)
        XCTAssertEqual(rows.filter(\.current).map(\.label), [keys[1]])
    }

    func testExpandedNamesAndFallbackOriginsCannotBeImpersonatedBySavedLabels() {
        let records = [
            record(remote, label: "Work"),
            record("https://two.example:443", label: "work"),
            record("https://three.example:443", label: "Work (vps.example:8443)"),
            record("https://four.example:443", label: remote),
        ]
        let rows = ServerSwitchChoices.rows(hosts: records, connected: nil, localMode: false,
                                            localAvailable: false, ownPorts: [])
        XCTAssertEqual(rows.map(\.label), [remote, "work (two.example)", records[2].origin, records[3].origin])
    }

    func testRowsWithTheSameLabelGainTheirOriginToStayApart() throws {
        let other = "https://second.example:8443"
        let rows = ServerSwitchChoices.rows(
            hosts: [
                HostRecord(origin: remoteOrigin, label: "Work"),
                HostRecord(origin: other, label: "Work"),
            ],
            connected: nil,
            localMode: false,
            localAvailable: false,
            ownPorts: []
        )
        XCTAssertEqual(rows.compactMap(label), [
            "Work (vps.example:8443)",
            "Work (second.example:8443)",
        ])
    }

    func testAHostNamedLikeThisMacGainsItsOriginWhenThisMacIsOffered() throws {
        let rows = ServerSwitchChoices.rows(
            hosts: [HostRecord(origin: remoteOrigin, label: "This Mac")],
            connected: nil,
            localMode: false,
            localAvailable: true,
            ownPorts: []
        )
        XCTAssertEqual(rows.compactMap(label), ["This Mac (vps.example:8443)"])
    }

    private var remoteOrigin: String { "https://vps.example:8443" }

    private func label(_ row: ServerSwitchChoices.Row) -> String? {
        if case .host(_, let label, _) = row { return label }
        return nil
    }
}

/// The tray's request reaches the connection screen even when its view must be
/// rebuilt: the request waits in the queue until a view takes it.
@MainActor
final class ServerSwitchQueueTests: XCTestCase {
    func testTheTrayActionQueuesItsRequestBeforeItPostsAndPresentsFirst() throws {
        let queue = ServerSwitchQueue()
        var presented = 0
        let expectation = expectation(forNotification: .ciaobotSwitchServer, object: nil)
        let action = ConnectionMenuActions.switchServer(present: { presented += 1; return true }, queue: queue)

        action(.thisMac)

        wait(for: [expectation], timeout: 1)
        XCTAssertEqual(presented, 1)
        XCTAssertEqual(queue.take(), .thisMac)
        XCTAssertNil(queue.take(), "A request is taken once")
    }

    func testAFailedPresentationQueuesNothing() {
        let queue = ServerSwitchQueue()
        let action = ConnectionMenuActions.switchServer(present: { false }, queue: queue)

        action(.thisMac)

        XCTAssertNil(queue.take())
    }

    func testTheLatestRequestWinsBeforeItIsTaken() throws {
        let queue = ServerSwitchQueue()
        queue.enqueue(.thisMac)
        queue.enqueue(.host(try XCTUnwrap(Origin("https://vps.example:8443"))))

        XCTAssertEqual(queue.take(), .host(try XCTUnwrap(Origin("https://vps.example:8443"))))
    }
}

/// The tray's rows as menu items. Every fixture is injected: no row probes,
/// fetches, or touches the operator's real saved hosts or status item.
@MainActor
final class ServerSwitchMenuTests: XCTestCase {
    private final class FakeHosts: HostListStoring {
        var hosts: [HostRecord]
        init(_ hosts: [HostRecord]) { self.hosts = hosts }
        func add(_ origin: Origin) {}
        func remove(_ origin: Origin) {}
        func rename(_ origin: Origin, label: String) {}
    }

    private final class FakeStatusItem: MenuBarStatusItem {
        var title: String?
        var image: NSImage?
        var toolTip: String?
        var menu: NSMenu?
        var isVisible = false
        func remove() {}
    }

    private final class FakeStatusItemFactory: StatusItemFactory {
        func makeStatusItem(length: CGFloat) -> MenuBarStatusItem { FakeStatusItem() }
    }

    private let local = "http://127.0.0.1:8443"
    private let remote = "https://vps.example:8443"

    private func makeController(
        hosts: [HostRecord],
        connected: String? = nil,
        localMode: Bool = false,
        localAvailable: Bool = false,
        requests: @escaping (ServerSwitchRequest) -> Void = { _ in },
        openWindow: @escaping () -> Void = {}
    ) throws -> MenuBarController {
        let status = AppSessionStatus()
        if let connected {
            status.reportConnected(try XCTUnwrap(Origin(connected)))
        }
        let controller = MenuBarController(
            status: status,
            statusItemFactory: FakeStatusItemFactory(),
            openWindow: openWindow,
            quit: {},
            changeHost: {},
            localEngineMode: localMode,
            hosts: FakeHosts(hosts),
            localEngineAvailable: localAvailable,
            serverSwitch: requests
        )
        controller.start()
        return controller
    }

    private func serverRows(_ controller: MenuBarController) -> [NSMenuItem] {
        (controller.menu?.items ?? []).filter {
            $0.action == #selector(MenuBarController.selectServer(_:))
        }
    }

    private func record(_ origin: String, label: String? = nil) -> HostRecord {
        HostRecord(origin: origin, label: label ?? HostRecord.defaultLabel(for: origin))
    }

    func testTheSectionIsHiddenWithOneHostAndNoLocalEngine() throws {
        let controller = try makeController(hosts: [record(remote)], connected: remote)
        XCTAssertEqual(serverRows(controller).count, 0)
    }

    func testTwoHostsShowTwoRowsWithTheConnectedOneChecked() throws {
        let controller = try makeController(
            hosts: [record(local), record(remote)],
            connected: remote
        )
        let rows = serverRows(controller)
        XCTAssertEqual(rows.map(\.title), ["127.0.0.1:8443", "vps.example:8443"])
        XCTAssertEqual(rows.map(\.state), [.off, .on])
    }

    func testALocalCapableMacShowsThisMacFirstWithItsCheckmark() throws {
        let controller = try makeController(
            hosts: [record(remote)],
            connected: nil,
            localMode: true,
            localAvailable: true
        )
        let rows = serverRows(controller)
        XCTAssertEqual(rows.map(\.title), ["This Mac", "vps.example:8443"])
        XCTAssertEqual(rows.map(\.state), [.on, .off])
    }

    func testClickingAnExternalRowRequestsItsSwitchOnceAndOpensNothingItself() throws {
        var requests: [ServerSwitchRequest] = []
        var opened = 0
        let controller = try makeController(
            hosts: [record(local), record(remote)],
            connected: local,
            requests: { requests.append($0) },
            openWindow: { opened += 1 }
        )
        let row = try XCTUnwrap(serverRows(controller).last)

        controller.selectServer(row)

        XCTAssertEqual(requests, [.host(try XCTUnwrap(Origin(remote)))])
        XCTAssertEqual(opened, 0, "Presenting the window is the request's job, not the row's")
    }

    func testClickingThisMacRequestsThisMac() throws {
        var requests: [ServerSwitchRequest] = []
        let controller = try makeController(
            hosts: [record(remote)],
            connected: remote,
            localAvailable: true,
            requests: { requests.append($0) }
        )
        let row = try XCTUnwrap(serverRows(controller).first)

        controller.selectServer(row)

        XCTAssertEqual(requests, [.thisMac])
    }

    func testOpeningTheMenuNeverRequestsASwitchOrChangesTheRows() throws {
        var requests: [ServerSwitchRequest] = []
        let controller = try makeController(
            hosts: [record(local), record(remote)],
            connected: remote,
            localAvailable: true,
            requests: { requests.append($0) }
        )
        let before = serverRows(controller).map(\.title)

        controller.menuWillOpen(try XCTUnwrap(controller.menu))

        XCTAssertEqual(requests, [])
        XCTAssertEqual(serverRows(controller).map(\.title), before)
    }

    func testAHostileLabelBecomesOneSanitizedRow() throws {
        let controller = try makeController(
            hosts: [record(remote, label: "Work\nServer\u{202E}evil")],
            localAvailable: true
        )
        let titles = serverRows(controller).map(\.title)
        XCTAssertEqual(titles, ["This Mac", "Work Serverevil"])
    }
}
