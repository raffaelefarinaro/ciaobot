import AppKit
import Combine
import CiaobotWidgetData
import SwiftUI

/// Only control state crosses into the floating window. Never put a chat
/// title, transcript or the text being spoken on top of another app.
struct BackgroundVoiceControls: View {
    @ObservedObject private var language = InterfaceLanguage.shared
    let dictating: Bool
    let paused: Bool
    let canPause: Bool
    let showSource: () -> Void
    let toggle: () -> Void
    let stop: () -> Void

    private let accent = Color(red: 0.985, green: 0.573, blue: 0.235)
    private let ink = Color(red: 0.122, green: 0.133, blue: 0.251)

    var body: some View {
        HStack(spacing: 6) {
            Button(action: showSource) {
                HStack(spacing: 11) {
                    Image(systemName: dictating ? (paused ? "mic.slash" : "mic") : "speaker.wave.2")
                        .font(.system(size: 21, weight: .medium))
                        .foregroundStyle(paused ? Color.secondary : accent)
                        .frame(width: 28)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(dictating ? tr("Dictating") : tr("Reading aloud"))
                            .font(.system(size: 15, weight: .semibold))
                        Text(paused ? tr("Paused") : "Ciaobot")
                            .font(.system(size: 13))
                            .foregroundStyle(.white.opacity(0.76))
                    }
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
                }
                .padding(.leading, 6)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .help(tr("Open Ciaobot"))
            Button(action: toggle) {
                Image(systemName: paused ? "play.fill" : "pause.fill")
                    .frame(width: 44, height: 44)
                    .background(.white.opacity(0.12), in: RoundedRectangle(cornerRadius: 14))
                    .contentShape(Rectangle())
            }
            .disabled(!canPause)
            .accessibilityLabel(paused ? tr("Resume") : tr("Pause"))
            .help(paused ? tr("Resume") : tr("Pause"))
            Button(action: stop) {
                Image(systemName: "stop.fill")
                    .foregroundStyle(ink)
                    .frame(width: 44, height: 44)
                    .background(accent, in: RoundedRectangle(cornerRadius: 14))
                    .contentShape(Rectangle())
            }
            .accessibilityLabel(tr("Stop"))
            .help(tr("Stop"))
        }
        .buttonStyle(.plain)
        .font(.system(size: 17))
        .foregroundStyle(.white)
        .padding(9)
        .frame(width: 328, height: 62)
        .background(ink, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .environment(\.colorScheme, .dark)
    }
}

struct VoicePanelPlacement {
    private var lastVisibleFrame: NSRect?

    mutating func origin(pointer: NSPoint, screens: [(frame: NSRect, visible: NSRect)],
                         fallback: NSRect?, width: CGFloat) -> NSPoint? {
        let target = screens.first { NSMouseInRect(pointer, $0.frame, false) }?.visible
        // Preserve manual dragging until the pointer changes displays.
        guard let visible = target ?? fallback, visible != lastVisibleFrame else { return nil }
        lastVisibleFrame = visible
        return NSPoint(x: visible.midX - width / 2, y: visible.minY + QuickPanelLayout.bottomInset)
    }
}

@MainActor
final class BackgroundVoicePanel: NSPanel {
    private var placement = VoicePanelPlacement()
    private var tracking: AnyCancellable?

    private final class Content: NSHostingView<BackgroundVoiceControls> {
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    }

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    init(controls: BackgroundVoiceControls) {
        let content = Content(rootView: controls)
        super.init(contentRect: NSRect(origin: .zero, size: content.fittingSize),
                   styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        contentView = content
        isReleasedWhenClosed = false
        canHide = false
        hidesOnDeactivate = false
        level = .floating
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        isMovableByWindowBackground = true
    }

    func present() {
        followPointer()
        orderFrontRegardless()
        tracking = Timer.publish(every: 0.15, on: .main, in: .common)
            .autoconnect().sink { [weak self] _ in self?.followPointer() }
    }

    override func orderOut(_ sender: Any?) {
        tracking = nil
        super.orderOut(sender)
    }

    private func followPointer() {
        guard NSEvent.pressedMouseButtons == 0 || !isVisible else { return }
        if let origin = placement.origin(pointer: NSEvent.mouseLocation,
                                         screens: NSScreen.screens.map { ($0.frame, $0.visibleFrame) },
                                         fallback: NSScreen.main?.visibleFrame, width: frame.width) {
            setFrameOrigin(origin)
        }
    }

    func update(_ controls: BackgroundVoiceControls) {
        (contentView as? Content)?.rootView = controls
    }
}
