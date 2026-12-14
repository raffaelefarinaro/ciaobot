import XCTest
import Carbon.HIToolbox

@testable import CiaobotMac

/// Records registrations instead of touching Carbon, so no test ever holds a
/// real system-wide hotkey.
@MainActor
private final class FakeHotKeyRegistrar: GlobalHotKeyRegistering {
    enum Call: Equatable {
        case register(HotKeyChord)
        case unregister
    }

    var result = true
    private(set) var calls: [Call] = []
    private(set) var onPress: (@MainActor () -> Void)?

    var registered: [HotKeyChord] {
        calls.compactMap { if case .register(let chord) = $0 { return chord } else { return nil } }
    }

    func register(_ chord: HotKeyChord, onPress: @escaping @MainActor () -> Void) -> Bool {
        calls.append(.register(chord))
        self.onPress = onPress
        return result
    }

    func unregister() {
        calls.append(.unregister)
    }
}

@MainActor
final class NewChatShortcutTests: XCTestCase {
    private let commandOption = UInt32(cmdKey | optionKey)

    private func makeDefaults() throws -> UserDefaults {
        try XCTUnwrap(UserDefaults(suiteName: UUID().uuidString))
    }

    func testDefaultIsOptionCommandK() {
        XCTAssertEqual(NewChatShortcut.defaultShortcut, .optionCommandK)
        XCTAssertEqual(
            NewChatShortcut.defaultShortcut.chord,
            HotKeyChord(keyCode: UInt32(kVK_ANSI_K), carbonModifiers: UInt32(cmdKey | optionKey))
        )
    }

    func testEveryPresetIsCommandOptionAndDistinct() {
        let chords = NewChatShortcut.allCases.filter { $0 != .off }.compactMap(\.chord)
        XCTAssertEqual(chords.count, NewChatShortcut.allCases.count - 1)
        for chord in chords {
            XCTAssertEqual(chord.carbonModifiers, commandOption)
        }
        XCTAssertEqual(Set(chords.map(\.keyCode)).count, chords.count)
        XCTAssertNil(NewChatShortcut.off.chord)
        XCTAssertEqual(NewChatShortcut.allCases.map(\.title), ["⌥⌘K", "⌥⌘J", "⌥⌘N", "Off"])
    }

    func testAbsentOrUnknownStoredValueReadsAsDefault() throws {
        let defaults = try makeDefaults()
        XCTAssertEqual(NewChatShortcut.stored(in: defaults), .optionCommandK)
        defaults.set("bogus", forKey: NewChatShortcut.defaultsKey)
        XCTAssertEqual(NewChatShortcut.stored(in: defaults), .optionCommandK)
        defaults.set("off", forKey: NewChatShortcut.defaultsKey)
        XCTAssertEqual(NewChatShortcut.stored(in: defaults), .off)
    }

    func testStartRegistersTheStoredChoiceOnce() throws {
        let registrar = FakeHotKeyRegistrar()
        let controller = NewChatShortcutController(defaults: try makeDefaults(), registrar: registrar, onPress: {})
        controller.start()
        XCTAssertEqual(registrar.registered, [NewChatShortcut.defaultShortcut.chord!])
        XCTAssertEqual(registrar.registered.first?.keyCode, UInt32(kVK_ANSI_K))
        XCTAssertFalse(controller.registrationFailed)
    }

    func testOffRegistersNothing() throws {
        let defaults = try makeDefaults()
        defaults.set("off", forKey: NewChatShortcut.defaultsKey)
        let registrar = FakeHotKeyRegistrar()
        let controller = NewChatShortcutController(defaults: defaults, registrar: registrar, onPress: {})
        controller.start()
        XCTAssertEqual(controller.shortcut, .off)
        XCTAssertTrue(registrar.registered.isEmpty)
        XCTAssertFalse(controller.registrationFailed)
    }

    func testSetShortcutPersistsAndReRegisters() throws {
        let defaults = try makeDefaults()
        let registrar = FakeHotKeyRegistrar()
        let controller = NewChatShortcutController(defaults: defaults, registrar: registrar, onPress: {})
        controller.start()
        let before = registrar.calls.count
        controller.setShortcut(.optionCommandJ)
        XCTAssertEqual(defaults.string(forKey: "CiaobotNewChatShortcut"), "option-command-j")
        XCTAssertEqual(controller.shortcut, .optionCommandJ)
        XCTAssertEqual(Array(registrar.calls[before...]), [
            .unregister,
            .register(NewChatShortcut.optionCommandJ.chord!),
        ])
        let next = NewChatShortcutController(defaults: defaults, registrar: FakeHotKeyRegistrar(), onPress: {})
        XCTAssertEqual(next.shortcut, .optionCommandJ)
    }

    func testRefusedRegistrationIsReportedAndClearedByAnotherChoice() throws {
        let registrar = FakeHotKeyRegistrar()
        registrar.result = false
        let controller = NewChatShortcutController(defaults: try makeDefaults(), registrar: registrar, onPress: {})
        controller.start()
        XCTAssertTrue(controller.registrationFailed)
        registrar.result = true
        controller.setShortcut(.optionCommandN)
        XCTAssertFalse(controller.registrationFailed)
        registrar.result = false
        controller.setShortcut(.optionCommandK)
        XCTAssertTrue(controller.registrationFailed)
        controller.setShortcut(.off)
        XCTAssertFalse(controller.registrationFailed)
    }

    func testPressRunsTheHandler() throws {
        var presses = 0
        let registrar = FakeHotKeyRegistrar()
        let controller = NewChatShortcutController(
            defaults: try makeDefaults(), registrar: registrar, onPress: { presses += 1 }
        )
        controller.start()
        XCTAssertEqual(presses, 0)
        try XCTUnwrap(registrar.onPress)()
        XCTAssertEqual(presses, 1)
    }

    func testOnlyOurHotKeyIDTriggersThePress() {
        let ours = CarbonHotKeyRegistrar.hotKeyID
        XCTAssertTrue(CarbonHotKeyRegistrar.isOwnHotKey(ours))
        XCTAssertFalse(CarbonHotKeyRegistrar.isOwnHotKey(EventHotKeyID(signature: ours.signature, id: ours.id + 1)))
        XCTAssertFalse(CarbonHotKeyRegistrar.isOwnHotKey(EventHotKeyID(signature: 0x5858_5858, id: ours.id)))
        XCTAssertFalse(CarbonHotKeyRegistrar.isOwnHotKey(nil), "An event without a readable hotkey ID never toggles.")
    }

    func testStopUnregisters() throws {
        let registrar = FakeHotKeyRegistrar()
        let controller = NewChatShortcutController(defaults: try makeDefaults(), registrar: registrar, onPress: {})
        controller.start()
        controller.stop()
        XCTAssertEqual(registrar.calls.last, .unregister)
    }
}
