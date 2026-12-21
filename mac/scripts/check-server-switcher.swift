// Compile with ServerSwitcher.swift only (see docs/reference.md). A real
// SwiftUI toolbar with inert fixtures: no app delegate, engine or WebKit.
import SwiftUI

struct Origin: Equatable { let canonicalKey: String }
enum ServerSwitchRequest: Equatable { case thisMac, host(Origin) }
enum ServerSwitchChoices {
    static let thisMacLabel = "This Mac"
    enum Row: Equatable {
        case thisMac(checked: Bool)
        case host(origin: Origin, label: String, checked: Bool)
    }
}

@main
struct SwitcherCheck: App {
    var body: some Scene {
        Window("Ciaobot", id: "check") { Fixture() }
            .defaultSize(width: 1000, height: 160)
    }
}

private struct Fixture: View {
    @State private var wide = false
    @State private var requests: [ServerSwitchRequest] = []
    @State private var sample = "wide"
    private let mini = Origin(canonicalKey: "https://mini.example:443")

    var body: some View {
        Color(nsColor: .windowBackgroundColor)
            .frame(minWidth: 480, minHeight: 100)
            .onGeometryChange(for: Bool.self) { $0.size.width > 800 } action: { wide = $0 }
            .toolbar {
                ServerSwitcher(rows: [
                    .thisMac(checked: sample == "wide"),
                    .host(origin: mini, label: sample == "long" ? "Mac mini in the home office upstairs" : "Mac mini",
                          checked: sample != "wide" && sample != "offline"),
                ], wide: wide, busy: false, offersThisMac: sample != "offline",
                   select: { requests.append($0) }, manage: { fatalError("Unexpected gear activation") })
            }
            .task { await run() }
    }

    @MainActor
    private func run() async {
        NSApp.appearance = NSAppearance(named: .darkAqua)
        for _ in 0..<50 where NSApp.windows.first(where: { $0.title == "Ciaobot" }) == nil {
            try? await Task.sleep(for: .milliseconds(50))
        }
        guard let window = NSApp.windows.first(where: { $0.title == "Ciaobot" }),
              let frame = window.contentView?.superview else { fatalError("Missing fixture window") }
        for (name, width) in [("wide", 1000), ("narrow", 480), ("long", 900), ("offline", 800), ("wide", 801)] {
            sample = name
            window.setContentSize(NSSize(width: width, height: 120))
            try? await Task.sleep(for: .milliseconds(500))
            frame.layoutSubtreeIfNeeded()
            window.display()
            guard let bar = window.toolbar?.items.first?.view, bar.window === window else {
                fatalError("Toolbar overflowed at \(width)")
            }
            let box = bar.convert(bar.bounds, to: nil)
            precondition(frame.bounds.contains(box) && box.width == (name == "wide" ? 370 : 206),
                         "Wrong or clipped toolbar at \(width): \(box)")
            let rep = frame.bitmapImageRepForCachingDisplay(in: frame.bounds)!
            frame.cacheDisplay(in: frame.bounds, to: rep)
            let file = URL(fileURLWithPath: "switch-\(name)-\(width).png")
            try! rep.representation(using: .png, properties: [:])!.write(to: file)
            if width == 1000 {
                await checkKeys(window, bar: bar)
            } else {
                precondition(requests == [.host(mini), .host(mini)], "Resize activated a server")
            }
        }
        print("Server switcher: resize, arrow focus and explicit activation passed")
        exit(0)
    }

    @MainActor
    private func checkKeys(_ window: NSWindow, bar: NSView) async {
        // Deliver directly to the fixture, never the foreground application.
        @MainActor func press(_ text: String, _ code: UInt16) async {
            let event = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
                                       timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                       context: nil, characters: text, charactersIgnoringModifiers: text,
                                       isARepeat: false, keyCode: code)!
            window.sendEvent(event)
            try? await Task.sleep(for: .milliseconds(120))
        }
        let stops = bar.subviews.filter(\.acceptsFirstResponder).sorted { $0.frame.minX < $1.frame.minX }
        precondition(stops.count >= 2 && window.makeFirstResponder(stops[0]))
        try? await Task.sleep(for: .milliseconds(120))
        await press("\u{f703}", 124)
        precondition(window.firstResponder === stops[1] && requests.isEmpty)
        await press("\u{f702}", 123)
        precondition(window.firstResponder === stops[0] && requests.isEmpty)
        await press("\u{f703}", 124)
        await press("\r", 36)
        precondition(requests == [.host(mini)])
        await press(" ", 49)
        precondition(requests == [.host(mini), .host(mini)])
    }
}
