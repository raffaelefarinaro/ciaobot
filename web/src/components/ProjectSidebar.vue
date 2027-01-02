<template>
  <aside class="sidebar" :class="{ collapsed }" :style="{ maxHeight: workspaceSidebarMaxHeight === null ? undefined : `${workspaceSidebarMaxHeight}px` }" v-bind="$attrs">
    <div class="sidebar-header" :class="{ 'sidebar-header--expanded': !collapsed }">
      <div class="sidebar-brand-row">
        <template v-if="!collapsed">
          <BrandMark class="sidebar-brand" />
          <!-- Older iOS shells inject beside the logo if this slot is missing. -->
          <span data-ios-server-slot hidden></span>
          <!-- Back / forward through in-app navigation, just before the
               collapse control; a hairline keeps the three from reading as
               one group. Collapsed, the pair drops below the header. -->
          <div class="sidebar-history" role="group" :aria-label="t('History')">
        <button
          type="button"
          class="history-btn touch-hit"
          :disabled="!historyNav.canBack.value"
          :title="historyNav.canBack.value ? `${historyNav.backLabel.value}${historyChordHint('[')}` : undefined"
          :aria-label="historyNav.backLabel.value"
          @click="historyNav.back"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6" /></svg>
        </button>
        <button
          type="button"
          class="history-btn touch-hit"
          :disabled="!historyNav.canForward.value"
          :title="historyNav.canForward.value ? `${historyNav.forwardLabel.value}${historyChordHint(']')}` : undefined"
          :aria-label="historyNav.forwardLabel.value"
          @click="historyNav.forward"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6" /></svg>
        </button>
      </div>
          <span class="history-divider" aria-hidden="true"></span>
          <NotificationBell @navigate="emit('chat-selected')" />
          <span class="history-divider" aria-hidden="true"></span>
        </template>
      <button
        class="toggle-btn touch-hit"
        :class="{ 'toggle-btn--collapsed': collapsed }"
        @click="$emit('toggle')"
        :title="collapsed ? t('Open sidebar') : t('Collapse sidebar')"
        :aria-label="collapsed ? t('Open sidebar') : t('Collapse sidebar')"
      >
        <!-- Panel icon: a rectangle with a vertical bar showing the sidebar's
             position. Mirrors based on `collapsed` so it always points at the
             panel it would reveal/hide. -->
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none"
             stroke="currentColor" stroke-width="2"
             stroke-linecap="square" stroke-linejoin="miter" aria-hidden="true">
          <rect x="3" y="4" width="18" height="16" rx="1" />
          <line x1="9" y1="4" x2="9" y2="20" />
        </svg>
      </button>
      </div>
      <template v-if="!collapsed">
        <div class="sidebar-search">
          <input
            v-model="launcherQuery" type="search" class="nav-item sidebar-search-item"
            :aria-label="t('Search')" :title="quickTitle" :placeholder="t('Search')"
            autocomplete="off" aria-haspopup="dialog"
            @click="chatSearchOpen = true" @keydown.enter.prevent="chatSearchOpen = true"
            @input="chatSearchOpen = true"
          />
          <kbd v-if="quickHint && !launcherQuery" aria-hidden="true">{{ quickHint }}</kbd>
        </div>
        <!-- Every row here leaves for a page, so any click closes the phone drawer,
             including on the page already open behind it. -->
        <nav class="nav-links" :aria-label="t('Primary navigation')" @click="closeDrawerOnLink">
          <router-link
            to="/"
            class="nav-item"
            :class="{ 'nav-item--active': mode === 'chat' }"
            :title="t('Home')"
            v-attention="[store.activeWorkspace, todayCount]"
            :data-count="todayCount || undefined"
            :aria-label="homeNavLabel"
          >
            <span class="nav-item-icon" aria-hidden="true">
              <!-- Stacked message lines: sharper, more "log-window" than a speech bubble -->
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                   stroke-width="2" stroke-linecap="square" stroke-linejoin="miter">
                <rect x="3" y="4" width="18" height="14" />
                <line x1="6" y1="9" x2="14" y2="9" />
                <line x1="6" y1="13" x2="18" y2="13" />
                <polyline points="8 18 8 21 11 18" />
              </svg>

            </span>
            <span class="nav-item-label" aria-hidden="true">{{ t('Home') }}</span>
            <ActivityGlyph v-if="isAnyChatWorking" kind="working" />
          </router-link>
          <template v-if="mode !== 'settings' || width < 768">
          <router-link
            to="/schedules"
            class="nav-item"
            :class="{
              'nav-item--active': mode === 'schedules',
              'nav-item--warning': hasAutomationWarning
            }"
            :title="t('automations')"
            v-attention="[store.activeWorkspace, hasAutomationWarning ? 'warning' : automationsCount]"
            :data-count="automationsCount || undefined"
            :aria-label="automationsNavLabel"
          >
            <span class="nav-item-icon" aria-hidden="true">
              <!-- Clock face with hour markers: more diagrammatic than calendar grid -->
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                   stroke-width="2" stroke-linecap="square" stroke-linejoin="miter">
                <rect x="3" y="3" width="18" height="18" />
                <line x1="12" y1="3" x2="12" y2="5" />
                <line x1="12" y1="19" x2="12" y2="21" />
                <line x1="3" y1="12" x2="5" y2="12" />
                <line x1="19" y1="12" x2="21" y2="12" />
                <polyline points="12 8 12 12 15 14" />
              </svg>
            </span>
            <span class="nav-item-label" aria-hidden="true">{{ t('Automations') }}</span>
            <span v-if="hasAutomationWarning" class="nav-item-alert" aria-hidden="true"><ActivityGlyph kind="alert" /></span>
          </router-link>
          <router-link
            to="/memory"
            class="nav-item"
            :class="{ 'nav-item--active': mode === 'memory' }"
            :title="t('memory')"
            v-attention="[store.activeWorkspace, memoryWaiting]"
            :data-count="memoryWaiting ? `${memoryWaiting}${memoryIncomplete ? '+' : ''}` : undefined"
            :aria-label="memoryNavSummary"
          >
            <!-- Book/tray: rectilinear like the rest of the rail, which the
                 organic-curve brain never was. -->
            <span class="nav-item-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                   stroke-width="2" stroke-linecap="square" stroke-linejoin="miter">
                <path d="M4 4h16v12H4z" />
                <path d="M4 16h16v4H4z" />
                <line x1="8" y1="8" x2="16" y2="8" />
              </svg>

            </span>
            <span class="nav-item-label" aria-hidden="true">{{ t('Memory') }}</span>
          </router-link>
          <!-- The board the workspace's own task records live on: four fixed
               columns, filed by status, one row per task file. A destination
               like Memory and Automations above it, so it gets the same rail
               row and the same `mode`-driven active state. -->
          <router-link
            to="/tasks"
            class="nav-item"
            :class="{ 'nav-item--active': mode === 'tasks' }"
            :title="t('tasks')"
            v-attention="[store.activeWorkspace, tasksCount]"
            :data-count="tasksCount || undefined"
            :aria-label="tasksCount ? `${t('tasks')} — ${t('{n} waiting for review').replace('{n}', String(tasksCount))}` : t('tasks')"
          >
            <!-- Clipboard with a check: the board's own subject, in the same
                 rectilinear stroke as the rest of the rail. -->
            <span class="nav-item-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                   stroke-width="2" stroke-linecap="square" stroke-linejoin="miter">
                <rect x="4" y="4" width="16" height="17" rx="1" />
                <line x1="9" y1="2" x2="9" y2="6" />
                <line x1="15" y1="2" x2="15" y2="6" />
                <line x1="4" y1="9" x2="20" y2="9" />
                <polyline points="8 15 11 18 16 13" />
              </svg>
            </span>
            <span class="nav-item-label" aria-hidden="true">{{ t('Tasks') }}</span>
          </router-link>
          <router-link to="/artifacts" class="nav-item" :class="{ 'nav-item--active': mode === 'artifacts' }"
                       :title="t('Artifacts')" :aria-label="t('Artifacts')">
            <span class="nav-item-icon"><AppIcon name="grid" :size="18" /></span>
            <span class="nav-item-label" aria-hidden="true">{{ t('Artifacts') }}</span>
          </router-link>
          <!-- Usage: the read-only look back at runs, tokens and time. Also
               reached from Home's At a glance. -->
          <router-link
            to="/stats"
            class="nav-item"
            :class="{ 'nav-item--active': mode === 'stats' }"
            :title="t('usage')"
            :aria-label="t('usage')"
          >
            <!-- Three bars on a baseline, in the rail's rectilinear stroke. -->
            <span class="nav-item-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                   stroke-width="2" stroke-linecap="square" stroke-linejoin="miter">
                <line x1="3" y1="21" x2="21" y2="21" />
                <rect x="5" y="12" width="3" height="6" />
                <rect x="10.5" y="6" width="3" height="12" />
                <rect x="16" y="9" width="3" height="9" />
              </svg>
            </span>
            <span class="nav-item-label" aria-hidden="true">{{ t('Usage') }}</span>
          </router-link>
          <!-- mode, not active-class: every settings tab is its own route
               (/settings/providers, ...) and none of them match
               the /settings record, so active-class left this item inactive on
               nearly every settings page - and with it the label collapsed. The
               sibling links already key off mode for the same reason. -->
          <router-link
            to="/settings"
            class="nav-item"
            v-attention="[store.activeWorkspace, Number(hasBlockingHousekeeping)]"
            :class="{ 'nav-item--active': mode === 'settings', 'nav-item--warning': hasBlockingHousekeeping }"
            :title="settingsNavLabel"
            :data-note="settingsNote || undefined"
            :aria-label="settingsNavLabel"
          >
            <!-- Sliders / equalizer: more direct than a gear, mono-grid friendly -->
            <span class="nav-item-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                   stroke-width="2" stroke-linecap="square" stroke-linejoin="miter">
                <line x1="4" y1="7" x2="20" y2="7" />
                <line x1="4" y1="12" x2="20" y2="12" />
                <line x1="4" y1="17" x2="20" y2="17" />
                <rect x="14" y="5" width="4" height="4" fill="currentColor" />
                <rect x="7" y="10" width="4" height="4" fill="currentColor" />
                <rect x="15" y="15" width="4" height="4" fill="currentColor" />
              </svg>
            </span>
            <span class="nav-item-label" aria-hidden="true">{{ t('Settings') }}</span>
            <span v-if="hasBlockingHousekeeping" class="nav-item-alert" aria-hidden="true"><ActivityGlyph kind="alert" /></span>
          </router-link>
          </template>
        </nav>
      </template>
    </div>
    <div v-if="collapsed" class="sidebar-history-rail">
      <button type="button" class="sidebar-search-rail touch-hit" :aria-label="t('Search')" :title="quickTitle" @click="chatSearchOpen = true">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 5 5" /></svg>
      </button>
      <div class="sidebar-history sidebar-history--rail" role="group" :aria-label="t('History')">
        <button
          type="button"
          class="history-btn touch-hit"
          :disabled="!historyNav.canBack.value"
          :title="historyNav.canBack.value ? `${historyNav.backLabel.value}${historyChordHint('[')}` : undefined"
          :aria-label="historyNav.backLabel.value"
          @click="historyNav.back"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6" /></svg>
        </button>
        <button
          type="button"
          class="history-btn touch-hit"
          :disabled="!historyNav.canForward.value"
          :title="historyNav.canForward.value ? `${historyNav.forwardLabel.value}${historyChordHint(']')}` : undefined"
          :aria-label="historyNav.forwardLabel.value"
          @click="historyNav.forward"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6" /></svg>
        </button>
      </div>
      <!-- 'chat-selected' is a misnomer here: it is the event ChatLayout already
           maps to collapsing the mobile drawer. -->
      <NotificationBell class="sidebar-rail-bell" @navigate="emit('chat-selected')" />
    </div>
    <ChatSearchDialog v-if="chatSearchMounted" :open="chatSearchOpen" :initial-scope="requestedScope ?? pageScope" :project="pageProject" :workspace="store.activeWorkspace"
      :initial-query="launcherQuery" :recent-chats="store.recentChats" :step="step" :rows="commands"
      @back="emit('back')" @submit="emit('submit', $event)" @run="emit('run', $event)"
      :is-archiving="store.isArchiving" :ask-busy="chatSearchAsking" :ask-error="chatSearchError"
      @close="chatSearchOpen = false" @select="openSearchedChat" @navigate="openSearchResult" @ask="askAboutSearch" />

    <div v-if="!collapsed" ref="contextListEl" class="sidebar-context">
    <!-- Automations: the create action on the group label (as New sits on
         Projects), then the destination's three pages as destination-style
         rows (the primary nav's .nav-item: 38px, 44px on a coarse pointer, the
         accent-tinted fill on the current one, a quiet count at the end), then
         Next up: the soonest runs as the Projects tree's own rows. -->
    <template v-if="!collapsed && (mode === 'schedules')">
      <div class="schedules-list automations-sidebar">
        <div class="schedule-group">
          <div class="sidebar-label-row">
            <h2 id="automations-nav-heading" class="schedule-group-header">{{ t('Automations') }}</h2>
            <button
              type="button"
              class="sidebar-label-link"
              :aria-label="t('New automation')"
              :title="t('New automation')"
              @click="emit('new-schedule')"
            ><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>{{ t('New') }}</button>
          </div>
          <nav class="automations-subnav" aria-labelledby="automations-nav-heading">
            <router-link
              v-for="page in AUTOMATIONS_PAGES"
              :key="page.id"
              :to="page.to"
              class="nav-item automations-subnav-item schedule-item"
              :class="{ 'nav-item--active': automationsPage === page.id }"
              :aria-current="automationsPage === page.id && !routeScheduleId ? 'page' : undefined"
              :data-count="automationsCounts[page.id] || undefined"
              :aria-label="automationsSubnavLabel(page.id, t(page.label))"
              @click="emit('chat-selected')"
            >
              <span class="nav-item-label" aria-hidden="true">{{ t(page.label) }}</span>
              <span v-if="page.id === 'schedules' && schedulesNeedLook" class="nav-item-alert" aria-hidden="true"><ActivityGlyph kind="alert" /></span>
            </router-link>
          </nav>
        </div>

        <div class="schedule-group" role="group" aria-labelledby="automations-next-heading">
          <h2 id="automations-next-heading" class="schedule-group-header">{{ t('Next up') }}</h2>
          <SidebarListSkeleton v-if="!taskStore.schedulesLoaded && !taskStore.scheduleLoadError" :label="t('Loading automations')" :rows="3" />
          <p v-else-if="!nextUp.length" class="sidebar-empty-note">{{ t('Nothing scheduled.') }}</p>
          <div v-else class="schedule-group-items">
            <SidebarRow
              v-for="s in nextUp"
              :key="s.schedule_id"
              :to="`/schedules/${s.schedule_id}`"
              class="schedule-item automations-next-item"
              :text="scheduleTitle(s)"
              :meta="untilNext(s.next_run, nowTick)"
              :aria-current="routeScheduleId === s.schedule_id ? 'page' : undefined"
              @click="emit('chat-selected')"
            >
              <span
                v-if="nextUpWorking(s)"
                class="schedule-mark"
                :title="t('This automation is working')"
              ><ActivityGlyph kind="working" /><span class="sr-only">{{ t('Working') }}</span></span>
              <span v-if="s.missed" class="schedule-mark missed-dot" :title="slotNeverRan(s) ? t('Expected to run but didn\'t') : t('The last run failed')"><ActivityGlyph kind="alert" /><span class="sr-only">{{ slotNeverRan(s) ? t('Missed a run') : t('The last run failed') }}</span></span>
            </SidebarRow>
          </div>
        </div>
      </div>
    </template>

    <div v-if="mode === 'tasks' && !taskBoardUnavailable" class="schedules-list task-sidebar-list">
      <TaskSidebarList :workspace="store.activeWorkspace" @new-task="emit('new-task')" />
    </div>

    <SettingsSidebarNav
      v-if="!collapsed && mode === 'settings' && width >= 768"
      :label="workspaceLabel(store.activeWorkspace)"
      :mark="workspaceShortcuts.get(store.activeWorkspace)?.mark || workspaceInitial(store.activeWorkspace)"
      :color="activeWorkspaceAccent(store.workspaces, store.activeWorkspace)"
    />

    <!-- Memory lists its sections the way Settings lists its tabs: one level
         of navigation, each a route. The map's own filters (search,
         categories) follow under the list only while the map is showing,
         because they act on nothing else. -->
    <template v-if="!collapsed && mode === 'memory'">
      <nav class="settings-nav-list memory-nav-list" :aria-label="t('Memory sections')" @click="closeDrawerOnLink">
        <template v-for="(group, gi) in MEMORY_NAV" :key="gi">
          <h2 v-if="group.label" class="sidebar-list-label">{{ t(group.label) }}</h2>
          <SidebarRow
            v-for="item in group.items"
            :key="item.section"
            :to="memorySectionPath(item.section)"
            class="settings-nav-item memory-nav-item"
            :text="t(item.label)"
            :active="mm.section === item.section"
            :aria-current="mm.section === item.section ? 'page' : undefined"
            :aria-label="memoryNavLabel(item)"
          >
            <span
              v-if="memoryNavCount(item.section) !== null"
              class="memory-nav-count"
              aria-hidden="true"
            >{{ memoryNavCount(item.section)?.toLocaleString(formatLocale) }}{{ item.section === 'queue' && memoryIncomplete ? '+' : '' }}</span>
          </SidebarRow>
        </template>
        <!-- The explainer lives on the site, not in the app: one quiet row, last. -->
        <SidebarRow
          class="settings-nav-item memory-nav-item memory-nav-help"
          :text="t('How memory works')"
          :href="MEMORY_GUIDE_URL"
          :aria-label="t('How memory works, opens the website in a new tab')"
        >
          <span class="memory-nav-count" aria-hidden="true">↗</span>
        </SidebarRow>
      </nav>

      <div v-if="mm.section === 'map'" class="mm-sidebar-scroll">
        <template v-if="mm.loading">
          <div class="mm-search">
            <input type="text" :placeholder="t('Search notes, tags…')" autocomplete="off" disabled />
          </div>
          <SidebarListSkeleton class="mm-sidebar-skeleton" :label="t('Loading vault graph')" :rows="4" />
        </template>
        <template v-else>
          <div class="mm-search">
            <input v-model="mm.search" type="text" :placeholder="t('Search notes, tags…')" autocomplete="off" />
          </div>

        <div class="mm-row-between">
          <h3>{{ t('Categories') }}</h3>
          <span class="mm-row-links">
            <!-- These chips filter the drawing; they are not the list of kinds
                 the vault keeps. That list is editable, and this is the way to
                 it from the one surface that names the categories. -->
            <router-link class="mm-link" :to="memorySectionPath('categories')" @click="emit('chat-selected')">{{ t('Manage') }}</router-link>
            <button type="button" class="mm-link" @click="mm.resetCategories()">{{ t('Reset') }}</button>
          </span>
        </div>
        <div class="mm-chip-row">
          <div
            v-for="cat in mm.categoryList"
            :key="cat.key"
            class="mm-chip"
            :class="{ off: !mm.activeCats.has(cat.key) }"
            role="button" tabindex="0" @click="mm.toggleCategory(cat.key)" @keydown.enter.prevent="mm.toggleCategory(cat.key)" @keydown.space.prevent="mm.toggleCategory(cat.key)"
          >
            <span class="dot" :style="{ background: cat.color }" />
            <span class="label">{{ cat.label }}</span>
            <span class="cnt">{{ cat.count }}</span>
            <button type="button" class="only" @click.stop="mm.isolateCategory(cat.key)">{{ t('Only') }}</button>
          </div>
        </div>

        </template>
      </div>
    </template>

    <template v-if="!collapsed && (!mode || mode === 'chat' || mode === 'project')">
      <!-- Scrollable area for chats/projects -->
      <div class="chats-scroll-area">
        <template v-if="!store.bootstrapped && store.projects.length === 0">
          <SidebarListSkeleton :label="t('Loading chats')" :groups="3" :rows="2" nested />
        </template>
        <template v-else>
          <!-- Recent chats (max 5) -->
          <!-- Recent moved to the home-screen "jump back in" grid (HomeRecentChats). -->
        <div v-if="false" class="recent-section">
          <div class="recent-label">{{ t('recent') }}</div>
          <div class="recent-items">
            <button
              type="button"
              v-for="chat in store.recentChats"
              :key="'recent-' + chat.chat_id"
              class="recent-item"
              :class="{
                active: chat.chat_id === selectedChatId,
                remote: chat.local === false,
              }"
              @click="chat.local !== false && selectChat(chat.chat_id)"
              :disabled="chat.local === false"
              :title="chat.local === false ? t('This chat lives on another instance') : ''"
            >
              <span
                v-if="chat.title_status === 'pending'"
                class="title-shimmer"
                aria-hidden="true"
                :title="t('Naming conversation')"
              />
              <span
                v-else
                class="recent-title"
                :class="{ 'chat-title--unread': store.chatUnread(chat.chat_id) > 0 }"
              >{{ chat.title }}</span>
              <!-- A bare span is role=generic, which cannot be named: the bar
                   is hidden from assistive tech and the name travels as text
                   beside it. -->
              <span v-if="chat.title_status === 'pending'" class="sr-only">{{ t('Naming conversation') }}</span>
              <ChatSignals
                :chat-id="chat.chat_id"
                density="row"
                :hue="colorForChat(chat)"
              />
              <span v-if="chat.local === false" class="remote-chip">{{ t('remote') }}</span>
              <span class="recent-project" v-if="store.projectFor(chat.chat_id)?.name">
                {{ store.projectFor(chat.chat_id)?.name }}
              </span>
            </button>
          </div>
        </div>

        <!-- Project list -->
        <div class="sidebar-label-row project-list-heading">
          <h2 class="sidebar-list-label">{{ t('Projects') }}</h2>
          <button
            type="button"
            class="sidebar-label-icon"
            :aria-label="t('New project')"
            :title="t('New project')"
            @click="addProject"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><path d="M12 4v16M4 12h16" /></svg>
          </button>
          <button
            type="button"
            class="sidebar-label-icon archive-btn"
            :title="t('Completed projects')"
            :aria-label="t('Completed projects')"
            @click="openArchive"
          >
            <!-- Archive box: lid over a bin, the conventional "archived" glyph -->
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                 stroke-width="2" stroke-linecap="square" stroke-linejoin="miter" aria-hidden="true">
              <rect x="3" y="4" width="18" height="4" />
              <path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8" />
              <line x1="10" y1="12" x2="14" y2="12" />
            </svg>
          </button>
        </div>
        <TransitionGroup
          :ref="setProjectListRoot"
          tag="div"
          name="drag-reorder"
          class="project-list"
          :class="{ 'drag-settling': projectDrag.settling.value }"
        >
          <!-- One element per entry, never a fragment: TransitionGroup moves
               its direct children, and the placeholder shares that shape. -->
          <div
            v-for="{ project } in projectEntries"
            :key="project?.project_id ?? 'drag-placeholder'"
            :class="project ? {
              'project-group': true,
              'drag-source': projectDrag.isSource(project.project_id),
            } : 'drag-placeholder'"
            :data-project-id="project?.project_id"
            :aria-hidden="project ? undefined : 'true'"
          >
          <template v-if="project">
            <DropdownMenuRoot
              :open="projectMenu === project.project_id"
              :modal="false"
              @update:open="onProjectMenuOpenChange(project.project_id, $event)"
            >
              <div
                class="project-header"
                :class="{
                  'is-system': project.is_auto,
                  'drag-over': isDragOverProject(project),
                }"
                v-bind="isReorderable(project) ? projectDrag.surfaceHandlers(project.project_id, PROJECTS_SCOPE) : {}"
                @dragover.prevent="onProjectDragOver(project)"
                @drop.prevent="onProjectDrop(project)"
                @contextmenu.prevent="openProjectMenuAt($event, project)"
              >
                <button
                  type="button"
                  class="project-icon"
                  @click="toggleProject(project.project_id)"
                  :title="expandedProjects.has(project.project_id) ? t('Collapse') : t('Expand')"
                  :aria-label="`${expandedProjects.has(project.project_id) ? t('Collapse') : t('Expand')} ${project.name}`"
                  :aria-expanded="expandedProjects.has(project.project_id)"
                ><svg class="project-chevron" :class="{ open: expandedProjects.has(project.project_id) }" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg></button>
                <button
                  type="button"
                  class="project-name"
                  :aria-current="mode === 'project' && route.params.projectId === project.project_id ? 'page' : undefined"
                  :data-workspace-color="colorForProject(project.workspace)"
                  :data-drag-primary="isReorderable(project) ? '' : undefined"
                  v-if="editingProject !== project.project_id"
                  @click="openProject(project.project_id)"
                  :title="projectRowTitle(project)"
                >
                  <span class="project-name-text">{{ project.name }}</span>
                  <!-- Code mode is the project's, not each chat's: one quiet glyph
                       after the name, the repository named in text for AT. -->
                  <CodeMark :repo="project.repo" />
                  <span v-if="inCodeMode(project.repo)" class="sr-only">, {{ projectCodeTitle(project.repo) }}</span>
                  <span v-if="project.is_auto" class="system-chip" :title="t('Auto-managed project')">{{ t('auto') }}</span>
                  <!-- Only a collapsed project summarises its chats: expanded,
                       each chat row already carries its own signal. One static
                       dot when a chat wants the user (accent if it waits for an
                       answer), else the working grid - never a count. A chat
                       whose background shells still run adds the run glyph
                       beside either. -->
                  <template v-if="!expandedProjects.has(project.project_id)">
                    <span
                      v-if="projectAttention(project.project_id)"
                      class="project-dot"
                      :class="{ 'project-dot--needs': store.projectNeedsInput(project.project_id) > 0 }"
                      role="img"
                      :title="projectAttentionLabel(project.project_id)"
                      :aria-label="projectAttentionLabel(project.project_id)"
                    />
                    <span
                      v-else-if="store.projectChats(project.project_id).some(chat => store.chatReplyPending(chat.chat_id))"
                      class="project-working"
                      :title="t('A chat in this project is working')"
                      :aria-label="t('A chat in this project is working')"
                      role="img"
                    ><ActivityGlyph kind="working" /></span>
                    <span
                      v-if="store.projectChats(project.project_id).some(chat => store.chatRunningShells(chat.chat_id) > 0)"
                      class="project-working project-shells"
                      :title="t('Background shells are running in this project')"
                      :aria-label="t('Background shells are running in this project')"
                      role="img"
                    ><ActivityGlyph kind="run" /></span>
                  </template>
                </button>
                <DictationField v-else ref="renameFields">
                  <input
                    class="edit-input"
                    v-model="renameDraft"
                    @keyup.enter="finishEditProject($event, project.project_id)"
                    @keyup.escape="editingProject = null"
                    @blur="finishEditProject($event, project.project_id)"
                    ref="editInput"
                    autofocus
                  />
                </DictationField>
                <DropdownMenuTrigger
                  v-if="!project.is_auto"
                  as-child
                  :disabled="editingProject === project.project_id"
                >
                  <button
                    class="project-actions-btn"
                    :aria-label="t('Project actions')"
                    :title="t('Rename or delete project')"
                    @click.stop
                    @pointerdown="useProjectActionAnchor"
                    @focus="useProjectActionAnchor"
                  >&middot;&middot;&middot;</button>
                </DropdownMenuTrigger>
                <button
                  class="add-chat-btn"
                  :class="{ 'add-chat-btn--creating': store.creatingChatProjectIds[project.project_id] }"
                  :disabled="store.creatingChatProjectIds[project.project_id]"
                  aria-haspopup="dialog"
                  @click.stop="chooseNewChat(project.workspace, project.project_id)"
                  :title="t('New chat')"
                  :aria-label="t('New chat in {project}').replace('{project}', () => project.name)"
                >{{ store.creatingChatProjectIds[project.project_id] ? '...' : '+' }}</button>
              </div>

              <DropdownMenuPortal>
                <DropdownMenuContent
                  class="context-menu"
                  :reference="projectMenuReference"
                  :side="projectMenuFromContext ? 'right' : 'bottom'"
                  :align="projectMenuFromContext ? 'start' : 'end'"
                  :side-offset="projectMenuFromContext ? 2 : 4"
                  :collision-padding="8"
                  :position-strategy="'fixed'"
                  :update-position-strategy="'always'"
                  @close-auto-focus="onProjectMenuCloseAutoFocus"
                >
                  <DropdownMenuItem as-child>
                    <button @click="startEditProject(project.project_id)">{{ t('Rename') }}</button>
                  </DropdownMenuItem>
                  <template v-if="isReorderable(project)">
                    <DropdownMenuItem as-child :disabled="projectPosition(project.project_id) <= 0">
                      <button
                        :disabled="projectPosition(project.project_id) <= 0"
                        @click="moveProjectFromMenu(project, 'up')"
                      >{{ t('Move up') }}</button>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      as-child
                      :disabled="projectPosition(project.project_id) >= reorderableIds.length - 1"
                    >
                      <button
                        :disabled="projectPosition(project.project_id) >= reorderableIds.length - 1"
                        @click="moveProjectFromMenu(project, 'down')"
                      >{{ t('Move down') }}</button>
                    </DropdownMenuItem>
                  </template>
                  <DropdownMenuItem as-child>
                    <button @click="confirmDeleteProject(project.project_id)">{{ t('Delete') }}</button>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenuPortal>
            </DropdownMenuRoot>

            <!-- Chats in project -->
            <Transition v-bind="disclosure">
            <TransitionGroup
              v-if="expandedProjects.has(project.project_id)"
              v-chat-rise="!dragChatId && !projectDrag.drag.value && expandedChats[project.project_id]"
              tag="div"
              class="chat-list"
              :css="false"
              @leave="leaveChatRow"
            >
              <div
                v-for="chat in expandedChats[project.project_id]"
                :key="chat.chat_id"
                :data-chat-id="chat.chat_id"
              >
                <DropdownMenuRoot
                  :open="chatMenu === chat.chat_id"
                  :modal="false"
                  @update:open="onChatMenuOpenChange(chat.chat_id, $event)"
                >
                  <SidebarRow
                    class="chat-item"
                    :text="chat.title"
                    :active="chat.chat_id === selectedChatId"
                    :unread="store.chatUnread(chat.chat_id) > 0"
                    :pending="chat.title_status === 'pending'"
                    :class="{
                      remote: chat.local === false,
                      dragging: dragChatId === chat.chat_id,
                    }"
                    :draggable="chat.local !== false"
                    @click="chat.local !== false && selectChat(chat.chat_id)"
                    @keydown.enter.self.prevent="chat.local !== false && selectChat(chat.chat_id)"
                    @keydown.space.self.prevent="chat.local !== false && selectChat(chat.chat_id)"
                    @dragstart="onChatDragStart(chat, $event)"
                    @dragend="onChatDragEnd"
                    @contextmenu.prevent="openChatMenuAt($event, chat.chat_id)"
                    role="link"
                    :tabindex="chat.local === false ? -1 : 0"
                    :aria-disabled="chat.local === false"
                    :title="chatRowTitle(chat, project.repo)"
                  >
                    <span
                      v-if="taskSignals.isTaskChat(chat)"
                      class="chat-task-tag"
                      :title="taskBadgeTitle(chat)"
                    ><TaskGlyph /></span>
                    <!-- The tag hides with the row's other marks on hover, so the
                         qualifier also travels as text: the row title for a
                         pointer, a hidden line for a screen reader. -->
                    <span v-if="taskSignals.isTaskChat(chat)" class="sr-only">, {{ taskBadgeTitle(chat) }}</span>
                    <ChatSignals
                      :chat-id="chat.chat_id"
                      density="row"
                      :hue="colorForChat(chat)"
                    />
                    <span v-if="chat.local === false" class="remote-chip">{{ t('remote') }}</span>
                    <button
                      v-if="canOpenChatBeside(chat)"
                      type="button"
                      class="chat-beside-btn"
                      :aria-label="t('Open beside')"
                      :title="t('Open beside the open chat')"
                      @click.stop="emit('open-beside', chat.chat_id)"
                    ><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="12" y1="4" x2="12" y2="20"/></svg></button>
                    <DropdownMenuTrigger as-child>
                      <button
                        class="chat-actions-btn"
                        :aria-label="t('Chat actions')"
                        :title="t('Copy ID, rename, move, archive, delete')"
                        @click.stop
                        @pointerdown="useChatActionAnchor"
                        @focus="useChatActionAnchor"
                      >&middot;&middot;&middot;</button>
                    </DropdownMenuTrigger>
                  </SidebarRow>

                  <DropdownMenuPortal>
                    <DropdownMenuContent
                      class="context-menu"
                      :reference="chatMenuReference"
                      :side="chatMenuFromContext ? 'right' : 'bottom'"
                      :align="chatMenuFromContext ? 'start' : 'end'"
                      :side-offset="chatMenuFromContext ? 2 : 4"
                      :collision-padding="8"
                      :position-strategy="'fixed'"
                      :update-position-strategy="'always'"
                      :aria-label="t('Chat actions')"
                    >
                      <ChatHomePinItem :key="store.activeWorkspace" :chat="chat" v-slot="{ label }">{{ label }}</ChatHomePinItem>
                      <DropdownMenuItem as-child>
                        <button @click="copyChatId(chatMenu!)">{{ t('Copy chat ID') }}</button>
                      </DropdownMenuItem>
                      <DropdownMenuItem as-child>
                        <button @click="startRenameChat(chatMenu!)">{{ t('Rename') }}</button>
                      </DropdownMenuItem>
                      <DropdownMenuItem v-if="chatMenuChat && canOpenChatBeside(chatMenuChat)" as-child>
                        <button @click="emit('open-beside', chatMenu!)">{{ t('Open beside') }}</button>
                      </DropdownMenuItem>
                      <DropdownMenuSub
                        v-if="moveTargets.length"
                        v-model:open="moveSubmenu"
                      >
                        <DropdownMenuSubTrigger as-child>
                          <button>{{ t('Move to...') }}</button>
                        </DropdownMenuSubTrigger>
                        <DropdownMenuSubContent
                          class="context-menu"
                          side="right"
                          align="start"
                          :side-offset="4"
                          :collision-padding="8"
                          :position-strategy="'fixed'"
                          :update-position-strategy="'always'"
                        >
                          <DropdownMenuItem as-child>
                            <button
                              v-for="target in moveTargets"
                              :key="target.project_id"
                              @click="doMoveChat(target.project_id)"
                            >{{ target.name }}</button>
                          </DropdownMenuItem>
                          <DropdownMenuItem as-child @select.prevent>
                            <button class="context-menu-back" @click="moveSubmenu = false">← {{ t('Back') }}</button>
                          </DropdownMenuItem>
                        </DropdownMenuSubContent>
                      </DropdownMenuSub>
                      <DropdownMenuItem v-if="chatMenuChat?.retry?.status === 'pending'" as-child>
                        <button v-if="chatMenuChat.retry.mode !== 'continue_recovery' && chatMenuChat.retry.schedule_id" @click="stopLiteralRetry(chatMenu!, chatMenuChat.retry.schedule_id)">{{ t('Stop trying') }}</button>
                        <button v-else disabled :title="t('Open the chat to inspect this schedule')">{{ t('Inspect schedule in chat') }}</button>
                      </DropdownMenuItem>
                      <DropdownMenuItem v-else as-child>
                        <button @click="setRetry(chatMenu!)">{{ t('Schedule literal rerun…') }}</button>
                      </DropdownMenuItem>
                      <DropdownMenuItem v-if="chatMenuChat && !chatMenuChat.archived" as-child>
                        <button @click="doToggleRead(chatMenuChat)">{{ store.chatUnread(chatMenuChat.chat_id) ? t('Mark read') : t('Mark unread') }}</button>
                      </DropdownMenuItem>
                      <DropdownMenuItem as-child>
                        <button @click="doArchiveChat(chatMenu!)">
                          {{ t(ARCHIVE_MENU_LABEL) }}
                        </button>
                      </DropdownMenuItem>
                      <DropdownMenuItem as-child>
                        <button @click="confirmDeleteChat(chatMenu!)">{{ t('Delete') }}</button>
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenuPortal>
                </DropdownMenuRoot>
              </div>
            </TransitionGroup>
            </Transition>
          </template>
          </div>
        </TransitionGroup>
        <div class="sr-only" role="status" aria-live="polite">{{ projectLiveMessage }}</div>
        </template>
      </div>

    </template>
    </div>
    <div v-if="!collapsed && store.workspaceOptions.length" ref="workspaceScopeEl" class="workspace-scope">
      <button
        ref="workspaceScopeTrigger"
        type="button"
        class="workspace-scope-trigger"
        :data-workspace-color="activeWorkspaceAccent(store.workspaces, store.activeWorkspace)"
        :aria-label="`${t('Workspace')}: ${workspaceLabel(store.activeWorkspace)}`"
        :aria-haspopup="canOpenWorkspaceMenu ? 'menu' : undefined"
        :aria-expanded="canOpenWorkspaceMenu ? workspaceScopeOpen : undefined"
        :aria-controls="canOpenWorkspaceMenu ? 'workspace-scope-menu' : undefined"
        :aria-keyshortcuts="workspaceShortcuts.get(store.activeWorkspace)?.aria"
        :title="workspaceShortcuts.get(store.activeWorkspace)?.label"
        :disabled="!canOpenWorkspaceMenu"
        @click="toggleWorkspaceMenu"
        @keydown.down.prevent="openWorkspaceMenu"
      >
        <!-- The workspace colour lives in a tinted initial tile, not a dot:
             a coloured dot is the app's "something needs you" signal. -->
        <span class="workspace-scope-mark" aria-hidden="true">{{ workspaceShortcuts.get(store.activeWorkspace)?.mark || workspaceInitial(store.activeWorkspace) }}</span>
        <span class="workspace-scope-name workspace-scope-name--workspace">{{ workspaceLabel(store.activeWorkspace) }}</span>
        <svg v-if="canOpenWorkspaceMenu" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="square" aria-hidden="true">
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>

      <div
        v-if="canOpenWorkspaceMenu && workspaceScopeOpen"
        id="workspace-scope-menu"
        ref="workspaceScopeMenu"
        class="workspace-scope-menu"
        :style="{ maxHeight: `${workspaceMenuMaxHeight}px` }"
        role="menu"
        :aria-label="t('Choose workspace')"
        @keydown="onWorkspaceMenuKeydown"
      >
        <button
          v-for="workspace in store.workspaceOptions"
          :key="workspace.name"
          type="button"
          role="menuitem"
          class="workspace-scope-option"
          :class="{ active: workspace.name === store.activeWorkspace }"
          :data-workspace-color="workspaceAccent(store.workspaces, workspace.name, store.activeWorkspace)"
          :aria-keyshortcuts="workspaceShortcuts.get(workspace.name)?.aria"
          :title="workspaceShortcuts.get(workspace.name)?.label"
          @click="selectWorkspaceScope(workspace.name)"
        >
          <span class="workspace-scope-mark" aria-hidden="true">{{ workspaceShortcuts.get(workspace.name)?.mark || workspaceInitial(workspace.name) }}</span>
          <span class="workspace-scope-name workspace-scope-name--workspace">{{ workspaceLabel(workspace.name) }}</span>
        </button>
        <div class="workspace-scope-divider" role="separator"></div>
        <router-link
          to="/settings/workspace"
          role="menuitem"
          class="workspace-scope-option workspace-scope-link"
          @click="closeWorkspaceMenu(false); emit('chat-selected')"
        >
          <span class="workspace-scope-name">{{ t('Workspace settings') }}</span>
        </router-link>
        <router-link
          to="/settings/workspace#new-workspace"
          role="menuitem"
          class="workspace-scope-option workspace-scope-new"
          @click="closeWorkspaceMenu(false); emit('chat-selected')"
        >
          <span class="workspace-scope-mark workspace-scope-mark--new" aria-hidden="true">+</span>
          <span class="workspace-scope-name">{{ t('New workspace') }}</span>
        </router-link>
      </div>
    </div>
  </aside>

  <!-- Completed (archived) projects dialog -->
  <div v-if="archiveOpen" class="modal-overlay" @click.self="archiveOpen = false">
    <div class="modal modal--archive">
      <h3>{{ t('completed projects') }}</h3>
      <p class="archive-hint">
        {{ t('Click a project to open its canonical doc. Restoring moves it back to active; old chats stay archived.') }}
      </p>
      <div v-if="loadingCompleted" class="archive-empty">{{ t('Loading...') }}</div>
      <div v-else-if="!completedProjects.length" class="archive-empty">
        {{ t('// no completed projects in {workspace}').replace('{workspace}', () => store.activeWorkspace) }}
      </div>
      <div v-else class="archive-list">
        <div v-for="cp in completedProjects" :key="cp.stem" class="archive-item">
          <button
            type="button"
            class="archive-name"
            :class="{ 'archive-name--clickable': cp.vault_doc_path }"
            :title="cp.vault_doc_path ? t('Open canonical doc') : (cp.context || cp.name)"
            :disabled="!cp.vault_doc_path"
            @click="openCompletedDoc(cp)"
          >{{ cp.name }}</button>
          <button
            class="btn-small archive-restore"
            :disabled="restoringStem === cp.stem"
            @click="doRestore(cp)"
          >{{ restoringStem === cp.stem ? '...' : t('Restore') }}</button>
        </div>
      </div>
      <div class="modal-actions">
        <button @click="archiveOpen = false">{{ t('Close') }}</button>
      </div>
    </div>
  </div>

  <!-- Rename chat dialog -->
  <div v-if="renamingChat" class="modal-overlay" @click.self="renamingChat = null">
    <div class="modal">
      <h3>{{ t('rename chat') }}</h3>
      <DictationField @recording="dictatingRename = $event">
        <input v-model="renameValue" @keyup.enter="doRenameChat" autofocus />
      </DictationField>
      <div class="modal-actions">
        <button @click="renamingChat = null">{{ t('Cancel') }}</button>
        <button class="btn-primary" :disabled="dictatingRename" @click="doRenameChat">{{ t('Save') }}</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { formatLocale, t } from '@/i18n'
import DictationField from './DictationField.vue'
import { ref, reactive, computed, watch, onMounted, onBeforeUnmount, nextTick, shallowRef, defineAsyncComponent, h } from 'vue'
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from 'reka-ui'
import { isNavigationFailure, NavigationFailureType, RouterLink, useRoute, useRouter } from 'vue-router'
import { useEventBus } from '@vueuse/core'
import { openListSearch, searchTarget, type SearchScope, type SearchTarget } from '../lib/listSearch'
import { useProjectStore } from '../stores/projects'
import { useHistoryNav } from '../composables/useHistoryNav'
import { vChatRise } from '../lib/chatRise'
import { disclosure, vAttention } from '../lib/disclosureMotion'
import { errorMessage } from '../lib/errorMessage'
import { useTaskStore } from '../stores/tasks'
import { chunkError } from './chunkError'
import { useHousekeepingStore } from '../stores/housekeeping'
import { useFileViewerStore } from '../stores/fileViewer'
import { useMemoryMapStore, memorySectionPath, type MemorySection } from '../stores/memoryMap'
import { useTaskSignalsStore } from '../stores/taskSignals'
import { useUnsureStore } from '../stores/unsure'
import { useHomeQueueStore } from '../stores/homeQueue'
import { useMemoryProposalsStore } from '../stores/skillProposals'
import { isMemoryQueueRoute, proposalScopeBlocked } from '../lib/careReport'
import ChatSignals from './ChatSignals.vue'
import { useDragSort, type DragCommit } from '../composables/useDragSort'
import { useMenuFocusReturn } from '../composables/useMenuFocusReturn'
import ActivityGlyph from './ActivityGlyph.vue'
import AppIcon from './AppIcon.vue'
import TaskGlyph from './TaskGlyph.vue'
import { chatCodeFacts } from '../lib/repoLocation'
import { inCodeMode, projectCodeTitle } from '../lib/repo'
import CodeMark from './CodeMark.vue'
import BrandMark from './BrandMark.vue'
import NotificationBell from './NotificationBell.vue'
import { isApplePlatform } from '../lib/platform'
import { ariaBinding, currentShortcutProfile, displayBinding, effectiveBinding, isAppleProfile, type ShortcutId } from '../lib/keyboardShortcuts'
import { useKeyboardSettings } from '../composables/useKeyboardSettings'
import { scheduleInWorkspace, scheduleNeedsAttention } from '../lib/automationWorkspace'
import { useWorkspaceSchedules } from '../composables/useWorkspaceSchedules'
import { groupAutomations, lastRunState, nextUpSchedules, scheduleTitle, slotNeverRan, untilNext } from '../lib/scheduleList'
import { AUTOMATIONS_PAGES, automationsPageFor, automationsPagePath, type AutomationsPage } from '../lib/automationsNav'
import type { useWebhookStore } from '../stores/webhooks'
import SidebarRow from './SidebarRow.vue'
import SidebarListSkeleton from './SidebarListSkeleton.vue'
import SettingsSidebarNav from './SettingsSidebarNav.vue'
import { useWindowSize } from '@vueuse/core'
import { listAnchor, roamFocus } from '../lib/listRoaming'
import { activeWorkspaceAccent, workspaceAccent } from '../lib/workspaceColors'
import { ARCHIVE_MENU_LABEL } from '../lib/archiveCopy'
import { askConfirm } from '../lib/confirm'
import { projectDeleteMessage, projectDeleteToastBody } from '../lib/projectDelete'
import { useArchiveChat } from '../composables/useArchiveChat'
import { workspaceLabel } from '../lib/workspaceLabel'
import { askPrompt } from '../lib/prompt'
import { useChatActions } from '../composables/useChatActions'
import ChatHomePinItem from './ChatHomePinItem.vue'
import { homeNewChatProjectId, openNewChatPicker } from '../lib/newChat'

// Fetch the registry alongside the dialog so the first keystroke sees all commands.
const quickActions = shallowRef<typeof import('../lib/quickActions')>()
const ChatSearchDialog = defineAsyncComponent(async () => {
  const [dialog, registry] = await Promise.all([import('./ChatSearchDialog.vue'), import('../lib/quickActions')])
  quickActions.value = registry
  return dialog
})
const props = defineProps<{
  step?: { label: string; text?: boolean; initial?: string; error?: string; busy?: boolean }
  commands?: Array<{ id: string; label: string; group: string; shortcut?: string; queryOnly?: boolean; keywords?: string }>
  collapsed: boolean
  taskBoardUnavailable?: boolean
  mode?: 'chat' | 'project' | 'schedules' | 'tasks' | 'settings' | 'memory' | 'stats' | 'artifacts'
  /** The layout can show a second chat beside the open one (a desktop pane wide enough). */
  canOpenBeside?: boolean
  /** The second chat of a split, when its pane has the focus: a row click then replaces it,
   *  and the sidebar marks it as the selected chat. Empty while the main pane is focused. */
  focusedBesideChatId?: string
}>()
const emit = defineEmits<{ back: []; submit: [value: string]; run: [id: string]; toggle: []; 'chat-selected': []; 'new-schedule': []; 'new-task': []; 'open-beside': [chatId: string]; 'select-beside': [chatId: string] }>()
// 'chat-selected' is the event ChatLayout maps to closing the phone drawer. The
// gaps between rows and links that open a new tab leave it open.
function closeDrawerOnLink(event: MouseEvent) {
  const link = (event.target as Element).closest('a')
  if (link && link.target !== '_blank') emit('chat-selected')
}

/** The selected chat: the one in the focused pane of a split, else the open one. */
const selectedChatId = computed(() => props.focusedBesideChatId || store.activeChatId)

/** "Open beside" is offered only where the layout can show it, and never for the chat already on screen. */
function canOpenChatBeside(chat: { chat_id: string; local?: boolean }): boolean {
  return !!props.canOpenBeside && chat.local !== false
    && chat.chat_id !== store.activeChatId && chat.chat_id !== store.besideChatId
}

const store = useProjectStore()
const chatActions = useChatActions()
const chatSearchOpen = defineModel<boolean>('quickOpen', { default: false })
const launcherQuery = ref('')
// A page's own search button names its tab. The shortcut and the sidebar
// field follow the page on screen.
const requestedScope = ref<SearchScope>()
const PAGE_SCOPES: Partial<Record<NonNullable<typeof props.mode>, SearchScope>> = {
  settings: 'settings', artifacts: 'artifacts', schedules: 'automations', memory: 'memory', project: 'chats',
}
const pageScope = computed<SearchScope>(() => (props.mode && PAGE_SCOPES[props.mode]) || 'all')
const pageProject = computed(() => {
  const project = props.mode === 'project' ? store.projects.find(p => p.project_id === route.params.projectId) : undefined
  return project && { id: project.project_id, name: project.name }
})
const quickHint = computed(() => {
  const binding = effectiveBinding(keyboardSettings.value, 'quickActions', shortcutProfile)
  return binding === 'disabled' ? '' : displayBinding(binding, appleKeyboard)
})
const quickTitle = computed(() => [t('Search'), quickHint.value].filter(Boolean).join(' · '))
useEventBus(openListSearch).on(scope => {
  requestedScope.value = scope
  chatSearchOpen.value = true
})
async function openSearchResult(path: string, target?: SearchTarget) {
  chatSearchOpen.value = false
  emit('chat-selected')
  const failure = await router.push(path)
  // Choosing a result on the page already open is not a refusal.
  if (target && (!failure || isNavigationFailure(failure, NavigationFailureType.duplicated))) searchTarget.value = target
}
const chatSearchMounted = ref(false)
watch(chatSearchOpen, open => { if (open) chatSearchMounted.value = true }, { flush: 'sync' })
const chatSearchAsking = ref(false)
const chatSearchError = ref('')
watch(chatSearchOpen, open => {
  chatSearchError.value = ''
  if (!open) {
    launcherQuery.value = ''
    requestedScope.value = undefined
  }
})
function askAboutSearch(query: string, workspace: string) {
  return quickActions.value?.askAboutSearch(query, workspace, {
    store, route, chatSearchOpen, chatSearchAsking, chatSearchError,
    onSelected: () => emit('chat-selected'),
  })
}
async function openSearchedChat(chatId: string) {
  chatSearchOpen.value = false
  if (store.isArchiving(chatId)) return
  await store.openChatFromDeepLink(chatId)
  emit('chat-selected')
}
const { archiveChatWithTaskCheck, toggleChatRead } = useArchiveChat()
const taskStore = useTaskStore()
const housekeeping = useHousekeepingStore()
const fileViewer = useFileViewerStore()
const mm = useMemoryMapStore()
const taskSignals = useTaskSignalsStore()
const unsure = useUnsureStore()
const managed = useHomeQueueStore()
const route = useRoute()
watch(() => [route.fullPath, store.activeWorkspace], () => { searchTarget.value = null }, { flush: 'sync' })
// Opening straight into a chat: its messages go first. These counts would
// otherwise fill the browser's few connections and hold the text back.
const sideReadsReady = ref(!route.params?.chatId)
watch(() => store.bootstrapped && !store.messageHistoryLoading, ready => {
  if (ready) sideReadsReady.value = true
}, { immediate: true })
const sideReadsWorkspace = computed(() => sideReadsReady.value ? store.activeWorkspace : '')
watch(sideReadsWorkspace, ws => { if (ws) void managed.refresh(ws) }, { immediate: true })
// The Unsure list is one small file read per workspace switch (and after each
// row action, which answers the list as written), so its count is live.
watch(sideReadsWorkspace, ws => unsure.show(ws), { immediate: true })
/** Unsure lines waiting for the person in the selected workspace; 0 while unknown. */
const unsureWaiting = computed(() => (
  unsure.list && unsure.list.workspace === store.activeWorkspace ? unsure.list.counts.waiting : 0
))
const skillProposals = useMemoryProposalsStore()
const proposalReadsBlocked = computed(() => isMemoryQueueRoute(route)
  && proposalScopeBlocked(route.query.proposal, route.query.workspace, store.activeWorkspace, store.workspaceScopeReady))
watch(() => proposalReadsBlocked.value ? '' : sideReadsWorkspace.value,
  ws => skillProposals.show(ws), { immediate: true })
/** Skill suggestions waiting in the selected workspace; 0 while unknown. */
const skillsWaiting = computed(() => (
  !proposalReadsBlocked.value && skillProposals.list?.workspace === store.activeWorkspace
    ? skillProposals.list.counts.waiting : 0
))
const visibleQueue = computed(() => managed.visibleQueue?.workspace === store.activeWorkspace ? managed.visibleQueue : undefined)
const memoryIncomplete = computed(() => {
  if (visibleQueue.value) return visibleQueue.value.partial
  const workspace = store.activeWorkspace
  const skills = skillProposals.list
  return proposalReadsBlocked.value || !workspace || unsure.list?.workspace !== workspace || skills?.workspace !== workspace ||
      managed.workspace !== workspace || managed.incomplete ||
      !!unsure.error || !!skillProposals.error || (!skills.found && skills.folder_state !== 'missing') || !!skills.skipped || skills.truncated
})
const memoryWaiting = computed(() => visibleQueue.value?.count ?? (
  (unsure.error ? 0 : unsureWaiting.value) + (skillProposals.error ? 0 : skillsWaiting.value)
  + (managed.workspace === store.activeWorkspace ? managed.verifiedWaiting : 0)))

// Memory's sections. Scoped counts come from the stores so they use the same
// workspace rule as each page's list — a count that disagreed with the rows
// under it would be worse than none.
/** The site page that explains memory; opens outside the app. */
const MEMORY_GUIDE_URL = 'https://www.raffaelefarinaro.com/ciaobot/memory.html'
type MemoryNavItem = { section: MemorySection; label: string }
const MEMORY_NAV: { label?: string; items: MemoryNavItem[] }[] = [
  { items: [
    { section: 'queue', label: 'Queue' },
    { section: 'activity', label: 'Captured activity' },
    // What Ciaobot changed on its own: a record to read, not a queue, so no count.
    { section: 'changes', label: 'Changes' },
    // The last daily run. Home links here only while a run needs a look.
    { section: 'care', label: 'Workspace care' },
  ] },
  { label: 'Explore', items: [
    { section: 'map', label: 'Map' },
    { section: 'categories', label: 'Categories' },
  ] },
]
/** A section's count, scoped to the selected workspace; null hides it. */
function memoryNavCount(section: MemorySection): number | null {
  const workspace = store.activeWorkspace
  switch (section) {
    case 'map': return mm.loadedWorkspace === workspace ? mm.nodes.length || null : null
    // The category list is configuration, not a queue: a number beside it would
    // ask for attention no click can clear, and the map's own note count already
    // says how much of the vault there is.
    case 'categories': return null
    case 'queue': return memoryWaiting.value || null
    case 'unsure': return unsureWaiting.value || null
    case 'skills': return skillsWaiting.value || null
    case 'activity':
    case 'changes': return null
    case 'care': return null
  }
}
function memoryNavLabel(item: MemoryNavItem): string {
  const count = memoryNavCount(item.section)
  if (count === null) return t(item.label)
  if (item.section === 'map') return `${t(item.label)}, ${t('{n} notes').replace('{n}', String(count))}`
  if (item.section === 'queue') {
    const summary = memoryIncomplete.value
      ? t('at least {n} waiting; some sources could not be fully checked')
      : t('{n} waiting')
    return `${t(item.label)}, ${summary.replace('{n}', String(count))}`
  }
  return `${t(item.label)}, ${count}`
}
const hasBlockingHousekeeping = computed(() => housekeeping.actions.some(action => action.blocking))
const settingsNeedsAttention = computed(() => Boolean(store.packageStatus?.update_available || hasBlockingHousekeeping.value))
const settingsNavLabel = computed(() => {
  if (!settingsNeedsAttention.value) return t('settings')
  if (!store.packageStatus?.update_available) return t('settings — action required')
  if (hasBlockingHousekeeping.value) return t('settings — update available and action required')
  return t('settings — update to {version} available').replace('{version}', String(store.packageStatus.latest_version))
})
const homeNavLabel = computed(() => {
  const n = todayCount.value
  let label = t('Home')
  if (n > 0) label += ` — ${n === 1 ? t('1 chat needs attention') : t('{n} chats need attention').replace('{n}', String(n))}`
  return isAnyChatWorking.value ? `${label} (${t('chat activity running')})` : label
})
const automationsNavLabel = computed(() => {
  const n = automationsCount.value
  const label = t('automations')
  if (!n) return hasAutomationWarning.value ? `${label} (${t('attention required')})` : label
  return `${label} — ${n === 1 ? t('1 missed run') : t('{n} missed runs').replace('{n}', String(n))}`
})
const memoryNavSummary = computed(() => {
  if (!memoryWaiting.value) return t('memory')
  const summary = memoryIncomplete.value
    ? t('at least {n} waiting in Queue; some sources could not be fully checked')
    : t('{n} waiting in Queue')
  return `${t('memory')} — ${summary.replace('{n}', String(memoryWaiting.value))}`
})

onMounted(() => {
  watch(sideReadsReady, ready => { if (ready) housekeeping.init() }, { immediate: true })
  document.addEventListener('click', closeWorkspaceMenuOnOutside)
})

onBeforeUnmount(() => {
  document.removeEventListener('click', closeWorkspaceMenuOnOutside)
})

const router = useRouter()
const historyNav = useHistoryNav()
// A browser owns ⌘[ / ⌘] for its own back/forward, so the hint names that
// chord on Apple keyboards and the Alt+Arrow one everywhere else.
function historyChordHint(key: '[' | ']'): string {
  if (isApplePlatform()) return ` (⌘${key})`
  return key === '[' ? ' (Alt+←)' : ' (Alt+→)'
}

// The scope menu opens even with one workspace: it is also where a new
// workspace is started.
const canOpenWorkspaceMenu = computed(() => store.workspaceOptions.length > 0)
const workspaceScopeOpen = ref(false)
const workspaceScopeEl = ref<HTMLElement | null>(null)
const workspaceScopeTrigger = ref<HTMLButtonElement | null>(null)
const workspaceScopeMenu = ref<HTMLElement | null>(null)
const workspaceMenuMaxHeight = ref(0)
const workspaceSidebarMaxHeight = ref<number | null>(null)

// Section counts, all scoped to the selected workspace so they agree with
// what each page shows. They replace the per-workspace badge in the scope
// menu: the number sits next to the place that resolves it.
//
// The one rule is the store's: a memory pass is never ordinary attention (its
// activity moves while it works). A declared pass reports a blocked state on
// its Home memory-insight row; a malformed-helper fallback stays reachable but
// never counts here or on any badge.
const todayCount = computed(() => store.activeChatsAll.reduce((sum, chat) => {
  if (store.projectFor(chat.chat_id)?.workspace !== store.activeWorkspace) return sum
  return sum + (store.chatIsAttentionItem(chat) ? 1 : 0)
}, 0))
const automationsCount = computed(() => missedCountFor(store.activeWorkspace))
// Delegated tasks the agent reported done, waiting for the user's Approve.
const tasksCount = computed(() => taskSignals.inReviewCount(store.activeWorkspace))
// Settings has no count. A blocking action is the alert glyph like any other
// failure; an available update is news, not trouble, so it is a muted word.
const settingsNote = computed(() => (store.packageStatus?.update_available ? 'update' : ''))

function projectAttention(projectId: string): number {
  return store.projectNeedsInput(projectId) + store.projectUnread(projectId)
}

function projectAttentionLabel(projectId: string): string {
  const needs = store.projectNeedsInput(projectId)
  const unread = store.projectUnread(projectId)
  const parts: string[] = []
  if (needs) parts.push(t('{n} waiting for your answer').replace('{n}', String(needs)))
  if (unread) parts.push(t('{n} unread').replace('{n}', String(unread)))
  return parts.join(', ')
}

// A chat's code facts for its row tooltip: the repository, the branch the chat
// works on and the folder it works in. Undefined outside code mode. The row has
// no mark of its own: the project row carries the glyph.
function codeBadgeTitle(chat: ChatInfo, repo: ProjectInfo['repo']): string | undefined {
  if (!inCodeMode(repo)) return undefined
  return chatCodeFacts(repo, chat.repo_location)
}

// The project row's tooltip: the action, then the repository when the project's
// chats work in code mode.
function projectRowTitle(project: ProjectInfo): string {
  return inCodeMode(project.repo)
    ? `${t('Open project page')}\n${projectCodeTitle(project.repo)}`
    : t('Open project page')
}

// Which relation the task badge stands for: the board task is delegated to
// this chat, or the chat is only linked to it. The word on the badge stays
// `task`; the qualifier is in the tooltip and the accessible name, so a
// linked chat never claims to be the task's attempt.
function taskBadgeTitle(chat: ChatInfo): string {
  return taskSignals.isDelegatedChat(chat) ? t('Delegated board task') : t('Linked to a board task')
}

// The chat row's own title: the chat's name, the row's guidance, and, in code
// mode, the repository facts. A mouse hides the row's marks while its actions
// show, so the facts live here too, where they stay reachable.
function chatRowTitle(chat: ChatInfo, repo: ProjectInfo['repo']): string {
  if (chat.local === false) return `${chat.title}\n${t('This chat lives on another instance')}`
  const lines = [chat.title, t('Drag to move to another project')]
  const task = taskSignals.isTaskChat(chat) ? taskBadgeTitle(chat) : ''
  if (task) lines.push(task)
  const facts = codeBadgeTitle(chat, repo)
  if (facts) lines.push(facts)
  return lines.join('\n')
}

function workspaceInitial(workspace: string): string {
  return (workspaceLabel(workspace).trim()[0] || '·').toUpperCase()
}

function focusWorkspaceItem(item: HTMLElement | null | undefined): void {
  item?.focus({ preventScroll: true })
  item?.scrollIntoView?.({ block: 'nearest' })
  const menu = workspaceScopeMenu.value
  if (menu && item === menu.querySelector('[role="menuitem"]')) menu.scrollTop = 0
}

function measureWorkspaceMenu(): void {
  const sidebar = workspaceScopeEl.value?.closest<HTMLElement>('.sidebar')
  if (!sidebar || !workspaceScopeOpen.value) return
  const viewport = window.visualViewport
  const bounds = sidebar.getBoundingClientRect()
  const top = bounds.top
  const visibleTop = Math.max(top, viewport?.offsetTop ?? 0)
  const visibleBottom = viewport ? viewport.offsetTop + viewport.height : window.innerHeight
  if (top >= visibleBottom || bounds.bottom < visibleTop) {
    closeWorkspaceMenu(false)
    return
  }
  workspaceSidebarMaxHeight.value = Math.max(0, visibleBottom - top)
  void nextTick(() => {
    if (!workspaceScopeOpen.value) return
    const trigger = workspaceScopeTrigger.value
    // Reserve the 4px trigger gap and an 8px visible-viewport margin.
    if (trigger) workspaceMenuMaxHeight.value = Math.max(0, trigger.getBoundingClientRect().top - visibleTop - 12)
  })
}

watch(workspaceScopeOpen, (open, _old, onCleanup) => {
  if (!open) {
    workspaceSidebarMaxHeight.value = null
    return
  }
  const viewport = window.visualViewport
  window.addEventListener('resize', measureWorkspaceMenu)
  viewport?.addEventListener('resize', measureWorkspaceMenu)
  viewport?.addEventListener('scroll', measureWorkspaceMenu)
  measureWorkspaceMenu()
  onCleanup(() => {
    window.removeEventListener('resize', measureWorkspaceMenu)
    viewport?.removeEventListener('resize', measureWorkspaceMenu)
    viewport?.removeEventListener('scroll', measureWorkspaceMenu)
    workspaceSidebarMaxHeight.value = null
  })
})
watch(() => props.collapsed, collapsed => { if (collapsed) closeWorkspaceMenu(false) })

function openWorkspaceMenu(): void {
  if (!canOpenWorkspaceMenu.value || workspaceScopeOpen.value) return
  workspaceScopeOpen.value = true
  void nextTick(async () => {
    measureWorkspaceMenu()
    await nextTick()
    if (workspaceScopeOpen.value) focusWorkspaceItem(workspaceScopeMenu.value?.querySelector<HTMLElement>('[role="menuitem"]'))
  })
}

function closeWorkspaceMenu(restoreFocus = false): void {
  if (!workspaceScopeOpen.value) return
  workspaceScopeOpen.value = false
  if (restoreFocus) void nextTick(() => workspaceScopeTrigger.value?.focus())
}

function toggleWorkspaceMenu(): void {
  if (!canOpenWorkspaceMenu.value) return
  if (workspaceScopeOpen.value) closeWorkspaceMenu(true)
  else openWorkspaceMenu()
}

function selectWorkspaceScope(workspace: string): void {
  closeWorkspaceMenu(true)
  if (props.mode === 'schedules') {
    void selectAutomationWorkspace(workspace)
    return
  }
  // From a chat or project, switching lands on the new workspace's Home, the
  // same as its number key. Views with no chat to leave stay where they are.
  void store.switchWorkspace(workspace, {
    transition: !props.mode || props.mode === 'chat' || props.mode === 'project'
      || (props.mode === 'artifacts' && !!(route.params.artifactId || route.query.project_id)),
  })
}

function onWorkspaceMenuKeydown(event: KeyboardEvent): void {
  const items = Array.from(workspaceScopeMenu.value?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])
  if (!items.length) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    closeWorkspaceMenu(true)
    return
  }
  if (event.key === 'Tab') {
    closeWorkspaceMenu(false)
    return
  }
  const current = items.indexOf(document.activeElement as HTMLElement)
  let next = current
  if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = items.length - 1
  else if (current < 0) next = event.key === 'ArrowUp' ? items.length - 1 : 0
  else if (event.key === 'ArrowDown') next = (current + 1) % items.length
  else if (event.key === 'ArrowUp') next = (current - 1 + items.length) % items.length
  else return
  event.preventDefault()
  focusWorkspaceItem(items[next])
}

function closeWorkspaceMenuOnOutside(event: MouseEvent): void {
  if (!workspaceScopeOpen.value) return
  const target = event.target as Node | null
  if (target && workspaceScopeEl.value?.contains(target)) return
  closeWorkspaceMenu(false)
}

// The selected workspace's automations: what Automations lists and counts.
const workspaceSchedules = useWorkspaceSchedules()

// ── Automations: the three pages, their counts, and Next up ──────────────
const webhookStore = shallowRef<ReturnType<typeof useWebhookStore>>()
const routeScheduleId = computed(() => (typeof route.params.scheduleId === 'string' ? route.params.scheduleId : ''))
const automationsPage = computed<AutomationsPage>(() => automationsPageFor(
  route.path,
  taskStore.schedules.find(s => s.schedule_id === routeScheduleId.value),
))
const automationGroups = computed(() => groupAutomations(workspaceSchedules.value))
// Counts appear once their list has answered for this workspace, never a
// guess: the webhook count waits for the triggers' own first read.
const automationsCounts = computed<Partial<Record<AutomationsPage, number>>>(() => {
  const counts: Partial<Record<AutomationsPage, number>> = {}
  if (taskStore.schedulesLoaded) {
    counts.schedules = automationGroups.value.system.length + automationGroups.value.routines.length
    counts.loops = automationGroups.value.loops.length
  }
  const webhooks = webhookStore.value
  if (webhooks && webhooks.loadedWorkspace === store.activeWorkspace) counts.webhooks = webhooks.triggers.length
  return counts
})
// A routine that missed a run or failed puts the alert on Schedules, the page
// whose row carries it, as the Automations destination does above.
const schedulesNeedLook = computed(() => [...automationGroups.value.system, ...automationGroups.value.routines]
  .some(scheduleNeedsAttention))
function automationsSubnavLabel(page: AutomationsPage, label: string): string {
  const count = automationsCounts.value[page]
  const parts = [count === undefined ? label : `${label}, ${count}`]
  if (page === 'schedules' && schedulesNeedLook.value) parts.push(t('attention required'))
  return parts.join(', ')
}
// The triggers are their own read; the sidebar asks for them once Automations is showing.
watch(
  () => (props.mode === 'schedules' && !props.collapsed ? store.activeWorkspace : ''),
  async (workspace, _, onCleanup) => {
    if (!workspace) return
    // Keep webhook management off Home and chat. A late import must not start
    // a read for a workspace the user has already left.
    let cancelled = false
    onCleanup(() => { cancelled = true })
    const module = await import('../stores/webhooks').catch(() => null)
    if (cancelled || !module) return
    webhookStore.value = module.useWebhookStore()
    await webhookStore.value.ensureLoaded(workspace).catch(() => {})
  },
  { immediate: true },
)
// Next up's "in 9h" stays current while the sidebar is open.
const nowTick = ref(Date.now())
let nowTimer: number | undefined
onMounted(() => { nowTimer = window.setInterval(() => { nowTick.value = Date.now() }, 60_000) })
onBeforeUnmount(() => { if (nowTimer !== undefined) window.clearInterval(nowTimer) })
const nextUp = computed(() => nextUpSchedules(workspaceSchedules.value))
function nextUpWorking(s: Schedule): boolean {
  return lastRunState(s, id => store.isChatStreaming(id)) === 'working'
}

// Badges use taskSignals. Only the expanded Tasks list needs the editor store.
const TaskSidebarList = defineAsyncComponent({
  loader: () => import('./TaskSidebarList.vue'),
  loadingComponent: () => h(SidebarListSkeleton, { label: t('Loading tasks'), groups: 2, rows: 2 }),
  delay: 0,
  errorComponent: chunkError('Tasks'),
})
const contextListEl = ref<HTMLElement | null>(null)

// ── Keyboard navigation for the schedules list: one flat list, the same
// roaming as Home's chats and the Automations overview (lib/listRoaming.ts). ──

function onArrow(key: string): boolean {
  if (props.collapsed) return false
  if (props.mode === 'tasks') {
    // The task lanes read top to bottom as one list, like the automation groups.
    const tasksRows = Array.from(contextListEl.value?.querySelectorAll<HTMLElement>('.task-sidebar-item') ?? [])
    const open = contextListEl.value?.querySelector<HTMLElement>('.task-sidebar-item.active')
    return roamFocus([tasksRows], key, 'list', () => listAnchor(tasksRows, open))
  }
  const rows = Array.from(contextListEl.value?.querySelectorAll<HTMLElement>('.schedule-item:not([aria-disabled="true"])') ?? [])
  // Arrows start where the user is: the row for the open automation.
  const current = contextListEl.value?.querySelector<HTMLElement>('.schedule-item.active')
  return roamFocus([rows], key, 'list', () => listAnchor(rows, current))
}

defineExpose({ quickActions, createNamedProject, onArrow, openProject, selectWorkspaceScope })

async function selectAutomationWorkspace(workspace: string) {
  if (store.activeWorkspace !== workspace) {
    if ((await store.switchWorkspace(workspace, { transition: false })) === false) return
  }
  // The list page stays; an open automation belonged to the other workspace.
  if (props.mode === 'schedules') await router.push(automationsPagePath(automationsPage.value))
}

function missedCountFor(workspace: string): number {
  return taskStore.schedules.filter(
    // Same arguments as `workspaceSchedules`, or the badge counts a different
    // set than the list below it: an entry with no stored workspace (every
    // chat-bound one created before the stamp landed) resolves only through
    // the chat/project fallback.
    s => s.enabled && s.missed && scheduleInWorkspace(
      s, workspace, store.chats, store.projects,
    ),
  ).length
}

import type { ChatInfo, ProjectInfo, Schedule } from '../lib/types'

const { width } = useWindowSize({ listenOrientation: false })
function openProject(projectId: string) {
  router.push(`/project/${projectId}`)
  emit('chat-selected') // collapse sidebar on mobile
}

const expandedProjects = reactive(new Set<string>())
const projectMenu = ref<string | null>(null)
const chatMenu = ref<string | null>(null)
type MenuReference = HTMLElement | { getBoundingClientRect: () => DOMRect }
const projectMenuAnchor = ref<MenuReference | null>(null)
const chatMenuAnchor = ref<MenuReference | null>(null)
const projectMenuFromContext = ref(false)
const chatMenuFromContext = ref(false)
const projectMenuReference = computed(() => projectMenuAnchor.value ?? undefined)
const chatMenuReference = computed(() => chatMenuAnchor.value ?? undefined)
const moveSubmenu = ref(false)
const editingProject = ref<string | null>(null)
const renameFields = shallowRef<InstanceType<typeof DictationField>[]>([])
const renameDraft = ref('')
const renamingChat = ref<string | null>(null)
const renameValue = ref('')
const dictatingRename = ref(false)
// Match Home's visible chats and selected workspace; the store owns working.
const isAnyChatWorking = computed(() => store.activeChatsAll.some(
  chat => store.projectFor(chat.chat_id)?.workspace === store.activeWorkspace
    && store.chatReplyPending(chat.chat_id) && !store.chatStalled(chat.chat_id),
))

const hasAutomationWarning = computed(() => {
  // Scoped like `missedCountFor`, so the colour and the count describe the
  // same set as the Automations list.
  return taskStore.schedules.some(s => (
    scheduleInWorkspace(s, store.activeWorkspace, store.chats, store.projects)
    && scheduleNeedsAttention(s)
  ))
})
// Destination projects for "Move to..." — same workspace as the chat,
// excluding the chat's current project. Backend rejects cross-workspace moves.
const chatMenuChat = computed<ChatInfo | null>(() => {
  const cid = chatMenu.value
  if (!cid) return null
  return store.chats.find(c => c.chat_id === cid) || null
})

const moveTargets = computed(() => chatActions.moveTargets(chatMenuChat.value))

function contextReference(event: MouseEvent): MenuReference {
  const x = event.clientX
  const y = event.clientY
  return {
    getBoundingClientRect: () => ({
      x,
      y,
      left: x,
      right: x,
      top: y,
      bottom: y,
      width: 0,
      height: 0,
      toJSON: () => ({}),
    } as DOMRect),
  }
}

function onProjectMenuOpenChange(projectId: string, nextOpen: boolean): void {
  if (nextOpen) {
    projectMenuAction = false
    projectMenu.value = projectId
    return
  }
  if (projectMenu.value === projectId) {
    projectMenu.value = null
    projectMenuAnchor.value = null
    projectMenuFromContext.value = false
  }
}

function onChatMenuOpenChange(chatId: string, nextOpen: boolean): void {
  if (nextOpen) {
    chatMenu.value = chatId
    return
  }
  if (chatMenu.value === chatId) closeChatMenus()
}

function useProjectActionAnchor(): void {
  projectMenuAnchor.value = null
  projectMenuFromContext.value = false
}

function useChatActionAnchor(): void {
  chatMenuAnchor.value = null
  chatMenuFromContext.value = false
}

function openProjectMenuAt(event: MouseEvent, project: ProjectInfo): void {
  if (project.is_auto) {
    closeProjectMenu()
    return
  }
  if (projectMenu.value === project.project_id) {
    closeProjectMenu()
    return
  }
  projectMenuAnchor.value = contextReference(event)
  projectMenuFromContext.value = true
  projectMenu.value = project.project_id
}

function openChatMenuAt(event: MouseEvent, chatId: string): void {
  if (chatMenu.value === chatId) {
    closeChatMenus()
    return
  }
  chatMenuAnchor.value = contextReference(event)
  chatMenuFromContext.value = true
  chatMenu.value = chatId
}

function closeProjectMenu(): void {
  projectMenu.value = null
  projectMenuAnchor.value = null
  projectMenuFromContext.value = false
}

function closeChatMenus(): void {
  chatMenu.value = null
  chatMenuAnchor.value = null
  chatMenuFromContext.value = false
  moveSubmenu.value = false
}

// Reset the submenu whenever the active chat menu changes (open, close,
// switch chats), so re-opening always starts at the top-level menu.
watch(chatMenu, () => { moveSubmenu.value = false })

async function doMoveChat(targetProjectId: string) {
  const cid = chatMenu.value
  closeChatMenus()
  if (!cid) return
  await moveChatToProject(cid, targetProjectId)
}

async function moveChatToProject(chatId: string, targetProjectId: string) {
  if (await chatActions.moveChat(chatId, targetProjectId)) {
    expandedProjects.add(targetProjectId)
  }
}

// Auto-expand all projects when they load (and keep new ones expanded)
watch(() => store.workspaceProjects, (projects) => {
  for (const p of projects) {
    expandedProjects.add(p.project_id)
  }
}, { immediate: true })

watch(() => store.activeChatId, (chatId) => {
  if (!chatId) return
  const project = store.projectFor(chatId)
  if (project) {
    expandedProjects.add(project.project_id)
  }
}, { immediate: true })

function selectChat(chatId: string) {
  // A split with its second pane focused: the click goes to that pane, not the main one.
  if (props.focusedBesideChatId) emit('select-beside', chatId)
  else store.switchChat(chatId)
  emit('chat-selected')
}

// ── Drag-to-reorder projects ──────────────────────────────────────────────
// Projects are sorted by the pointer engine (useDragSort) through their header
// surface, with Move up / Move down in the menu as the keyboard and touch path.
// General and the auto-managed projects are pinned: they cannot start a drag,
// are not in the engine's list, and render first. Chats still move between
// projects with native HTML drag and drop.
const PROJECTS_SCOPE = 'projects'
const dragChatId = ref<string | null>(null)
const expandedChats = computed(() => Object.fromEntries(
  [...expandedProjects].map(id => [id, store.projectChats(id)]),
))
const dragChatProjectId = ref<string | null>(null)
const dragOverProjectId = ref<string | null>(null)

function isReorderable(project: ProjectInfo): boolean {
  return !project.is_auto
}

const reorderableIds = computed(() => store.reorderableProjects.map(p => p.project_id))
const projectListRoot = shallowRef<HTMLElement | null>(null)
// A function ref on the TransitionGroup receives its instance; the engine
// needs the list element.
function setProjectListRoot(instance: unknown) {
  projectListRoot.value = (instance as { $el?: HTMLElement } | null)?.$el ?? null
}
const projectSortMessage = ref('')

function projectPosition(projectId: string): number {
  return reorderableIds.value.indexOf(projectId)
}

function projectGroupEl(projectId: string): HTMLElement | null {
  const groups = projectListRoot.value?.querySelectorAll<HTMLElement>('[data-project-id]') ?? []
  for (const group of groups) if (group.dataset.projectId === projectId) return group
  return null
}

function projectActionsTrigger(id: string): HTMLElement | null {
  return projectGroupEl(id)?.querySelector<HTMLElement>('.project-actions-btn') ?? null
}

const projectMenuFocus = useMenuFocusReturn()
/**
 * True while a Move action owns its own focus return. Reka would otherwise put
 * focus back on the trigger a tick later, racing the write and stealing focus.
 */
let projectMenuAction = false

function onProjectMenuCloseAutoFocus(event: Event): void {
  // The flag stays set until this menu next opens, so every close-auto-focus a
  // Move action can produce is prevented, not just the first one.
  if (projectMenuAction) event.preventDefault()
}

/**
 * The project menu's Move up / Move down. The menu closes on the item's click and
 * focus falls to the document; return it to the row's actions trigger after the
 * write, unless the user has focused or pressed elsewhere in the meantime.
 */
function moveProjectFromMenu(project: ProjectInfo, direction: 'up' | 'down'): void {
  projectMenuAction = true
  const action = projectMenuFocus.arm(projectActionsTrigger(project.project_id))
  void projectDrag.move(project.project_id, PROJECTS_SCOPE, direction).then(async () => {
    // Let the menu finish closing before deciding where focus is; a move refused
    // by another in-flight write settles on the same tick as the click.
    await nextTick()
    await action.restore(() => projectActionsTrigger(project.project_id))
  })
}

async function commitProjectOrder(commit: DragCommit): Promise<boolean> {
  const expected = reorderableIds.value
  const ids = expected.filter(id => id !== commit.id)
  ids.splice(commit.index, 0, commit.id)
  const result = await store.reorderProjects(ids, expected)
  if (result.ok) return true
  projectSortMessage.value = `${t('Could not save the project order')}. ${result.message}`
  store.pushErrorToast(t('Could not save the project order'), result.message)
  return false
}

const projectDrag = useDragSort({
  root: projectListRoot,
  scopes: () => [{ id: PROJECTS_SCOPE, el: () => projectListRoot.value }],
  itemIds: () => reorderableIds.value,
  itemEl: projectGroupEl,
  canDrag: id => reorderableIds.value.includes(id) && editingProject.value !== id,
  label: id => store.workspaceProjects.find(p => p.project_id === id)?.name ?? t('project'),
  scopeLabel: () => 'projects',
  onCommit: commitProjectOrder,
})

// The pinned rows first, as the server orders them, then the sortable ones
// with the engine's placeholder.
const projectEntries = computed<Array<{ project: ProjectInfo | null }>>(() => {
  const byId = new Map(store.workspaceProjects.map(p => [p.project_id, p]))
  const pinned = store.workspaceProjects.filter(p => !isReorderable(p))
  const sortable = projectDrag.entriesFor(PROJECTS_SCOPE).map(entry =>
    entry.kind === 'placeholder' ? null : (byId.get(entry.id) ?? null),
  )
  return [...pinned.map(project => ({ project })), ...sortable.map(project => ({ project }))]
})

// Mine wins over the engine's own text, so a failed save is not overwritten by
// the engine's generic one; a new pickup clears it.
const projectLiveMessage = computed(() => projectSortMessage.value || projectDrag.announcement.value)
watch(() => projectDrag.drag.value?.id, id => { if (id) projectSortMessage.value = '' })

watch(() => store.activeWorkspace, () => projectDrag.cancel())
watch(() => store.projectOrderEpoch, () => {
  if (!projectDrag.drag.value) return
  projectDrag.cancel()
  projectSortMessage.value = t('Projects were reordered elsewhere, so your move was cancelled.')
})

function onChatDragStart(chat: ChatInfo, event: DragEvent) {
  if (chat.local === false) return
  dragChatId.value = chat.chat_id
  dragChatProjectId.value = chat.project_id
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('application/x-ciaobot-chat', chat.chat_id)
    // Keep a text payload for browsers that do not expose custom MIME types.
    event.dataTransfer.setData('text/plain', chat.chat_id)
  }
}

function onProjectDragOver(project: ProjectInfo) {
  if (!dragChatId.value) return
  if (dragChatProjectId.value === project.project_id) {
    dragOverProjectId.value = null
    return
  }
  dragOverProjectId.value = project.project_id
}

function onProjectDrop(target: ProjectInfo) {
  const draggedChatId = dragChatId.value
  const draggedChatProjectId = dragChatProjectId.value
  if (!draggedChatId) return
  onChatDragEnd()
  if (!draggedChatProjectId || draggedChatProjectId === target.project_id) return
  void moveChatToProject(draggedChatId, target.project_id)
}

function onChatDragEnd() {
  dragChatId.value = null
  dragChatProjectId.value = null
  dragOverProjectId.value = null
}

function isDragOverProject(project: ProjectInfo): boolean {
  return dragOverProjectId.value === project.project_id
}

function toggleProject(id: string) {
  if (expandedProjects.has(id)) {
    expandedProjects.delete(id)
  } else {
    expandedProjects.add(id)
  }
}

// `window.prompt` cannot be used here: wry's WKUIDelegate never shows it, so in
// the desktop app it returned null and this button did nothing at all. See
// lib/prompt.
async function createNamedProject(name: string) {
  const workspace = store.activeWorkspace
  const p = await store.createProject(name)
  if (workspace !== store.activeWorkspace) return
  expandedProjects.add(p.project_id)
  openProject(p.project_id)
}

async function addProject() {
  const name = await askPrompt(t('Project name'), { title: t('New project') })
  if (!name) return
  try {
    await createNamedProject(name)
  } catch (e) {
    // A failed create used to reject silently, leaving the same "nothing
    // happened" symptom the missing dialog caused. `alert` is also a no-op in
    // the desktop webview, so surface it as a toast.
    store.pushErrorToast(t('Could not create project'), errorMessage(e))
  }
}


const { settings: keyboardSettings } = useKeyboardSettings()
const shortcutProfile = currentShortcutProfile()
const appleKeyboard = isAppleProfile(shortcutProfile)
const workspaceShortcuts = computed(() => {
  const shortcuts = new Map<string, { aria: string; label: string; mark: string }>()
  for (const [index, workspace] of store.workspaceOptions.slice(0, 9).entries()) {
    const id = `workspace${index + 1}` as ShortcutId
    const binding = effectiveBinding(keyboardSettings.value, id, shortcutProfile)
    const aria = ariaBinding(binding, appleKeyboard)
    if (!aria) continue
    const label = displayBinding(binding, appleKeyboard)
    shortcuts.set(workspace.name, { aria, label, mark: label.length <= 2 ? label : '' })
  }
  return shortcuts
})

function colorForChat(chat: { project_id: string }) {
  const project = store.projects.find(item => item.project_id === chat.project_id)
  return workspaceAccent(store.workspaces, project?.workspace, store.activeWorkspace)
}

function colorForProject(workspace: string) {
  return workspaceAccent(store.workspaces, workspace, store.activeWorkspace)
}

// ── Completed (archived) projects ──────────────────────────────────────
type CompletedProject = { stem: string; name: string; context: string; workspace: string; vault_doc_path?: string }
const archiveOpen = ref(false)
const loadingCompleted = ref(false)
const completedProjects = ref<CompletedProject[]>([])
const restoringStem = ref<string | null>(null)

async function openArchive() {
  archiveOpen.value = true
  loadingCompleted.value = true
  try {
    completedProjects.value = await store.fetchCompletedProjects()
  } catch (e) {
    store.pushErrorToast(t('Could not load completed projects'), `${errorMessage(e)}`)
    archiveOpen.value = false
  } finally {
    loadingCompleted.value = false
  }
}

function openCompletedDoc(cp: CompletedProject) {
  if (!cp.vault_doc_path) return
  void fileViewer.open(cp.vault_doc_path)
}

async function doRestore(cp: CompletedProject) {
  if (restoringStem.value) return
  restoringStem.value = cp.stem
  try {
    const restored = await store.restoreProject(cp.workspace, cp.stem)
    completedProjects.value = completedProjects.value.filter(p => p.stem !== cp.stem)
    if (restored) expandedProjects.add(restored.project_id)
    if (!completedProjects.value.length) archiveOpen.value = false
  } catch (e) {
    store.pushErrorToast(t('Could not restore project'), `${errorMessage(e)}`, {
      source: { workspace: cp.workspace, completedProject: cp.stem },
    })
  } finally {
    restoringStem.value = null
  }
}

function startEditProject(id: string) {
  renameDraft.value = store.projects.find(p => p.project_id === id)?.name ?? ''
  editingProject.value = id
  closeProjectMenu()
}

// The drawer's context list is its own scroller. With the iOS keyboard up it
// ends above the keys, so a project row near the bottom needs to be scrolled
// back into that visible box when the keyboard opens and the drawer shrinks.
const PROJECT_EDIT_MARGIN = 12

function revealProjectEditor(): void {
  if (!editingProject.value) return
  const scroller = contextListEl.value
  const input = scroller?.querySelector<HTMLElement>('.edit-input')
  if (!scroller || !input) return
  const row = input.closest<HTMLElement>('.project-header') ?? input
  const view = scroller.getBoundingClientRect()
  const bounds = row.getBoundingClientRect()
  // The keyboard can leave only about one row of context visible; never pad a
  // short scroller so hard that the row itself spills past the opposite edge.
  const margin = Math.min(PROJECT_EDIT_MARGIN, Math.max(0, (view.height - bounds.height) / 2))
  if (bounds.bottom > view.bottom - margin) {
    scroller.scrollTop += bounds.bottom - (view.bottom - margin)
  } else if (bounds.top < view.top + margin) {
    scroller.scrollTop -= (view.top + margin) - bounds.top
  }
}

watch(editingProject, (id, _old, onCleanup) => {
  if (!id) return
  const viewport = window.visualViewport
  // --app-h changes on the same visual-viewport resize; wait for layout so
  // the scroller's new bounds are what we measure.
  const reveal = () => { void nextTick(revealProjectEditor) }
  window.addEventListener('resize', reveal)
  viewport?.addEventListener('resize', reveal)
  void nextTick(revealProjectEditor)
  onCleanup(() => {
    window.removeEventListener('resize', reveal)
    viewport?.removeEventListener('resize', reveal)
  })
})

async function finishEditProject(event: Event, id: string) {
  const input = event.target as HTMLInputElement
  const field = renameFields.value[0]
  if (!field || editingProject.value !== id || !(await field.finish())) return
  if (editingProject.value !== id || field !== renameFields.value[0]) return
  const name = input.value.trim()
  editingProject.value = null
  if (name) {
    await store.updateProject(id, { name })
  }
}

async function confirmDeleteProject(id: string) {
  closeProjectMenu()
  const project = store.projects.find(p => p.project_id === id)
  if (!project) return
  const chatCount = store.chats.filter(c => c.project_id === id).length
  if (!await askConfirm(projectDeleteMessage(project, chatCount), {
    title: t('Delete project'),
    confirmLabel: t('Delete project'),
    destructive: true,
  })) return
  try {
    const report = await store.deleteProject(id)
    store.pushToast({
      chat_id: '',
      title: t('Project deleted'),
      body: projectDeleteToastBody(report),
    })
  } catch (e) {
    store.pushErrorToast(t('Could not delete project'), `${errorMessage(e)}`, { source: { projectId: id } })
  }
}

// The project-local "+" already names its project; Home owns its own picker.
async function chooseNewChat(workspace: string, preferredProjectId?: string) {
  const projectId = preferredProjectId
    || homeNewChatProjectId.value
    || await openNewChatPicker({ workspace })
  if (!projectId) return
  expandedProjects.add(projectId)
  await store.newChatInProject(projectId)
}

function startRenameChat(chatId: string) {
  closeChatMenus()
  const chat = store.chats.find(c => c.chat_id === chatId)
  renameValue.value = chat?.title || ''
  renamingChat.value = chatId
}

async function doRenameChat() {
  if (dictatingRename.value) return
  if (renamingChat.value && renameValue.value.trim()) {
    await store.renameChat(renamingChat.value, renameValue.value.trim())
  }
  renamingChat.value = null
}

async function copyChatId(chatId: string) {
  closeChatMenus()
  await chatActions.copyChatId(chatId)
}

async function doToggleRead(chat: ChatInfo) {
  closeChatMenus()
  await toggleChatRead(chat)
}

// Both optimistic archives and socket events set archived. Moving, deleting
// or filtering a chat also unmounts its row, but should leave no trace.
function leaveChatRow(element: Element, done: () => void) {
  const row = element as HTMLElement
  if (!store.chatById(row.dataset.chatId!)?.archived || !row.animate ||
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    done()
    return
  }
  // Collapse the measured wrapper so subsequent projects move with the chats.
  row.inert = true
  row.style.overflow = 'hidden'
  const animation = row.animate([
    { height: `${row.offsetHeight}px`, opacity: 1, transform: 'translateX(0)' },
    { height: `${row.offsetHeight}px`, opacity: .15, transform: 'translateX(-8px)', offset: .4 },
    { height: '0px', opacity: 0, transform: 'translateX(-10px)' },
  ], { duration: 210, easing: getComputedStyle(row).getPropertyValue('--ease').trim() || 'ease-out' })
  animation.finished.then(done, done)
}

async function doArchiveChat(chatId: string) {
  closeChatMenus()
  const chat = store.chats.find(c => c.chat_id === chatId)
  if (!chat) return
  try {
    await archiveChatWithTaskCheck(chat)
  } catch {
    // archiveChat reconnected the sockets and raised an error toast already;
    // swallow the rejection so it is not an unhandled one.
  }
}

async function setRetry(chatId: string) {
  closeChatMenus()
  await chatActions.setRetry(chatId)
}

async function stopLiteralRetry(chatId: string, scheduleId: string) {
  closeChatMenus()
  await chatActions.stopLiteralRetry(chatId, scheduleId)
}

async function confirmDeleteChat(chatId: string) {
  closeChatMenus()
  await chatActions.deleteChat(chatId)
}
</script>

<style scoped>
.sidebar {
  box-sizing: border-box;
  /* Fallback only: ChatLayout sets the real width inline (drag-resizable,
     remembered per user). Matches DEFAULT_SIDEBAR_WIDTH so the two agree
     before that inline style applies. */
  width: 340px;
  min-width: 340px;
  --expanded-sidebar-width: 339px;
  background: var(--bg2);
  border-right: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  /* Project list scrolls internally; keeping overflow off the outer
     sidebar prevents double-scroll and keeps the footer fixed. */
  overflow: hidden;
  transition: transform 0.22s var(--ease);
  padding-top: var(--chrome-top);
  padding-left: var(--safe-left);
  padding-bottom: var(--safe-bottom);
}

.sidebar.collapsed {
  width: 48px;
  min-width: 48px;
}

@media (width >= 768px) and (prefers-reduced-motion: no-preference) {
  .sidebar {
    transition: width 220ms var(--ease), min-width 220ms var(--ease);
  }
  .sidebar.collapsed { transition-duration: 167ms; }
  /* Reveal the full-size rows through the clipped sidebar. A narrower
     container would rewrap the toolbar and recenter its icons every frame. */
  .sidebar:not(.collapsed) > :is(.sidebar-header, .sidebar-context, .workspace-scope) {
    min-width: calc(var(--expanded-sidebar-width) - 2 * var(--sidebar-row-margin, 0px));
    box-sizing: border-box;
  }
  .sidebar.collapsed > :is(.sidebar-header, .sidebar-history-rail) {
    width: 47px;
    box-sizing: border-box;
  }
}
@media (prefers-reduced-motion: reduce) {
  .sidebar { transition: none; }
}

.sidebar-header {
  display: flex;
  align-items: center;
  gap: 8px;
  /* Keep the collapsed rail aligned with the pane header. */
  height: 61px;
  flex-shrink: 0;
  padding: 8px;
  border-bottom: 1px solid var(--border);
}

.sidebar.collapsed .sidebar-header {
  justify-content: center;
  padding-inline: 0;
}

/* Reserve the entire target. The default negative touch-hit margins would
   overlap adjacent controls and give the next button part of the hit area. */
.sidebar.collapsed :deep(.touch-hit) {
  --touch-hit-visual: var(--touch);
  width: var(--touch);
  height: var(--touch);
  flex: none;
  border-radius: var(--radius-sm);
}
.sidebar.collapsed :deep(.touch-hit:enabled:active::before) {
  background: var(--bg3);
}

/* The header only scrolls when the pane is too short to fit it. */
.sidebar-header--expanded {
  flex-direction: column;
  align-items: stretch;
  gap: 0;
  height: auto;
  flex-shrink: 1;
  min-height: 0;
  /* Keep the 48px footer, its bottom gap and one contextual touch row. */
  max-height: calc(100% - 48px - var(--space-3) - var(--touch));
  overflow-y: auto;
  padding: 10px 12px 12px;
}

.sidebar-brand-row {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}

.sidebar-header--expanded .sidebar-brand-row {
  margin: 0 0 10px 4px;
}

.sidebar-header--expanded .toggle-btn {
  flex: none;
  margin-left: auto;
}

/* Touch targets grow the row's controls to 44px boxes; the tighter gap keeps
   the collapse control inside the 320px phone drawer. */
@media (pointer: coarse) {
  .sidebar-header--expanded .sidebar-brand-row { gap: 2px; flex-wrap: wrap; }
  .sidebar-header--expanded .sidebar-brand-row :deep(.touch-hit) {
    flex: none;
    margin: 0;
  }
}

.sidebar-brand-row :deep(.sidebar-brand) {
  min-height: 30px;
}

/* Key hints: the chord or digit that reaches this control. */
.sidebar-keycap {
  display: inline-grid;
  place-items: center;
  flex: 0 0 auto;
  min-width: 19px;
  height: 19px;
  padding: 0 4px;
  box-sizing: border-box;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-xs);
  color: var(--fg3);
  font: 700 10px/1 var(--font-mono);
}

.sidebar-history {
  display: flex;
  align-items: center;
  margin-left: auto;
}
.sidebar-history-rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: 8px 0;
  overflow-y: auto;
}
.sidebar-history--rail {
  flex-direction: column;
  margin-left: 0;
  gap: 2px;
}
.history-btn {
  width: 30px;
  height: 30px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--radius-sm);
  background: none;
  color: var(--fg2);
  cursor: pointer;
  transition: color 120ms var(--ease);
}
.history-btn:hover:not(:disabled) { color: var(--fg); }
.history-btn:disabled { color: var(--fg3); opacity: 0.45; cursor: default; }
.history-btn:disabled::before { background: transparent; }
.history-divider {
  flex: none;
  width: 1px;
  height: 16px;
  margin: 0 2px;
  background: var(--border);
}
/* The history pair already pushes the row's trailing group right. */
.sidebar-header--expanded .history-divider ~ .toggle-btn { margin-left: 0; }

.toggle-btn {
  background: none;
  border: none;
  color: var(--fg2);
  cursor: pointer;
  width: 30px;
  height: 30px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-sm);
  transition: color 120ms var(--ease), background 120ms var(--ease);
}
.toggle-btn:hover { color: var(--fg); }
.toggle-btn:active { transform: scale(0.94); }
.toggle-btn--collapsed svg { transform: scaleX(-1); }

.workspace-status-dot {
  width: 8px;
  height: 8px;
  flex: 0 0 auto;
  border-radius: 50%;
  background: var(--accent);
}

.sidebar-context {
  flex: 1 1 0;
  min-height: 0;
  min-width: 0;
  overflow-y: auto;
}
.chats-scroll-area {
  display: flex;
  flex-direction: column;
  padding: 8px 8px 12px;
}

/* Recent chats section above the project list. */
.recent-section {
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  overflow: hidden;
  margin-bottom: 10px;
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
}

.recent-label {
  display: flex;
  align-items: center;
  padding: 6px 10px;
  background: var(--bg2);
  border-bottom: 1px solid var(--border);
  font-size: var(--text-sm);
  color: var(--fg2);
  font-weight: 600;
  letter-spacing: 0.3px;
}

.recent-items {
  display: flex;
  flex-direction: column;
}

.recent-item {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: var(--touch);
  padding: 6px 10px;
  cursor: pointer;
  font-size: var(--text-base);
  color: var(--fg2);
  overflow: hidden;
  white-space: nowrap;
  border-bottom: 1px solid var(--border);
  border-radius: 0;
  border-left: 0;
  border-right: 0;
  border-top: 0;
  background: transparent;
  text-align: left;
}

.recent-item:last-child {
  border-bottom: none;
}

.recent-item:hover {
  background: var(--bg3);
  color: var(--fg);
}

.recent-item.active {
  background: var(--bg3);
  color: var(--fg);
  border-left: 2px solid var(--accent);
  padding-left: 8px;
}

.recent-item.remote,
.chat-item.remote {
  opacity: 0.5;
  cursor: default;
}

.remote-chip {
  display: inline-flex;
  align-items: center;
  height: 14px;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--bg3);
  color: var(--fg2);
  font-size: calc(9px * var(--font-scale));
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.4px;
  flex-shrink: 0;
}

.recent-title {
  flex-shrink: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.recent-project {
  font-size: calc(10px * var(--font-scale));
  color: var(--fg3);
  background: var(--bg);
  padding: 1px 5px;
  border-radius: 4px;
  flex-shrink: 0;
  max-width: 80px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.nav-links {
  display: grid;
  gap: 3px;
  margin: 12px 0 0;
  min-width: 0;
}

.sidebar-search {
  position: relative;
  margin-top: 10px;
}
.sidebar-search kbd {
  position: absolute;
  inset-inline-end: 11px;
  top: 50%;
  transform: translateY(-50%);
  pointer-events: none;
  font: var(--text-xs) var(--font-mono);
  color: var(--fg3);
}
.nav-item.sidebar-search-item {
  box-sizing: border-box;
  width: 100%;
  background: var(--bg);
  border-color: var(--border);
  font: inherit;
  text-align: left;
  appearance: none;
}
.sidebar-search-item::placeholder { color: var(--fg2); }
.sidebar-search-rail:hover { color: var(--fg); }
.sidebar-search-rail { display: flex; align-items: center; justify-content: center; color: var(--fg2); background: transparent; border: 0; cursor: pointer; }

.nav-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  min-height: 38px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: 7px;
  color: var(--fg2);
  text-decoration: none;
  transition: color 120ms var(--ease), background 120ms var(--ease), border-color 120ms var(--ease);
}

/* Static, so the badge inside it anchors to the row and lands at the right
   edge (prototype A's nav-badge) instead of covering the glyph. */
.nav-item-icon {
  position: static;
  display: inline-flex;
  width: 18px;
  height: 18px;
  flex: 0 0 18px;
  align-items: center;
  justify-content: center;
}

/* Subtle section counts: plain numerals on the right of the row, drawn from
   a data attribute so they stay out of the link's text (its aria-label
   carries the full sentence). One colour role per signal: every count is
   the same muted numeral, a failure is the accent alert glyph (.nav-item-alert),
   live work is the pixel grid, and the accent marks only the current row.
   Icons never change colour. */
.nav-item[data-count]::after,
.nav-item[data-note]::after {
  color: var(--fg3);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  font-variant-numeric: tabular-nums;
}
.nav-item[data-count]::after { content: attr(data-count); }
@media (prefers-reduced-motion: no-preference) {
  .nav-item.count-changed[data-count]::after { animation: count-in 150ms var(--ease); }
  .nav-item.count-changed.count-phase[data-count]::after { animation-name: count-next; }
}
@keyframes count-in { from { opacity: .45; transform: scale(.82); } }
@keyframes count-next { from { opacity: .45; transform: scale(.82); } }
.nav-item[data-note]::after { content: attr(data-note); font-family: var(--font); }

.nav-item-alert {
  display: inline-flex;
  flex: 0 0 auto;
}

/* Coarse pointers get the full 44px target on every rail row. */
@media (pointer: coarse) {
  .nav-item { min-height: var(--touch); }
}

/* aria-hidden because .nav-item already carries the full aria-label. It
   grows, so the dots and the count after it sit at the row's right edge. */
.nav-item-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  color: inherit;
  font-size: var(--text-base);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.nav-item:hover {
  color: var(--fg);
  background: var(--bg-elev);
}

.nav-item:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

.nav-item--active,
.nav-item--active:hover {
  border-color: color-mix(in srgb, var(--accent) 35%, var(--border));
  background: color-mix(in srgb, var(--accent) 13%, transparent);
  color: var(--fg);
}

.workspace-toggle {
  display: flex;
  flex-wrap: wrap;
  padding: 8px;
  gap: 4px;
}

.workspace-toggle button {
  flex: 1 1 0;
  min-width: 0;
  min-height: var(--touch);
  padding: 6px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg3);
  color: var(--fg);
  cursor: pointer;
  font-family: var(--font);
  font-size: var(--text-sm);
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  white-space: nowrap;
  transition: background 120ms var(--ease), border-color 120ms var(--ease), color 120ms var(--ease);
}

.workspace-toggle button:hover {
  background: var(--bg);
  border-color: var(--accent);
  color: var(--fg);
}

.workspace-toggle button.active {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 18%, var(--bg3));
}

/* Keep workspace status markers visually separate from the workspace name,
   matching the spacing used by project-level state dots. */
.workspace-toggle button .workspace-status-dot {
  margin-left: var(--space-2);
}

/* Prototype A's side-section label. */
.sidebar-list-label {
  margin: 4px 0 0;
  padding: 6px 10px 5px;
  color: var(--fg3);
  font: 600 var(--text-xs)/1.2 var(--font);
}

/* Flat rows rather than a bordered box per project: the tree keeps its
   structure (project header, its chats indented beneath) at list density. */
.project-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex-shrink: 0;
  /* The drag engine overrides this inline with the picked-up group's height. */
  --drag-item-height: 0px;
}

.project-group {
  border-radius: 7px;
}

.project-header {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 10px;
  border-radius: 7px;
  font-size: var(--text-base);
  /* The project is the group heading: full-strength text. Its chats sit
     beneath in the muted register, so the two levels never look alike. */
  color: var(--ink-project, var(--fg));
  font-weight: 600;
  min-height: var(--touch);
}

.project-header:hover {
  background: var(--bg-elev);
  color: var(--ink-project, var(--fg));
}

/* Fine pointers take prototype A's 36px row. The header's controls keep their
   44px boxes (negative margins); only the row's own padding shrinks. */
@media (pointer: fine) {
  .project-header {
    min-height: 36px;
    padding-block: 2px;
  }
}

@media (pointer: fine) and (hover: hover) {
  /* Idle project names may use the slots reserved for hover actions. Keep the
     buttons in the tab order at zero width; focusing or hovering restores the
     full target before it is activated. Clip the collapsed button's icon and
     padding, or they spill past the row and the sidebar scrolls sideways. */
  .project-header .project-actions-btn,
  .project-header .add-chat-btn {
    width: 0;
    min-width: 0;
    overflow: hidden;
  }

  /* An open menu owns the row's action slots for as long as it is open. Opening
     it moves focus into portalled content, so the header is neither hovered nor
     focus-within; restoring only ⋯ would collapse + and drag the anchor 44px
     right, taking the menu with it. Reserve both, exactly as hover does. */
  .project-header:hover .project-actions-btn,
  .project-header:focus-within .project-actions-btn,
  .project-actions-btn:focus,
  .project-actions-btn[data-state='open'],
  .project-header:hover .add-chat-btn,
  .project-header:focus-within .add-chat-btn,
  .project-header:has(.project-actions-btn[data-state='open']) .add-chat-btn,
  .add-chat-btn:focus {
    width: var(--touch);
    min-width: var(--touch);
  }

  .project-list .chat-item {
    min-height: 36px;
  }
}

/* A chat dragged over a project header draws an accent line where it will land.
   Project reordering is useDragSort's: the source group collapses while the
   overlay stands in for it, and the placeholder holds its height. The group's
   row gap is cancelled with it, so the rows below already sit where they land. */
.drag-source {
  height: 0;
  margin: 0 0 -6px;
  padding: 0;
  border: 0;
  overflow: hidden;
  opacity: 0;
}
.drag-placeholder {
  height: var(--drag-item-height);
  border: 1px dashed var(--border-strong);
  border-radius: 7px;
}
/* The commit handoff (useDragSort `settling`): the group takes its target slot
   as the placeholder leaves, so it vanishes rather than fading (no one-frame
   gap) and the commit-time FLIP does not replay the move. */
.drag-placeholder.drag-reorder-leave-active { display: none; }
.project-list.drag-settling .drag-reorder-move { transition: none; }
.drag-reorder-move {
  transition: transform 120ms var(--ease);
}
.project-group.drag-overlay {
  max-height: 60vh;
  overflow: hidden;
  background: var(--bg-elev);
}
@media (prefers-reduced-motion: reduce) {
  .drag-reorder-move {
    transition: none;
  }
}
.project-header.drag-over {
  box-shadow: inset 0 2px 0 0 var(--accent);
  background: var(--bg3);
}

.project-header.is-system .project-name {
  text-transform: none;
  letter-spacing: 0;
}
.project-header.is-system:hover .project-name { color: var(--fg); }

/* Auto-managed marker: a muted word, not a boxed uppercase chip. */
.system-chip {
  margin-left: 6px;
  color: var(--fg3);
  font-size: var(--text-xs);
  font-weight: 500;
  vertical-align: baseline;
}

.project-dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  margin-left: var(--space-2);
  border-radius: 50%;
  background: var(--fg3);
  vertical-align: middle;
}
.project-dot--needs {
  background: var(--accent);
}

.project-icon {
  display: inline-grid;
  place-items: center;
  flex: none;
  color: var(--fg3);
  width: var(--touch);
  height: var(--touch);
  margin: -6px 0 -6px -10px;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  text-align: center;
  user-select: none;
}
.project-icon:hover { color: var(--fg); }
.project-chevron { transition: transform 120ms var(--ease); }
.project-chevron.open { transform: rotate(90deg); }
@media (prefers-reduced-motion: reduce) { .project-chevron { transition: none; } }

/* A project's chats hang off a thin guide under its chevron, with their
   titles aligned to the project name, so membership reads at a glance. */
.chat-list {
  margin: 2px 0 2px 21px;
  border-left: 1px solid var(--border);
}

/* A flex row so only the name truncates: the auto chip and the collapsed
   state marks after it stay visible however long the name runs. */
.project-name {
  display: flex;
  flex: 1;
  align-items: center;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  cursor: pointer;
  min-height: var(--touch);
  margin: -6px 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  text-transform: inherit;
  letter-spacing: inherit;
}
.project-name:hover { color: var(--ink-project, var(--fg)); }
.project-name-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.project-name[aria-current="page"] { color: var(--accent); }
.project-header:has(.project-name[aria-current="page"]) { background: var(--bg3); }
.project-name > :not(.project-name-text) { flex-shrink: 0; }

/* The state marks sit flush after the name (the row has no gap), spaced the
   same 6px .badge already gives itself. Scoped here on purpose: the workspace
   pill puts the same marks in a flex row with a gap, where a margin would
   double up. */
.project-name .code-mark,
.project-name .project-working {
  margin-left: var(--space-2);
  vertical-align: middle;
}

.edit-input {
  flex: 1;
  font-size: var(--text-sm);
  padding: 2px 4px;
  background: var(--bg);
  border: 1px solid var(--accent);
  border-radius: 3px;
  color: var(--fg);
  font-family: var(--font);
}

.add-chat-btn {
  background: none;
  border: none;
  color: var(--fg2);
  cursor: pointer;
  font-size: calc(14px * var(--font-scale));
  width: var(--touch);
  height: var(--touch);
  margin: -6px -10px -6px 0;
  padding: 0;
  opacity: 0;
  transition: opacity 0.15s;
  min-width: var(--touch);
  text-align: center;
}

.project-header:hover .add-chat-btn {
  opacity: 1;
}
.add-chat-btn:focus-visible { opacity: 1; }

.add-chat-btn:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}

/* Project actions use the same 44px affordance as chat actions. The explicit
   trigger is what makes the context menu reachable by keyboard and touch;
   right-click still uses the same Reka menu at the pointer. */
.project-actions-btn {
  flex-shrink: 0;
  width: var(--touch);
  height: var(--touch);
  margin: -6px 0;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: none;
  color: var(--fg2);
  cursor: pointer;
  font-size: calc(14px * var(--font-scale));
  line-height: 1;
  opacity: 0;
  transition: opacity 100ms var(--ease), background 100ms var(--ease);
}
.project-header:hover .project-actions-btn,
.project-actions-btn:focus-visible,
.project-actions-btn[data-state='open'] { opacity: 1; }
.project-actions-btn:hover { color: var(--fg); background: var(--bg3); }
@media (hover: none) {
  .project-actions-btn { opacity: 0.6; }
  .add-chat-btn { opacity: 1; }
}

/* A chat row is a SidebarRow (which owns the row's look) indented under its
   project's guide line; the loading skeleton takes the same box. */
.chat-list .chat-item {
  padding-left: 22px;
  margin-left: 4px;
}
/* Interval-automation marker on a chat row. Accent while the cadence is live,
   muted when it is paused, so "this chat re-runs itself" reads at a glance
   without competing with the streaming dot next to it. */
.badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 6px;
  margin-left: 6px;
  border-radius: 9px;
  background: var(--accent);
  color: var(--bg);
  font-size: var(--text-xs);
  font-weight: 700;
  line-height: 1;
  text-transform: none;
  letter-spacing: 0;
  vertical-align: middle;
}

/* Chat rows can be dragged onto any project header to move them. The context
   menu remains available for keyboard and touch users. */
.chat-item[draggable="true"] {
  cursor: grab;
}
.chat-item.dragging {
  opacity: 0.4;
  cursor: grabbing;
}

.chat-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* The task mark is a glyph (checkbox); its name lives in title/aria. It never
   shrinks; the title truncates first. */
.chat-task-tag {
  display: inline-flex;
  align-items: center;
  flex: 0 0 auto;
  height: 16px;
  color: var(--fg3);
}

/* Unread is full-strength text plus the row's dot, not bold: bold chat
   titles read as a second level of headings next to the projects. */
.chat-title--unread {
  color: var(--fg);
  font-weight: 500;
}

.workspace-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* One workspace scope for the whole rail. */
.workspace-scope {
  --sidebar-row-margin: 12px;
  position: relative;
  z-index: 40;
  flex: none;
  margin: auto var(--sidebar-row-margin) 12px;
}

.workspace-scope-trigger,
.workspace-scope-option {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  min-height: var(--touch);
  color: var(--fg);
  font: inherit;
  text-align: left;
}

.workspace-scope-trigger {
  min-height: 48px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--bg-elev);
  cursor: pointer;
}

.workspace-scope-trigger:disabled {
  cursor: default;
  opacity: 1;
}

.workspace-scope-trigger:not(:disabled):hover,
.workspace-scope-trigger[aria-expanded="true"] {
  border-color: var(--border-strong);
  background: var(--bg3);
}

/* Workspace identity: a tinted initial tile in the workspace's accent. A
   shape and a letter, so it can never be mistaken for an attention dot. */
.workspace-scope-mark {
  display: grid;
  place-items: center;
  flex: 0 0 22px;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--accent) 18%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 40%, transparent);
  color: var(--accent);
  font-size: var(--text-xs);
  font-weight: 700;
  line-height: 1;
}

/* A workspace's own name, as opposed to the menu's actions. */
.workspace-scope-name--workspace { color: var(--ink-workspace, inherit); }
.workspace-scope-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-sm);
  font-weight: 650;
}

.workspace-scope-trigger > svg {
  flex: none;
  color: var(--fg2);
}

.workspace-scope-menu {
  position: absolute;
  bottom: calc(100% + 4px);
  right: 0;
  left: 0;
  z-index: 50;
  box-sizing: border-box;
  overflow-y: auto;
  padding: var(--space-1);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background: var(--bg2);
  box-shadow: 0 1rem 2.5rem rgb(0 0 0 / 38%);
}

.workspace-scope-option {
  padding: 0 var(--space-2);
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  cursor: pointer;
}

.workspace-scope-option:hover,
.workspace-scope-option:focus-visible,
.workspace-scope-option.active {
  border-color: var(--border);
  background: var(--bg3);
}

.workspace-scope-option.active {
  color: var(--accent);
}
.workspace-scope-divider {
  height: 1px;
  margin: 4px 0;
  background: var(--border);
}
.workspace-scope-link,
.workspace-scope-new {
  color: var(--fg2);
  text-decoration: none;
}
/* Line the text up with the workspace names above (past the 22px tile). */
.workspace-scope-link { padding-left: calc(var(--space-2) + 22px + var(--space-2)); }
.workspace-scope-link:hover,
.workspace-scope-new:hover { color: var(--fg); }
.workspace-scope-mark--new {
  background: transparent;
  box-shadow: inset 0 0 0 1px var(--border-strong);
  color: var(--fg2);
  font-size: var(--text-base);
}

/* Three-dot chat actions. Hidden by default on desktop, fade in on row
   hover or when the menu is open. Always visible on touch devices so
   the entry point is discoverable without hover. */
.chat-actions-btn {
  flex-shrink: 0;
  margin-left: 2px;
  width: var(--touch);
  height: var(--touch);
  padding: 0;
  background: none;
  border: none;
  color: var(--fg2);
  cursor: pointer;
  font-size: calc(14px * var(--font-scale));
  line-height: 1;
  border-radius: 4px;
  opacity: 0;
  transition: opacity 100ms var(--ease), background 100ms var(--ease);
}
.chat-item:hover .chat-actions-btn,
.chat-item.active .chat-actions-btn { opacity: 1; }
.chat-actions-btn:hover {
  color: var(--fg);
  background: var(--bg2);
}
@media (hover: none) {
  .chat-actions-btn { opacity: 0.6; }
}
/* Open beside: a hover action on a fine pointer only (the menu item reaches every
   other pointer). Hidden here; the fine-pointer block below shows it on row hover. */
.chat-beside-btn {
  display: none;
}

/* With a mouse the actions button reserves no width: it overlays the row's
   end while the row is hovered, focused or open, over a fade in the row's own
   fill, so the title gets the full row the rest of the time. Coarse pointers
   keep the reserved 44px slot above, always visible. */
@media (hover: hover) and (pointer: fine) {
  .chat-item {
    position: relative;
    --chat-row-fill: var(--bg2);
  }
  .chat-item:hover:not(.active) {
    --chat-row-fill: color-mix(in srgb, var(--bg3) 75%, var(--bg2));
    background: var(--chat-row-fill);
  }
  .chat-item.active { --chat-row-fill: var(--bg3); }
  .chat-actions-btn {
    position: absolute;
    top: 50%;
    right: 4px;
    width: 42px;
    height: 32px;
    margin: 0;
    padding: 0 0 0 10px;
    transform: translateY(-50%);
    background: linear-gradient(to right, transparent, var(--chat-row-fill) 10px);
    border-radius: 0 4px 4px 0;
    pointer-events: none;
  }
  /* The selected row no longer shows it unasked: that would clip the one
     title the user is most likely to want to read. */
  .chat-item.active .chat-actions-btn { opacity: 0; }
  .chat-item:hover .chat-actions-btn,
  .chat-item:focus-within .chat-actions-btn,
  .chat-item .chat-actions-btn[data-state='open'] {
    opacity: 1;
    pointer-events: auto;
  }
  .chat-actions-btn:hover {
    color: var(--fg);
    background: linear-gradient(to right, transparent, var(--chat-row-fill) 10px);
  }
  .chat-beside-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    position: absolute;
    top: 50%;
    right: 46px;
    width: 32px;
    height: 32px;
    transform: translateY(-50%);
    padding: 0;
    border: none;
    border-radius: 4px;
    background: var(--chat-row-fill);
    color: var(--fg2);
    cursor: pointer;
    opacity: 0;
    pointer-events: none;
    transition: opacity 100ms var(--ease);
  }
  .chat-item:hover .chat-beside-btn,
  .chat-item:focus-within .chat-beside-btn {
    opacity: 1;
    pointer-events: auto;
  }
  .chat-beside-btn:hover {
    color: var(--fg);
  }
  .chat-beside-btn:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  /* The button takes the place of the row's trailing marks while it shows,
     rather than half-covering them; they keep their space so nothing shifts. */
  .chat-item:hover :is(.chat-task-tag, .chat-signals, .remote-chip),
  .chat-item:focus-within :is(.chat-task-tag, .chat-signals, .remote-chip),
  .chat-item:has(.chat-actions-btn[data-state='open']) :is(.chat-task-tag, .chat-signals, .remote-chip) {
    visibility: hidden;
  }
}

/* List actions sit beside the heading and expand to full touch size on coarse pointers. */
.task-sidebar-list :deep(.sidebar-label-row),
.sidebar-label-row {
  display: flex;
  align-items: center;
  gap: 2px;
  margin-top: 4px;
  padding-right: 4px;
}
.task-sidebar-list :deep(.sidebar-label-row .schedule-group-header),
.sidebar-label-row .sidebar-list-label,
.sidebar-label-row .schedule-group-header { flex: 1; min-width: 0; margin: 0; }
.project-list-heading { flex-wrap: wrap; }
.project-list-heading .sidebar-list-label { min-width: max-content; }
.project-list-heading .sidebar-label-icon { flex-shrink: 0; }
/* A ghost action: muted at rest, a fill on hover. Never the accent, which in
   the sidebar marks only the current row and the workspace. */
.task-sidebar-list :deep(.sidebar-label-link),
.sidebar-label-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 28px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--radius-sm);
  background: none;
  color: var(--fg2);
  font: 600 var(--text-xs)/1 var(--font);
  cursor: pointer;
}
.task-sidebar-list :deep(.sidebar-label-link:hover),
.sidebar-label-link:hover { background: var(--bg3); color: var(--fg); }
.sidebar-label-icon {
  width: 28px;
  height: 28px;
  display: inline-grid;
  place-items: center;
  padding: 0;
  border: 0;
  border-radius: var(--radius-sm);
  background: none;
  color: var(--fg3);
  cursor: pointer;
}
.sidebar-label-icon:hover { background: var(--bg3); color: var(--fg); }
.task-sidebar-list :deep(.sidebar-label-link:focus-visible),
.sidebar-label-link:focus-visible,
.sidebar-label-icon:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
@media (pointer: coarse) {
  .task-sidebar-list :deep(.sidebar-label-link),
  .sidebar-label-link { min-height: var(--touch); padding: 0 12px; }
  .sidebar-label-icon { width: var(--touch); height: var(--touch); }
}
.task-sidebar-list :deep(.sidebar-empty-note),
.sidebar-empty-note {
  margin: 0;
  padding: 4px 10px 8px;
  color: var(--fg3);
  font-size: var(--text-sm);
}

/* Completed-projects dialog */
.modal--archive {
  width: min(560px, calc(100vw - 32px));
  max-height: calc(100vh - 48px);
}
.archive-hint {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--fg2);
  line-height: 1.4;
}
.archive-empty {
  padding: 16px 4px;
  color: var(--fg2);
  font-size: var(--text-sm);
  text-align: center;
}
.archive-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: min(65vh, calc(100vh - 220px));
  overflow-y: auto;
}
.archive-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
}
.archive-item:hover { background: var(--bg3); }
.archive-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-sm);
  color: var(--fg);
  border: none;
  background: transparent;
  padding: 0;
  text-align: left;
  font-family: inherit;
}
.archive-name--clickable {
  cursor: pointer;
}
.archive-name--clickable:hover {
  color: var(--accent);
  text-decoration: underline;
}
.archive-name:disabled {
  cursor: default;
  opacity: 1;
}
.archive-restore { flex-shrink: 0; }

/* Modal */
.modal-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0,0,0,0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 200;
}

.modal {
  background: var(--bg2);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 20px;
  width: 320px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.modal h3 {
  font-size: calc(14px * var(--font-scale));
  margin: 0;
}

.modal input {
  width: 100%;
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.modal-actions button {
  padding: 6px 16px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg);
  color: var(--fg);
  cursor: pointer;
  font-family: var(--font);
  font-size: var(--text-base);
}

@media (width < 768px) {
  .sidebar {
    position: fixed;
    top: 0; left: 0;
    /* Track the visible viewport, not bottom: 0 (the full layout viewport):
       the iOS keyboard shrinks --app-h, and the drawer's footer and the rows
       above it must stay reachable rather than sitting behind the keys. */
    height: var(--app-h, 100dvh);
    z-index: 50;
    width: 84vw;
    min-width: 0;
    max-width: 320px;
    box-shadow: 4px 0 24px rgba(0, 0, 0, 0.5);
    transform: translateX(0);
  }
  .sidebar.collapsed,
  .sidebar.sidebar--closing {
    transform: translateX(-100%);
    box-shadow: none;
    pointer-events: none;
  }
  .sidebar.collapsed .sidebar-header,
  .sidebar.collapsed .sidebar-history-rail,
  .sidebar.collapsed .project-list {
    visibility: hidden;
  }
  .add-chat-btn { opacity: 1; }
  .nav-item { min-height: var(--touch); }
  /* No containment on the drawer's header. `container-type: inline-size` makes
     the element its own rasterization root, and here that root sits inside a
     `position: fixed` layer that the transform above keeps composited - the
     combination WebKit rasterizes soft, which is why the nav glyphs came out
     blurry on iPhone while the pills below them stayed sharp. Nothing is lost:
     the query it feeds only decides whether the active item keeps its label,
     and the `max-width: 900px` rule above already drops that label at every
     width this media query covers. The container query stays for the wide
     window where the sidebar is drag-resizable. */
  .sidebar-header { container-type: normal; }
  /* Same failure, second cause. `.touch-hit` opens an isolated stacking context
     with a `z-index: -1` pill behind it, and inside the drawer's composited
     layer WebKit renders each of those isolated subtrees into its own offscreen
     buffer - at 1x, not the device's 3x. The header's border and background are
     painted straight into the layer and stay crisp, which is why the blur ends
     exactly at the header's box while the workspace pills right below it (no
     isolation) are sharp. Dropping the isolation costs nothing here: the header
     declares no background of its own, so the pill still lands above the
     sidebar's background and below the glyphs. */
  .sidebar-header .touch-hit { isolation: auto; }
}

.schedules-list {
  display: flex;
  flex-direction: column;
  padding: 8px 8px 12px;
  gap: 12px;
}

/* Automations' three pages: the primary nav's rows, one level down. */
.automations-subnav {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

/* Grouped schedule sections: a sentence-case label over the sidebar's chat
   rows (SidebarRow) - title on the left, the muted time or cadence on the right. */
.task-sidebar-list :deep(.schedule-group),
.schedule-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex-shrink: 0;
}
.task-sidebar-list :deep(.schedule-group-header),
.schedule-group-header {
  margin: 4px 0 0;
  padding: 6px 10px 5px;
  color: var(--fg3);
  font: 600 var(--text-xs)/1.2 var(--font);
}
.task-sidebar-list :deep(.schedule-group-items),
.schedule-group-items {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.task-sidebar-list :deep(.schedule-mark),
.schedule-mark {
  display: inline-flex;
  flex-shrink: 0;
}

/* Memory sub-page navigation */
.memory-nav-list {
  display: flex;
  flex-direction: column;
  padding: 4px 12px 12px;
  gap: 2px;
}
.memory-nav-list .sidebar-list-label {
  margin: 0;
}
/* Memory's sections: Settings' rows (SidebarRow) with a count at the row's end.
   The fill alone marks the open section, as for chats. */
.memory-nav-list .sidebar-list-label { margin-top: 8px; }
.memory-nav-list .sidebar-list-label:first-child { margin-top: 0; }
.memory-nav-help { margin-top: 8px; }
.memory-nav-count { flex: none; padding-right: 6px; color: var(--fg3); font-size: var(--text-xs); font-variant-numeric: tabular-nums; }

/* Memory Map sidebar (search, categories) */
.mm-sidebar-scroll {
  padding: var(--space-3);
}
/* Same register as the chat rail's "Projects" label: 11px sans, sentence
   case. The old uppercase tracked labels read as a second kind of heading. */
.mm-sidebar-scroll h3 {
  font: 600 var(--text-xs)/1.2 var(--font);
  color: var(--fg3);
  margin: var(--space-4) 0 var(--space-1);
  padding: 0 8px;
}
.mm-sidebar-scroll h3:first-child { margin-top: 0; }
/* A heading inside this row (e.g. "Categories" + reset) is a flex item, so
   its own margin-top shifts it within the row instead of gapping the row
   from whatever precedes it. Move that spacing onto the row itself and
   zero the heading's own margin so the two elements share one baseline. */
.mm-row-between {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  margin-top: var(--space-4);
  margin-bottom: var(--space-2);
}
.mm-row-between h3 { margin: 0; }
.mm-row-between { padding-right: 8px; }
.mm-row-between:first-child { margin-top: 0; }
.mm-row-links { display: inline-flex; align-items: baseline; gap: var(--space-3); }
.mm-link { background: none; border: none; color: var(--accent); font-size: var(--text-xs); cursor: pointer; padding: 0; }
.mm-link:hover { text-decoration: underline; text-underline-offset: 3px; }

.mm-search { margin-top: var(--space-3); }
.mm-sidebar-skeleton { margin-top: var(--space-3); }
.mm-search input { width: 100%; font-size: var(--text-sm); }

.mm-chip-row { display: flex; flex-direction: column; gap: 2px; }
.mm-chip {
  display: flex; align-items: center; gap: 8px; min-height: 36px; padding: 0 8px; border-radius: 7px;
  cursor: pointer; font-size: var(--text-sm); color: var(--fg2);
}
.mm-chip:hover { background: var(--bg-elev); color: var(--fg); }
.mm-chip.off { opacity: 0.35; }
.mm-chip .dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }
.mm-chip .cnt { margin-left: auto; color: var(--fg3); font-variant-numeric: tabular-nums; }
.mm-chip .only {
  display: none; margin-left: auto; background: none; border: none; color: var(--accent);
  font-size: var(--text-xs); padding: 1px 4px; border-radius: 4px; cursor: pointer;
}
.mm-chip:hover .cnt { display: none; }
.mm-chip:hover .only { display: inline; }

@media (pointer: coarse) {
  .mm-chip { min-height: var(--touch); }
}
</style>

<!-- Non-scoped: teleported context menus live outside this component's DOM -->
<style>
.context-menu-overlay {
  position: fixed;
  inset: 0;
  z-index: 200;
}

/* In flow inside Reka's positioned wrapper: a fixed menu leaves the wrapper
   0px tall, so collision detection never flips or shifts it and the menu
   runs off the bottom of the window. Reka copies the z-index to the wrapper. */
.context-menu {
  min-width: 150px;
  max-width: min(280px, calc(100vw - 16px));
  max-height: calc(100dvh - 16px);
  overflow-y: auto;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  z-index: 201;
  padding: 4px 0;
  box-shadow: 0 4px 12px rgba(0,0,0,0.3);
  outline: none;
}

.context-menu button {
  display: block;
  width: 100%;
  min-height: var(--touch);
  text-align: left;
  padding: 6px 16px;
  border: none;
  background: none;
  color: var(--fg);
  cursor: pointer;
  font-family: var(--font);
  font-size: var(--text-base);
}

.context-menu button:hover,
.context-menu button:focus-visible,
.context-menu [data-highlighted] {
  background: var(--bg3);
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

.context-menu-label {
  padding: 6px 16px 4px;
  font-size: var(--text-xs);
  color: var(--fg2);
  text-transform: uppercase;
  letter-spacing: 0.4px;
}

.context-menu-back {
  border-top: 1px solid var(--border) !important;
  margin-top: 4px;
  color: var(--fg2) !important;
  font-size: var(--text-sm) !important;
}
</style>

<!-- The shared naming placeholder: the same bar the chat header shows while
     the engine names a chat. -->
<style scoped src="./titleShimmer.css"></style>
