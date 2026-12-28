import CiaobotWidgetData
import Combine
import Foundation
import WidgetKit

struct PinnedWidgetDestination: Equatable {
    enum Action: Equatable { case chat(String), task(String, String?), newChat(String?) }
    let origin: Origin
    let expiresAt: Date
    let action: Action

    init?(origin: Origin, link: WidgetLink, snapshot: WidgetSnapshot, now: Date = Date()) {
        let content = snapshot.visibleContent(at: now)
        if case .tasks(let id, let key) = link,
           let scoped = content.workspaceBoards?.first(where: { $0.routeKey == key }),
           let tasks = scoped.tasks, tasks.workspace == scoped.name, tasks.containsDestination(id) {
            self.origin = origin
            self.expiresAt = snapshot.expiresAt
            self.action = .task(tasks.workspace, id)
            return
        }
        guard content.status == .ready else { return nil }
        switch link {
        case .chat(let id, let key) where key == snapshot.routeKey && content.rows.contains(where: { $0.id == id }):
            action = .chat(id)
        case .tasks(let id, let key) where key == snapshot.routeKey:
            guard let tasks = content.tasks, tasks.containsDestination(id) else { return nil }
            action = .task(tasks.workspace, id)
        case .newChat(let key) where key == snapshot.routeKey: action = .newChat(content.workspace)
        default: return nil
        }
        self.origin = origin
        expiresAt = snapshot.expiresAt
    }
}

@MainActor
final class WidgetFeed {
    private let localAvailable: Bool
    private let ownPorts: () -> Set<Int>
    private let hosts: HostListStoring?
    private let file: URL
    private let reload: () -> Void
    private var renewal = WidgetTimelineRenewal()
    private let defaults: UserDefaults
    private static let workspacePreference = "CiaobotWidgetWorkspaces"
    private var subscriptions = Set<AnyCancellable>()
    private var currentOrigin: String?
    let workspaceChanges = PassthroughSubject<Void, Never>()

    func providesWorkspaces(for origin: Origin) -> Bool {
        currentOrigin == origin.canonicalKey && session?.currentOrigin == origin && !workspaceChoices.isEmpty
    }
    private var currentList: ChatListState?
    private var currentActivity: ChatActivityState?
    private var appWorkspace: String?
    private var routeKey: UUID?
    private weak var session: AppSessionStatus?
    private struct TaskRead {
        let id = UUID()
        let started = Date()
        var glance: TaskGlance?
    }
    private var taskReads: [String: TaskRead] = [:]
    struct UsageRead {
        static let interval: TimeInterval = 5 * 60
        let started: Date
        var glance: UsageGlance?

        static func begin(_ board: WidgetWorkspaceBoard, reads: inout [String: Self],
                          now: Date = .now, requested: (String) -> Bool = WidgetServerShelf.isRequested) -> Date? {
            guard requested(board.usageRequestID) else {
                reads[board.id] = nil
                return nil
            }
            let previous = reads[board.id]
            let age = previous.map { now.timeIntervalSince($0.started) } ?? .infinity
            guard !(0..<interval).contains(age) else { return nil }
            reads[board.id] = Self(started: now, glance: (0..<WidgetSnapshot.lifetime).contains(age) ? previous?.glance : nil)
            return now
        }
    }
    private var usageReads: [String: UsageRead] = [:]
    private final class PinnedUsage {
        let binding: HostChatStoreBinding
        var reads: [String: UsageRead] = [:]
        init(_ binding: HostChatStoreBinding) { self.binding = binding }
    }
    private var pinnedUsage: [String: PinnedUsage] = [:]
    private var routedSnapshots: [String: WidgetSnapshot] = [:]
    private var pinnedReads = Set<String>()
    private var deferredTaskReads = Set<String>()
    private var published: WidgetSnapshot?
    private(set) var displayedWorkspace: String?

    init?(file: URL? = WidgetSnapshot.file(), defaults: UserDefaults = .standard, hosts: HostListStoring? = nil,
          localAvailable: Bool = false, ownPorts: @escaping () -> Set<Int> = { [] },
          reload: (() -> Void)? = nil) {
        guard let file else { return nil }
        self.localAvailable = localAvailable
        self.ownPorts = ownPorts
        self.hosts = hosts
        self.file = file
        self.defaults = defaults
        self.reload = reload ?? Self.coalescedReload()
    }

    /// All widget kinds, reloaded at most once a second however many tray
    /// changes land meanwhile. The snapshot is written before each request.
    static func coalescedReload() -> () -> Void {
        let coalescer = WidgetReloadCoalescer { kinds in
            kinds.forEach { WidgetCenter.shared.reloadTimelines(ofKind: $0) }
        }
        return { coalescer.request(WidgetSnapshot.kind, TaskGlance.kind, UsageGlance.kind, QuickActionsView.kind) }
    }

    /// The shortest gap between two reads of one board that a `tasks_changed`
    /// may force; a later change in the gap is read when it ends.
    static let taskEventInterval: TimeInterval = 2

    func start(list: ChatListProviding, activity: ChatActivityProviding, session: AppSessionStatus) {
        guard subscriptions.isEmpty else { return }
        self.session = session
        activity.tasksChangedPublisher.sink { [weak self] workspace in self?.tasksChanged(workspace) }.store(in: &subscriptions)
        Timer.publish(every: 60, on: .main, in: .common).autoconnect().sink { [weak self] _ in
            self?.refreshPinned()
            self?.refreshUsage()
        }.store(in: &subscriptions)
        NotificationCenter.default.publisher(for: UserDefaultsHostListStore.changed)
            .sink { [weak self] _ in self?.publishCurrent() }.store(in: &subscriptions)
        NotificationCenter.default.publisher(for: NativeLanguage.changed)
            .sink { [weak self] _ in
                // The snapshot stores the "This Mac" label as text.
                self?.publishCurrent()
                self?.reload()
            }.store(in: &subscriptions)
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
        routedSnapshots.removeAll()
        session = nil
        taskReads.removeAll()
        usageReads.removeAll()
        pinnedUsage.removeAll()
        deferredTaskReads.removeAll()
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
        guard let currentOrigin else { return nil }
        return defaults.dictionary(forKey: Self.workspacePreference)?[currentOrigin] as? String
    }

    func selectWorkspace(_ name: String?) {
        guard let currentOrigin else { return }
        if let name, !workspaceChoices.contains(name) { return }
        var selections = defaults.dictionary(forKey: Self.workspacePreference) ?? [:]
        selections[currentOrigin] = name
        defaults.set(selections, forKey: Self.workspacePreference)
        publishCurrent()
        workspaceChanges.send()
    }

    private func update(list: ChatListState, activity: ChatActivityState, origin: String?) {
        let previousChoices = workspaceChoices
        let changedServer = origin != currentOrigin
        if origin != currentOrigin {
            taskReads.removeAll()
            usageReads.removeAll()
            currentOrigin = origin
            if let origin { pinnedUsage[origin] = nil }
            routeKey = nil
            appWorkspace = nil
        }
        currentList = list
        currentActivity = activity
        publishCurrent()
        if changedServer || previousChoices != workspaceChoices {
            refreshUsage()
            workspaceChanges.send()
        }
    }

    private func publishCurrent() {
        var content: WidgetContent
        var workspace: WidgetWorkspaceFeed?
        var requested: [String] = []
        switch currentList {
        case .loaded(let list) where list.origin == currentOrigin:
            if let explicit = selectedWorkspace {
                workspace = list.widgetWorkspaces.first { $0.name == explicit }
                content = workspace.map { Self.content(list, activity: currentActivity, workspace: $0) } ?? .init(status: .unavailable)
            } else {
                workspace = list.widgetWorkspaces.first { $0.name == appWorkspace } ?? list.widgetWorkspaces.first
                content = Self.content(list, activity: currentActivity, workspace: workspace)
            }
            let serverID = WidgetServerChoice(origin: list.origin, label: "").id
            content.workspaceBoards = list.widgetWorkspaces.map { item in
                var board = WidgetWorkspaceBoard(serverID: serverID, name: item.name, color: item.color)
                board.usage = usageReads[board.id]?.glance
                if item.name == workspace?.name || WidgetServerShelf.isRequested(board.id) {
                    requested.append(item.name)
                    board.tasks = taskReads[item.name]?.glance
                }
                return board
            }
            content.defaultUsageBoardID = content.workspaceBoards?.first { $0.name == workspace?.name }?.id
        case .unavailable(.notSignedIn):
            content = .init(status: .signedOut)
        case .unavailable:
            content = .init(status: .unavailable)
        default:
            content = .init(status: .connecting)
        }
        taskReads = taskReads.filter { requested.contains($0.key) }
        if content.workspaceBoards == nil { usageReads.removeAll() }
        if displayedWorkspace != workspace?.name { routeKey = nil }
        displayedWorkspace = workspace?.name
        routeKey = content.status == .ready ? routeKey ?? UUID() : nil
        content.tasks = workspace.flatMap { taskReads[$0.name]?.glance }
        publish(content)
        requested.forEach { refreshTasks($0) }
    }

    /// Usage scans today's activity. Read only workspaces a Usage widget
    /// actually requested, independently of task changes and tray events.
    private func refreshUsage() {
        guard let session, let boards = published?.content.workspaceBoards else { return }
        let ids = Set(boards.map(\.id))
        usageReads = usageReads.filter { ids.contains($0.key) }
        for board in boards {
            guard let started = UsageRead.begin(board, reads: &usageReads) else { continue }
            session.readWidgetUsage(workspace: board.name) { [weak self] glance in
                guard let self, usageReads[board.id]?.started == started else { return }
                usageReads[board.id]?.glance = glance
                publishCurrent()
            }
        }
        if boards.contains(where: { $0.usage != nil && usageReads[$0.id]?.glance == nil }) { publishCurrent() }
    }

    /// A board the widgets show changed: read it now rather than at the next
    /// minute, so the Tasks widget follows the board as the tray does.
    func tasksChanged(_ workspace: String) {
        guard let read = taskReads[workspace] else { return }
        let wait = Self.taskEventInterval - Date().timeIntervalSince(read.started)
        guard wait > 0 else { return refreshTasks(workspace, force: true) }
        guard !deferredTaskReads.contains(workspace) else { return }
        deferredTaskReads.insert(workspace)
        DispatchQueue.main.asyncAfter(deadline: .now() + wait) { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.deferredTaskReads.remove(workspace)
                if self.taskReads[workspace] != nil { self.refreshTasks(workspace, force: true) }
            }
        }
    }

    private func refreshTasks(_ workspace: String, force: Bool = false) {
        guard let session, force || taskReads[workspace].map({ Date().timeIntervalSince($0.started) >= 60 }) ?? true else { return }
        let request = TaskRead(glance: taskReads[workspace]?.glance)
        taskReads[workspace] = request
        session.readWidgetTasks(workspace: workspace) { [weak self] glance in
            guard let self, taskReads[workspace]?.id == request.id else { return }
            taskReads[workspace]?.glance = glance
            publishCurrent()
        }
    }

    func workspaceForTask(_ id: String?, key: UUID, origin: Origin?) -> String? {
        guard accepts(key, origin: origin), let tasks = published?.content.tasks,
              tasks.containsDestination(id) else { return nil }
        return tasks.workspace
    }

    func pinnedDestination(for link: WidgetLink) -> PinnedWidgetDestination? {
        if let name = currentOrigin, let origin = Origin(name), let published,
           case .tasks = link, let target = PinnedWidgetDestination(origin: origin, link: link, snapshot: published) {
            return target
        }
        var origins = Set((hosts?.hosts ?? []).map(\.origin))
        if let currentOrigin { origins.insert(currentOrigin) }
        for name in origins {
            guard let origin = Origin(name), let snapshot = routedSnapshots[name],
                  let target = PinnedWidgetDestination(origin: origin, link: link, snapshot: snapshot) else { continue }
            return target
        }
        return nil
    }

    static let overviewUpdated = Notification.Name("CiaobotServerOverviewUpdated")

    func refreshPinned(forOverview: Bool = false) {
        guard let hosts else { return }
        let resolver = HostChatStoreResolver(hosts: hosts, signIn: .live)
        for host in hosts.hosts where host.origin != currentOrigin {
            let choice = WidgetServerChoice(origin: host.origin, label: host.label)
            if !forOverview && !WidgetServerShelf.isRequested(choice.id) { continue }
            guard let origin = Origin(host.origin),
                  !pinnedReads.contains(choice.id) else { continue }
            let preference = defaults.dictionary(forKey: Self.workspacePreference)?[host.origin] as? String
            let binding = resolver.binding(for: origin)
            pinnedReads.insert(choice.id)
            Task { [weak self] in
                guard let self else { return }
                defer { pinnedReads.remove(choice.id) }
                var content: WidgetContent
                var reader: PinnedWidgetReader?
                if let binding, let store = resolver.makeStore(for: origin, binding: binding) {
                    let source = PinnedWidgetReader(origin: origin, store: store)
                    reader = source
                    do { content = try await source.read(workspace: preference) }
                    catch PinnedWidgetReader.Failure.signedOut { content = .init(status: .signedOut) }
                    catch { content = .init(status: .unavailable) }
                } else { content = .init(status: .signedOut) }
                @MainActor func valid() -> Bool {
                    self.session != nil && self.currentOrigin != host.origin && hosts.hosts.contains(where: { $0.origin == host.origin }) &&
                    (self.defaults.dictionary(forKey: Self.workspacePreference)?[host.origin] as? String) == preference &&
                    resolver.binding(for: origin) == binding
                }
                guard valid() else { return }
                let previous = routedSnapshots[host.origin]
                guard let reader, let binding, var boards = content.workspaceBoards else {
                    pinnedUsage[host.origin] = nil
                    savePinned(Self.pinnedSnapshot(content, previous: previous), choice: choice, origin: host.origin)
                    return
                }
                if pinnedUsage[host.origin]?.binding != binding || previous?.visibleContent(at: .now).workspaceBoards == nil {
                    pinnedUsage[host.origin] = PinnedUsage(binding)
                }
                guard let cache = pinnedUsage[host.origin] else { return }
                let ids = Set(boards.map(\.id))
                cache.reads = cache.reads.filter { ids.contains($0.key) }
                var pending: [(WidgetWorkspaceBoard, Date)] = []
                for index in boards.indices {
                    let board = boards[index]
                    if let started = UsageRead.begin(board, reads: &cache.reads) { pending.append((board, started)) }
                    boards[index].usage = cache.reads[board.id]?.glance
                }
                content.workspaceBoards = boards
                savePinned(Self.pinnedSnapshot(content, previous: previous), choice: choice, origin: host.origin)
                // Publish chats and tasks first. No stats request holds pinnedReads open.
                for (board, started) in pending {
                    Task { [self] in
                        var glance: UsageGlance?
                        var signedOut = false
                        do { glance = try await reader.usage(workspace: board.name) }
                        catch PinnedWidgetReader.Failure.signedOut { signedOut = true }
                        catch { glance = nil }
                        guard valid(), pinnedUsage[host.origin] === cache, cache.reads[board.id]?.started == started,
                              let latest = routedSnapshots[host.origin],
                              let updated = Self.applyingUsage(glance, signedOut: signedOut, board: board, to: latest) else { return }
                        if signedOut { pinnedUsage[host.origin] = nil }
                        else { cache.reads[board.id]?.glance = glance }
                        savePinned(updated, choice: choice, origin: host.origin)
                    }
                }
            }
        }
    }

    static func applyingUsage(_ glance: UsageGlance?, signedOut: Bool, board: WidgetWorkspaceBoard,
                              to snapshot: WidgetSnapshot, now: Date = .now) -> WidgetSnapshot? {
        var content = snapshot.visibleContent(at: now)
        guard let index = content.workspaceBoards?.firstIndex(where: { $0.id == board.id }) else { return nil }
        if signedOut { return WidgetSnapshot(content: .init(status: .signedOut), routeKey: nil, updatedAt: snapshot.updatedAt) }
        content.workspaceBoards?[index].usage = glance
        return WidgetSnapshot(content: content, routeKey: snapshot.routeKey, updatedAt: snapshot.updatedAt)
    }

    private func savePinned(_ snapshot: WidgetSnapshot, choice: WidgetServerChoice, origin: String) {
        guard let url = WidgetServerShelf.file() else { return }
        var shelf = WidgetServerShelf.read()
        shelf.snapshots[choice.id] = snapshot
        do {
            try JSONEncoder().encode(shelf).write(to: url, options: .atomic)
            let previous = routedSnapshots.updateValue(snapshot, forKey: origin)
            let changed = previous?.content != snapshot.content
            if changed {
                NotificationCenter.default.post(name: Self.overviewUpdated, object: self)
            }
            if renewal.shouldReload(changed: changed, at: .now) { reload() }
        } catch { return }
    }

    static func pinnedSnapshot(_ content: WidgetContent, previous: WidgetSnapshot?) -> WidgetSnapshot {
        let reusable = previous?.content.workspace == content.workspace ? previous?.routeKey : nil
        let key = content.status == .ready ? reusable ?? UUID() : nil
        return WidgetSnapshot(content: routeBoards(content, previous: previous), routeKey: key, updatedAt: .now)
    }

    private static func routeBoards(_ value: WidgetContent, previous: WidgetSnapshot?) -> WidgetContent {
        var content = value
        let keys = (previous?.content.workspaceBoards ?? []).reduce(into: [String: UUID]()) { $0[$1.id] = $1.routeKey }
        content.workspaceBoards = value.workspaceBoards?.map { value in
            var board = value
            if board.tasks != nil { board.routeKey = keys[board.id] ?? UUID() }
            return board
        }
        return content
    }

    private func publish(_ value: WidgetContent) {
        var content = Self.routeBoards(value, previous: published)
        var server: WidgetServerChoice?
        if let currentOrigin, let origin = Origin(currentOrigin) {
            let local = ServerSwitchChoices.isThisMac(origin, ownPorts: ownPorts(), localAvailable: localAvailable)
            content.serverLabel = local ? tr("This Mac") : hosts?.hosts.first { $0.origin == currentOrigin }?.label
            server = local ? .thisMac : WidgetServerChoice(origin: currentOrigin, label: content.serverLabel ?? tr("Current server"))
        } else if content.status == .closed {
            server = published?.quickActionServer
        }
        var snapshot = WidgetSnapshot(content: content, routeKey: routeKey, updatedAt: Date())
        snapshot.quickActionServer = server
        do {
            if let hosts {
                let shelfFile = file.deletingLastPathComponent().appendingPathComponent("widget-servers.json")
                var shelf = (try? JSONDecoder().decode(WidgetServerShelf.self, from: Data(contentsOf: shelfFile))) ?? WidgetServerShelf()
                var origins = Set(hosts.hosts.map(\.origin))
                if let currentOrigin { origins.insert(currentOrigin) }
                routedSnapshots = routedSnapshots.filter { origins.contains($0.key) }
                pinnedUsage = pinnedUsage.filter { origins.contains($0.key) }
                func isLocal(_ value: String) -> Bool {
                    guard let origin = Origin(value) else { return false }
                    return ServerSwitchChoices.isThisMac(origin, ownPorts: ownPorts(), localAvailable: localAvailable)
                }
                var choices = hosts.hosts.filter { !isLocal($0.origin) }.map { WidgetServerChoice(origin: $0.origin, label: $0.label) }
                if localAvailable { choices.insert(.thisMac, at: 0) }
                let changedChoices = shelf.choices != choices
                shelf.choices = choices
                let saved = Set(choices.map(\.id))
                shelf.snapshots = shelf.snapshots.filter { saved.contains($0.key) && $0.value.expiresAt > Date() }
                if currentOrigin.map(isLocal) != true { shelf.snapshots.removeValue(forKey: WidgetServerChoice.thisMac.id) }
                if let currentOrigin {
                    let id = isLocal(currentOrigin) ? WidgetServerChoice.thisMac.id : WidgetServerChoice(origin: currentOrigin, label: "").id
                    if saved.contains(id) {
                        let pinned = Self.pinnedSnapshot(content, previous: routedSnapshots[currentOrigin])
                        shelf.snapshots[id] = pinned
                        routedSnapshots[currentOrigin] = pinned
                    }
                }
                if content.status == .closed { shelf.snapshots.removeAll() }
                try JSONEncoder().encode(shelf).write(to: shelfFile, options: .atomic)
                if changedChoices { reload() }
            }
            try JSONEncoder().encode(snapshot).write(to: file, options: .atomic)
        } catch {
            // Invalidate the old cache when possible; a failed write must
            // never extend its lease or prevent the next update from retrying.
            try? FileManager.default.removeItem(at: file)
            published = nil
            reload()
            return
        }
        let changed = published?.content != content || published?.routeKey != routeKey ||
            published?.quickActionServer != snapshot.quickActionServer
        published = snapshot
        if renewal.shouldReload(changed: changed, at: snapshot.updatedAt) {
            reload()
        }
    }

    nonisolated static func content(_ list: ChatListSnapshot, activity: ChatActivityState?,
                                    workspace: WidgetWorkspaceFeed? = nil) -> WidgetContent {
        let chats = workspace?.chats ?? list.chats
        let scopedList = ChatListSnapshot(origin: list.origin, chats: chats, attentionCount: nil,
                                          fetchedAt: list.fetchedAt)
        let sections = TrayChatList.sections(snapshot: scopedList, activity: activity)
        // Home's tiers and precedence (the tray's): needs you, unread, working, earlier.
        func tier(_ tier: TrayChatTier) -> [MenubarChat] { sections.first { $0.tier == tier }?.rows.map(\.chat) ?? [] }
        let needsYou = tier(.needsYou), unread = tier(.unread), working = tier(.working)
        var seen = Set((needsYou + unread + working).map(\.chatID))
        let earlier = chats.sorted { $0.lastActivityAt > $1.lastActivityAt }
            .filter { seen.insert($0.chatID).inserted }
        func rows(_ chats: [MenubarChat], section: WidgetChat.Section) -> [WidgetChat] {
            chats.lazy.filter { WidgetLink.isValidChatID($0.chatID) }.prefix(2).map { chat in
                let title = MenuTextSanitizer.sanitize(
                    chat.title, limit: 96, fallback: tr("Untitled chat")
                )
                let project = chat.projectName.map { MenuTextSanitizer.sanitize($0, limit: 48, fallback: "") }
                return WidgetChat(id: chat.chatID, title: title, section: section, project: project)
            }
        }
        let label = workspace?.name ?? (list.multipleWorkspaces || TrayChatList.servesMultipleWorkspaces(list)
            ? nil : chats.first?.workspace)
        var content = WidgetContent(
            status: .ready, workspace: label.map { MenuTextSanitizer.sanitize($0, limit: 48, fallback: tr("Workspace")) },
            rows: rows(needsYou, section: .needsYou) + rows(unread, section: .unread) + rows(working, section: .working)
                + rows(earlier, section: .earlier),
            workingKnown: activity?.isLive(for: list.origin) == true,
            color: workspace?.color
        )
        content.attention = needsYou.count + unread.count
        return content
    }
}
