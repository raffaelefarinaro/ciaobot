import CiaobotWidgetData
import Combine
import Foundation
import WidgetKit

@MainActor
final class WidgetFeed {
    private let file: URL
    private let reload: () -> Void
    private let defaults: UserDefaults
    private static let workspacePreference = "CiaobotWidgetWorkspaces"
    private var subscriptions = Set<AnyCancellable>()
    private var currentOrigin: String?
    private var currentList: ChatListState?
    private var currentActivity: ChatActivityState?
    private var appWorkspace: String?
    private var routeKey: UUID?
    private var published: WidgetSnapshot?
    private(set) var displayedWorkspace: String?

    init?(file: URL? = WidgetSnapshot.file(), defaults: UserDefaults = .standard, reload: @escaping () -> Void = {
        WidgetCenter.shared.reloadTimelines(ofKind: WidgetSnapshot.kind)
    }) {
        guard let file else { return nil }
        self.file = file
        self.defaults = defaults
        self.reload = reload
    }

    func start(list: ChatListProviding, activity: ChatActivityProviding, session: AppSessionStatus) {
        guard subscriptions.isEmpty else { return }
        list.statePublisher.combineLatest(activity.statePublisher, session.$connection)
            .sink { [weak self, weak session] list, activity, _ in
                self?.update(list: list, activity: activity, origin: session?.currentOrigin?.canonicalKey)
                session?.readWidgetWorkspace { name in
                    guard let self, self.appWorkspace != name else { return }
                    self.appWorkspace = name
                    self.publishCurrent()
                }
            }
            .store(in: &subscriptions)
    }

    func stop() {
        subscriptions.removeAll()
        currentOrigin = nil
        currentList = nil
        currentActivity = nil
        displayedWorkspace = nil
        appWorkspace = nil
        routeKey = nil
        publish(.init(status: .closed))
    }

    func accepts(_ key: UUID, origin: Origin?, chatID: String? = nil) -> Bool {
        guard let published, published.routeKey == key, currentOrigin == origin?.canonicalKey,
              published.visibleContent(at: .now).status == .ready else { return false }
        if let chatID { return published.content.rows.contains { $0.id == chatID } }
        return true
    }

    var workspaceChoices: [String] {
        guard case .loaded(let list) = currentList, list.origin == currentOrigin else { return [] }
        return list.widgetWorkspaces.map(\.name)
    }

    var selectedWorkspace: String? {
        guard let currentOrigin,
              let name = defaults.dictionary(forKey: Self.workspacePreference)?[currentOrigin] as? String,
              workspaceChoices.contains(name) else { return nil }
        return name
    }

    func selectWorkspace(_ name: String?) {
        guard let currentOrigin else { return }
        if let name, !workspaceChoices.contains(name) { return }
        var selections = defaults.dictionary(forKey: Self.workspacePreference) ?? [:]
        selections[currentOrigin] = name
        defaults.set(selections, forKey: Self.workspacePreference)
        publishCurrent()
    }

    private func update(list: ChatListState, activity: ChatActivityState, origin: String?) {
        if origin != currentOrigin {
            currentOrigin = origin
            routeKey = nil
            appWorkspace = nil
        }
        currentList = list
        currentActivity = activity
        publishCurrent()
    }

    private func publishCurrent() {
        let content: WidgetContent
        var workspace: WidgetWorkspaceFeed?
        switch currentList {
        case .loaded(let list) where list.origin == currentOrigin:
            let preferred = selectedWorkspace ?? appWorkspace
            workspace = list.widgetWorkspaces.first { $0.name == preferred } ?? list.widgetWorkspaces.first
            content = Self.content(list, activity: currentActivity, workspace: workspace)
        case .unavailable(.notSignedIn):
            content = .init(status: .signedOut)
        case .unavailable:
            content = .init(status: .unavailable)
        default:
            content = .init(status: .connecting)
        }
        if displayedWorkspace != workspace?.name { routeKey = nil }
        displayedWorkspace = workspace?.name
        routeKey = content.status == .ready ? routeKey ?? UUID() : nil
        publish(content)
    }

    private func publish(_ content: WidgetContent) {
        let snapshot = WidgetSnapshot(content: content, routeKey: routeKey, updatedAt: Date())
        do {
            try JSONEncoder().encode(snapshot).write(to: file, options: .atomic)
        } catch {
            // Invalidate the old cache when possible; a failed write must
            // never extend its lease or prevent the next update from retrying.
            try? FileManager.default.removeItem(at: file)
            published = nil
            reload()
            return
        }
        let changed = published?.content != content || published?.routeKey != routeKey
        published = snapshot
        if changed {
            reload()
        }
    }

    nonisolated static func content(_ list: ChatListSnapshot, activity: ChatActivityState?,
                                    workspace: WidgetWorkspaceFeed? = nil) -> WidgetContent {
        let chats = workspace?.chats ?? list.chats
        let scopedList = ChatListSnapshot(origin: list.origin, chats: chats, attentionCount: nil,
                                          fetchedAt: list.fetchedAt)
        let sections = TrayChatList.sections(snapshot: scopedList, activity: activity)
        let needsYou = sections.first { $0.tier == .needsYou }?.rows.map(\.chat) ?? []
        let working = sections.first { $0.tier == .working }?.rows.map(\.chat) ?? []
        var seen = Set((needsYou + working).map(\.chatID))
        let recent = chats.sorted { $0.lastActivityAt > $1.lastActivityAt }
            .filter { seen.insert($0.chatID).inserted }
        func rows(_ chats: [MenubarChat], section: WidgetChat.Section) -> [WidgetChat] {
            chats.lazy.filter { WidgetLink.isValidChatID($0.chatID) }.prefix(2).map { chat in
                let title = MenuTextSanitizer.sanitize(
                    chat.title, limit: 96, fallback: "Untitled chat"
                )
                let project = chat.projectName.map { MenuTextSanitizer.sanitize($0, limit: 48, fallback: "") }
                return WidgetChat(id: chat.chatID, title: title, section: section, project: project)
            }
        }
        let label = workspace?.name ?? (list.multipleWorkspaces || TrayChatList.servesMultipleWorkspaces(list)
            ? nil : chats.first?.workspace)
        return WidgetContent(
            status: .ready, workspace: label.map { MenuTextSanitizer.sanitize($0, limit: 48, fallback: "Workspace") },
            rows: rows(needsYou, section: .needsYou) + rows(working, section: .working) + rows(recent, section: .recent),
            workingKnown: activity?.isLive(for: list.origin) == true,
            color: workspace?.color
        )
    }
}
