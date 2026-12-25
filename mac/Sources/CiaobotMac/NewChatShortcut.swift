import CiaobotWidgetData
import Foundation
import Carbon.HIToolbox

/// One system-wide key chord in Carbon's terms.
struct HotKeyChord: Equatable {
    let keyCode: UInt32
    let carbonModifiers: UInt32
}

/// The global New Chat shortcut choices. Every chord is Command+Option; macOS
/// keeps ⌥⌘Space for the Finder search window, so it is deliberately absent.
/// The choice is stored per Mac in `UserDefaults.standard`.
enum NewChatShortcut: String, CaseIterable {
    case optionCommandK = "option-command-k"
    case optionCommandJ = "option-command-j"
    case optionCommandN = "option-command-n"
    case off

    /// The one place the default chord is named.
    static let defaultShortcut: NewChatShortcut = .optionCommandK
    static let defaultsKey = "CiaobotNewChatShortcut"

    /// Nil for `.off`: nothing is registered.
    var chord: HotKeyChord? {
        let modifiers = UInt32(cmdKey | optionKey)
        switch self {
        case .optionCommandK: return HotKeyChord(keyCode: UInt32(kVK_ANSI_K), carbonModifiers: modifiers)
        case .optionCommandJ: return HotKeyChord(keyCode: UInt32(kVK_ANSI_J), carbonModifiers: modifiers)
        case .optionCommandN: return HotKeyChord(keyCode: UInt32(kVK_ANSI_N), carbonModifiers: modifiers)
        case .off: return nil
        }
    }

    var title: String {
        switch self {
        case .optionCommandK: return "⌥⌘K"
        case .optionCommandJ: return "⌥⌘J"
        case .optionCommandN: return "⌥⌘N"
        case .off: return tr("Off")
        }
    }

    /// An absent or unknown stored value reads as the default.
    static func stored(in defaults: UserDefaults) -> NewChatShortcut {
        defaults.string(forKey: defaultsKey).flatMap(NewChatShortcut.init(rawValue:)) ?? defaultShortcut
    }
}

@MainActor
protocol GlobalHotKeyRegistering: AnyObject {
    /// Registers the app's one chord, replacing any earlier one. False when macOS refuses it.
    func register(_ chord: HotKeyChord, onPress: @escaping @MainActor () -> Void) -> Bool
    func unregister()
}

/// The production registrar: Carbon's `RegisterEventHotKey`, which needs no
/// Accessibility or Input Monitoring permission. Constructed only in
/// `AppDelegate`'s production branch; no test ever registers a real hotkey.
@MainActor
final class CarbonHotKeyRegistrar: GlobalHotKeyRegistering {
    /// The one hotkey this app registers: signature 'CBNC', id 1.
    nonisolated static let hotKeyID = EventHotKeyID(signature: 0x4342_4E43, id: 1)
    private var hotKey: EventHotKeyRef?
    private var handler: EventHandlerRef?
    private var onPress: (@MainActor () -> Void)?

    /// Registers nothing and installs no handler until the first `register`.
    init() {}

    func register(_ chord: HotKeyChord, onPress: @escaping @MainActor () -> Void) -> Bool {
        unregister()
        self.onPress = onPress
        if handler == nil {
            var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
            // The registrar lives for the app's lifetime, so the unretained
            // pointer stays valid for as long as the handler is installed.
            let status = InstallEventHandler(GetApplicationEventTarget(), { _, event, userData in
                // Another hotkey in this process is not ours to toggle on.
                guard let userData,
                      CarbonHotKeyRegistrar.isOwnHotKey(CarbonHotKeyRegistrar.pressedHotKeyID(of: event)) else {
                    return OSStatus(eventNotHandledErr)
                }
                let registrar = Unmanaged<CarbonHotKeyRegistrar>.fromOpaque(userData).takeUnretainedValue()
                MainActor.assumeIsolated { registrar.onPress?() }
                return noErr
            }, 1, &spec, Unmanaged.passUnretained(self).toOpaque(), &handler)
            guard status == noErr else { return false }
        }
        var ref: EventHotKeyRef?
        let status = RegisterEventHotKey(
            chord.keyCode, chord.carbonModifiers,
            Self.hotKeyID,
            GetApplicationEventTarget(), 0, &ref
        )
        guard status == noErr, let ref else { return false }
        hotKey = ref
        return true
    }

    func unregister() {
        if let hotKey { UnregisterEventHotKey(hotKey) }
        hotKey = nil
    }

    /// True only for this app's own hotkey: a press of any other registered
    /// hotkey (or an event whose ID cannot be read) is passed on untouched.
    nonisolated static func isOwnHotKey(_ id: EventHotKeyID?) -> Bool {
        guard let id else { return false }
        return id.signature == hotKeyID.signature && id.id == hotKeyID.id
    }

    /// The pressed hotkey's ID, read from the event's direct object.
    nonisolated private static func pressedHotKeyID(of event: EventRef?) -> EventHotKeyID? {
        guard let event else { return nil }
        var id = EventHotKeyID()
        let status = GetEventParameter(
            event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID),
            nil, MemoryLayout<EventHotKeyID>.size, nil, &id
        )
        return status == noErr ? id : nil
    }
}

/// What the tray and the window read and change.
@MainActor
protocol NewChatShortcutControlling: AnyObject {
    var shortcut: NewChatShortcut { get }
    /// True when macOS refused the chosen chord, e.g. another app holds it.
    var registrationFailed: Bool { get }
    func setShortcut(_ shortcut: NewChatShortcut)
}

/// Owns the registrar and the stored choice.
@MainActor
final class NewChatShortcutController: NewChatShortcutControlling {
    private let defaults: UserDefaults
    private let registrar: GlobalHotKeyRegistering
    private let onPress: @MainActor () -> Void
    private(set) var shortcut: NewChatShortcut
    private(set) var registrationFailed = false

    init(defaults: UserDefaults, registrar: GlobalHotKeyRegistering, onPress: @escaping @MainActor () -> Void) {
        self.defaults = defaults
        self.registrar = registrar
        self.onPress = onPress
        self.shortcut = NewChatShortcut.stored(in: defaults)
    }

    /// Registers the stored chord; `.off` registers nothing.
    func start() {
        apply()
    }

    func stop() {
        registrar.unregister()
    }

    func setShortcut(_ shortcut: NewChatShortcut) {
        defaults.set(shortcut.rawValue, forKey: NewChatShortcut.defaultsKey)
        self.shortcut = shortcut
        apply()
    }

    private func apply() {
        registrar.unregister()
        if let chord = shortcut.chord {
            registrationFailed = !registrar.register(chord, onPress: onPress)
        } else {
            registrationFailed = false
        }
    }
}
