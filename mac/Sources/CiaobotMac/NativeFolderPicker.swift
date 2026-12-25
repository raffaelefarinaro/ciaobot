import AppKit
import CiaobotWidgetData

/// Path selection only. No workspace, grant writer or engine action is involved.
@MainActor
enum NativeFolderPicker {
    private static var panelOpen = false

    static func present(_ completion: @escaping (URL?) -> Void) {
        guard !panelOpen else { return completion(nil) }
        panelOpen = true
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = false
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = true
        panel.resolvesAliases = true
        panel.prompt = tr("Choose Folder")
        panel.begin { response in
            panelOpen = false
            completion(response == .OK ? panel.url : nil)
        }
    }
}
