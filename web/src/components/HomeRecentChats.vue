<template>
  <div v-if="!store.bootstrapped && store.projects.length === 0" class="home-recent home-recent--loading">
    <div class="home-lanes">
      <!-- The rows' own shape: the tier label, then ListRow's title over a
           sub-line with the time at the end, so the first chats land in the
           same boxes. -->
      <SkeletonLoader :label="t('Loading chats')" variant="custom">
        <section class="home-lane">
          <div class="home-lane-body">
            <div class="home-tier-label">
              <span class="sk-line sk-line--sub" style="width: 64px"></span>
              <span class="home-list-search sk-line" style="width: 16px; height: 16px"></span>
            </div>
            <ListRow
              v-for="n in 3"
              :key="n"
              class="home-chat-item"
              disabled
              data-sk-chat-row
            >
              <template #heading><span class="list-row-title"><span class="sk-line" style="width: 48%"></span></span></template>
              <template #sub><span class="sk-line sk-line--sub" style="width: 62%"></span></template>
              <template #end><span class="sk-line sk-line--sub" style="width: 42px"></span></template>
            </ListRow>
          </div>
        </section>
      </SkeletonLoader>
    </div>
  </div>
  <div v-else-if="hasHomeActivity || $slots.default" class="home-recent">
    <!-- No visible heading: the composer above and the tier labels say what the
         list is. The heading stays for screen readers' page outline. -->
    <h2 class="sr-only">{{ t('Your chats') }}</h2>
    <div ref="lanesEl" class="home-lanes">
      <section
        v-for="lane in lanes"
        :key="lane.key"
        :ref="(element) => setLaneRef(lane.key, element as HTMLElement | null)"
        class="home-lane"
        :data-lane-key="lane.key"
      >
        <!-- The selected workspace's lane needs no header: the sidebar's
             workspace scope already names it, the composer above starts new
             work, and the tier labels carry the counts. Its status sentence
             stays for screen readers. Rescue lanes keep a visible header,
             because their workspace name is the only thing that says why
             they are here. -->
        <header
          class="home-lane-header"
          :class="{ 'home-lane-header--quiet': isActiveLane(lane) }"
          :data-workspace-color="lane.color"
        >
          <div class="home-lane-topline">
            <div class="home-lane-heading">
              <template v-if="!isActiveLane(lane)">
                <span class="home-lane-shortcut">{{ lane.shortcut }}</span>
                <span class="home-lane-name">{{ lane.label || t('unassigned') }}</span>
              </template>
              <span class="home-lane-status-text" aria-live="polite">{{ laneStatusText(lane) }}</span>
            </div>
            <button
              v-if="!isActiveLane(lane) && lane.newAction && lane.workspace"
              type="button"
              class="home-lane-new"
              :class="{ 'home-lane-new--creating': lane.newAction.isCreating }"
              :data-workspace-color="lane.color"
              :disabled="lane.newAction.isCreating"
              :aria-label="t('Choose a project for a new chat in {workspace}').replace('{workspace}', () => lane.label || t('workspace'))"
              aria-haspopup="dialog"
              @click="emit('choose-new-chat', lane.workspace)"
            ><span v-if="lane.newAction.isCreating" class="home-lane-new-spinner" aria-hidden="true" /><span>{{ lane.newAction.isCreating ? t('Creating…') : t('+ new') }}</span></button>
          </div>
        </header>

        <div class="home-lane-body">
          <div v-if="!laneHasChats(lane) && !$slots.default" class="home-lane-empty">{{ t('// no active chats') }}</div>

          <template v-for="entry in tierEntries(lane)" :key="entry.key">
            <slot v-if="entry.key === 'working' && isActiveLane(lane)" />
            <ArchiveSuggestion v-if="entry.key === 'quiet' && isActiveLane(lane) && entry.chats.some(chat => chat.archive_eligible)"
              :key="lane.key" :chats="entry.chats" />
            <EmptyChatSuggestion v-if="entry.key === 'quiet' && isActiveLane(lane) && entry.chats.some(mayBeEmpty)"
              :key="`empty:${lane.key}`" :chats="entry.chats" />
            <div
              v-if="entry.chats.length"
              class="home-tier"
              :class="`home-tier--${entry.key}`"
            >
              <div class="home-tier-label">
                <span>{{ entry.label }}</span>
                <button v-if="entry.key === 'quiet' && isActiveLane(lane) && entry.chats.length > RECENT_LIMIT"
                  class="recent-toggle" :aria-expanded="showAll" @click="showAll = !showAll">
                  {{ showAll ? t('Show less') : t('Show more') }}
                </button>
                <ListSearch v-if="entry.key === searchTier && isActiveLane(lane)" class="home-list-search" scope="chats" />
              </div>
              <HomeStalledChats v-if="entry.key === 'needsYou' && isActiveLane(lane) && entry.chats.some(chat => store.chatStalled(chat.chat_id))" :chats="entry.chats" />
              <div v-for="chat in entry.key === 'quiet' && isActiveLane(lane) && !showAll
                ? entry.chats.slice(0, RECENT_LIMIT) : entry.chats" :key="chat.chat_id" class="chat-line">
                <HomeChatActions :chat="chat" :working="store.chatIsRunning(chat.chat_id)" @act="runRowAction">
                  <ListRow
                    class="home-chat-item"
                    :class="[`home-chat-item--${entry.key}`, { remote: chat.local === false }]"
                    :data-workspace-color="colorOf(chat)"
                    :disabled="chat.local === false"
                    :title="homeRowTitle(chat)"
                    @click="chat.local !== false && store.switchChat(chat.chat_id)"
                  >
                    <template #start>
                      <svg v-if="terminalReview(chat)" class="home-terminal-icon" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <rect x="2" y="3" width="20" height="18" rx="4" /><path d="m6 8 4 4-4 4m7 0h4" />
                      </svg>
                    </template>
                    <template #heading>
                      <span
                        v-if="chat.title_status === 'pending'"
                        class="title-shimmer"
                        aria-hidden="true"
                        :title="t('Naming conversation')"
                      />
                      <span
                        v-else
                        class="list-row-title home-chat-title"
                        :class="{ 'home-chat-title--unread': store.chatUnread(chat.chat_id) > 0 }"
                      >{{ chat.title }}</span>
                      <!-- A bare span is role=generic, which cannot be named: the
                           bar is hidden from assistive tech and the name travels
                           as text beside it. -->
                      <span v-if="chat.title_status === 'pending'" class="sr-only">{{ t('Naming conversation') }}</span>
                      <span
                        v-if="taskSignals.isTaskChat(chat)"
                        class="home-chat-task"
                        :title="taskBadgeTitle(chat)"
                      ><TaskGlyph /></span>
                      <!-- A plain span cannot be named, so the relation also reads
                           as text: in the row title for a pointer, and here for AT. -->
                      <span v-if="taskSignals.isTaskChat(chat)" class="sr-only">, {{ taskBadgeTitle(chat) }}</span>
                    </template>
                    <template #hint>
                      <span v-if="terminalReview(chat)" class="home-terminal-hint">{{ t('Review the command in the terminal, then press Enter to run it.') }}</span>
                    </template>
                    <!-- Project plus a status phrase read from the same signals
                         that sorted the row into its tier, so the sub-line can
                         never claim more than the tier heading above it. -->
                    <template #sub>
                      <!-- One group, so the status's separator still follows its
                           sibling. Code mode is the project's: the glyph follows
                           the project name, and the repository is named in text
                           for AT. -->
                      <span v-if="store.projectFor(chat.chat_id)?.name" class="home-chat-project-group">
                        <span class="home-chat-project">{{ store.projectFor(chat.chat_id)?.name }}</span>
                        <template v-if="inCodeMode(store.projectFor(chat.chat_id)?.repo)">
                          <CodeMark :repo="store.projectFor(chat.chat_id)?.repo" />
                          <span class="sr-only">, {{ projectCodeTitle(store.projectFor(chat.chat_id)!.repo!) }}</span>
                        </template>
                      </span>
                      <span v-if="entry.key !== 'quiet' || taskSignals.isTaskChat(chat) || !store.chatLastSnippet(chat.chat_id)"
                        class="home-chat-status">{{ statusPhrase(entry.key, chat) }}</span>
                      <span v-if="terminalReview(chat)" class="home-chat-time">{{ relativeActivity(chat) }}</span>
                      <span v-if="chat.local === false" class="remote-chip">{{ t('remote') }}</span>
                    </template>
                    <template #detail>
                      <span v-if="rowReview(chat) && !terminalReview(chat)" class="home-command-review">
                        {{ rowReview(chat) }}<span aria-hidden="true">&nbsp;→</span>
                      </span>
                      <span v-if="entry.key === 'needsYou' && store.chatPendingQuestion(chat.chat_id)" class="home-chat-question">
                        {{ store.chatPendingQuestion(chat.chat_id) }}
                      </span>
                      <span v-if="entry.key === 'needsYou' && store.chatNeedsManualRetry(chat)" class="home-chat-question">
                        <template v-if="chat.last_error">{{ chat.last_error }} · </template>{{ t('Review') }}
                      </span>
                      <span v-if="(entry.key === 'unread' || entry.key === 'quiet') && store.chatLastSnippet(chat.chat_id)" class="home-chat-snippet">
                        {{ store.chatLastSnippet(chat.chat_id) }}
                      </span>
                    </template>
                    <template #end>
                      <ChatSignals
                        :chat-id="chat.chat_id"
                        density="row"
                        :hue="colorOf(chat)"
                      />
                      <span v-if="terminalReview(chat)" class="home-terminal-open">
                        <span>{{ t('Open chat') }}</span>
                        <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m7 4 6 6-6 6" /></svg>
                      </span>
                      <span v-else class="list-row-when home-chat-time">{{ relativeActivity(chat) }}</span>
                    </template>
                  </ListRow>
                </HomeChatActions>
                <div v-if="entry.key === 'needsYou' && isActiveLane(lane) && chat.local !== false && !rowReview(chat)"
                  class="home-answer" @vue:before-unmount="rowReview(chat) && returnAnswerFocus($event)">
                  <HomeAnswer :chat-id="chat.chat_id" />
                </div>
              </div>
            </div>

          </template>

          <!-- Only passes that need the owner have an individual row. -->
          <div v-if="lane.insights.length" class="home-insights">
            <div class="home-tier-label"><span>{{ t('memory insights') }}</span></div>
            <div
              v-for="insight in lane.insights"
              :key="`insight-${insight.sourceChatId}`"
              class="home-insight-row"
              :data-workspace-color="insightColor(insight)"
            >
              <ListRow
                class="home-chat-item home-chat-item--insight"
                :class="`home-chat-item--insight-${insight.phase}`"
                :title="t('Open the memory insight for {title}').replace('{title}', () => insight.title)"
                @click="store.switchChat(insight.passChatId)"
              >
                <template #heading><span class="list-row-title home-chat-title">{{ insight.title }}</span></template>
                <!-- The one question the pass is blocked on, when it is blocked
                     on one. The row's label says it needs you; this says what
                     you are being asked. -->
                <template #detail>
                  <span v-if="insight.question" class="home-chat-question">
                    {{ insight.question }}
                  </span>
                </template>
                <template #end>
                  <span class="home-chat-insight-end">
                    <span class="home-chat-tidy-note">
                      {{ t(insight.label) }}
                    </span>
                    <span class="list-row-when home-chat-time">{{ formatRelative(insight.timestamp) }}</span>
                  </span>
                </template>
              </ListRow>
            </div>
          </div>
        </div>
      </section>
      <slot v-if="!lanes.some(isActiveLane)" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { formatLocale, t } from '@/i18n'
import { computed, defineAsyncComponent, nextTick, ref, watch, type VNode } from 'vue'
import { DEFAULT_CHAT_TITLE, useProjectStore } from '../stores/projects'
import type { ChatInfo, ProjectInfo } from '../lib/types'
import { isCareChat } from '../lib/automationWorkspace'
import { SYSTEM_SETTING_TITLES } from '../lib/chatActions'
import { chatActivityTimestamp, groupHomeTiers, hasAutomaticRetry, type HomeTierKey, type HomeTiers } from '../lib/homeLanes'
import type { MemoryInsight } from '../lib/memoryInsights'
import { formatRelative } from '../lib/relativeTime'
import { runningShellsLabel } from '../lib/runningShellsLabel'
import { formatTime } from '../lib/time'
import { classifyError, hasRetryError } from '../lib/errorAttribution'
import { DEFAULT_WORKSPACE_COLOR, colorForWorkspace, type WorkspaceColorId } from '../lib/workspaceColors'
import { useTaskSignalsStore } from '../stores/taskSignals'
import { inCodeMode, projectCodeTitle } from '../lib/repo'
import CodeMark from './CodeMark.vue'
import ChatSignals from './ChatSignals.vue'
import HomeChatActions from './HomeChatActions.vue'
import ListRow from './ListRow.vue'
import ListSearch from './ListSearch.vue'
import SkeletonLoader from './SkeletonLoader.vue'
import { roamFocus } from '../lib/listRoaming'
import TaskGlyph from './TaskGlyph.vue'
const ArchiveSuggestion = defineAsyncComponent(() => import('./ArchiveSuggestion.vue'))

type NewWorkspaceChatAction = { workspace: string; projectId: string; isCreating: boolean }
const HomeStalledChats = defineAsyncComponent(() => import('./HomeStalledChats.vue'))
const HomeAnswer = defineAsyncComponent(() => import('./HomeAnswer.vue'))
const EmptyChatSuggestion = defineAsyncComponent(() => import('./EmptyChatSuggestion.vue'))
// Only gate the download here. The suggestion rechecks eligibility before deleting.
const mayBeEmpty = (chat: ChatInfo) => chat.user_turn_count === 0 && chat.title === DEFAULT_CHAT_TITLE
const props = defineProps<{ pinned?: string[] }>()

const emit = defineEmits<{
  'choose-new-chat': [workspace: string]
}>()

const store = useProjectStore()
const RECENT_LIMIT = 3
const showAll = ref(false)
watch(() => store.activeWorkspace, () => { showAll.value = false })
const taskSignals = useTaskSignalsStore()
// The Workspace care run's chat has its own entry (Memory > Workspace care and
// Home's care signal), so it is not a Home chat. The one exception is a run
// that needs the person (a permission or question card, a failed turn): Home
// never hides those, and the care signal carries only the report's findings.
const homeChats = computed<ChatInfo[]>(() => store.activeChatsAll.filter(
  chat => !isCareChat(chat) || store.chatNeedsYou(chat.chat_id),
))
const blockingInsights = computed(() => store.memoryInsightRows.filter(row => row.blocking))
const hasHomeActivity = computed(() => (
  homeChats.value.length > 0 || blockingInsights.value.length > 0
))
const lanesEl = ref<HTMLElement | null>(null)
const laneElements = ref<Record<string, HTMLElement>>({})

interface HomeLane {
  key: string
  workspace: string | null
  label: string
  shortcut: number | string
  color: WorkspaceColorId
  chats: ChatInfo[]
  newAction: NewWorkspaceChatAction | null
  projects: ProjectInfo[]
  tiers: HomeTiers
  insights: MemoryInsight[]
}

// Grouped once per recompute rather than re-scanning the full list inside
// makeLane for every lane — this component re-renders on every streaming tick,
// so that was an O(workspaces × rows) rescan. Partitioning a pre-sorted list
// preserves order, so no re-sort is needed per workspace.
//
// A row is filed under the workspace of its pass when it has one, falling back
// to the source conversation: a pass can outlive the chat it was spawned for
// (the source is archived and may be deleted), and a pass always runs in the
// Memory project of the workspace that conversation belonged to.
function groupInsightsByWorkspace(rows: MemoryInsight[]): Map<string, MemoryInsight[]> {
  const map = new Map<string, MemoryInsight[]>()
  for (const row of rows) {
    const chatId = row.passChatId || row.sourceChatId
    const workspace = store.projectFor(chatId)?.workspace
    if (!workspace) continue
    const bucket = map.get(workspace)
    if (bucket) bucket.push(row)
    else map.set(workspace, [row])
  }
  return map
}

const insightsByWorkspace = computed(() => groupInsightsByWorkspace(blockingInsights.value))

// Home is scoped to the selected workspace: switching workspaces swaps this
// lane's content instead of revealing another column. Chats belonging to other
// registered workspaces stay off the screen entirely — they are one toggle
// press away — while the rescue lanes below keep nothing vanishing until a
// reload heals the registry.
const lanes = computed<HomeLane[]>(() => {
  const grouped = new Map<string, ChatInfo[]>()
  const unknown: ChatInfo[] = []
  for (const chat of homeChats.value) {
    const workspace = store.projectFor(chat.chat_id)?.workspace
    if (!workspace) {
      unknown.push(chat)
      continue
    }
    grouped.set(workspace, [...(grouped.get(workspace) || []), chat])
  }

  const knownNames = new Set(store.workspaceOptions.map(workspace => workspace.name))
  const active = store.workspaceOptions.find(workspace => workspace.name === store.activeWorkspace)
  const result: HomeLane[] = []

  if (active) {
    const chats = grouped.get(active.name) || []
    grouped.delete(active.name)
    knownNames.delete(active.name)
    // The key badge keeps the workspace's position among every registered
    // workspace so it still matches the sidebar toggle's shortcuts.
    const shortcutIndex = store.workspaceOptions.findIndex(w => w.name === active.name) + 1
    result.push(makeLane(
      active.name,
      workspaceLabel(active.name),
      shortcutIndex >= 1 && shortcutIndex <= 9 ? shortcutIndex : '—',
      colorForWorkspace(active),
      chats,
    ))
  }

  // Anything left in `grouped` belongs to a project whose workspace is no
  // longer in workspaceOptions — renaming or deleting a workspace refreshes
  // workspaces.value but leaves projects.value[].workspace on the old name.
  // Registered-but-inactive names are dropped here on purpose: their lanes
  // come back when the user switches to them. Only unregistered names get a
  // rescue lane, because no toggle position can ever reach those chats and,
  // without this sweep, they would vanish from home until a reload.
  for (const [workspace, chats] of grouped) {
    if (!chats.length || knownNames.has(workspace)) continue
    result.push(makeLane(workspace, workspaceLabel(workspace), '—', DEFAULT_WORKSPACE_COLOR, chats))
  }

  if (unknown.length) {
    result.push(makeLane('unknown', '', '—', DEFAULT_WORKSPACE_COLOR, unknown, null))
  }
  return result
})

const searchTier = computed(() => {
  const lane = lanes.value.find(isActiveLane)
  return lane && tierEntries(lane).find(entry => entry.chats.length)?.key
})

function makeLane(
  key: string,
  label: string,
  shortcut: number | string,
  color: WorkspaceColorId,
  chats: ChatInfo[],
  workspace: string | null = key,
): HomeLane {
  return {
    key,
    workspace,
    label,
    shortcut,
    color,
    chats,
    // Derived once per lanes recompute rather than per template read. The
    // header asks for both several times (the button, its disabled state, the
    // caret's existence, the menu's v-for), and this component re-renders on
    // every streaming tick, so leaving them as template calls meant a find and
    // a sort per lane per tick for data that only moves when projects do.
    newAction: newActionFor(workspace),
    projects: projectsFor(workspace),
    tiers: groupHomeTiers(
      chats,
      chatId => store.chatNeedsYou(chatId),
      // A chat whose background shells still run after its turn is alive: Working, not Earlier.
      chatId => store.chatIsRunning(chatId),
      chatId => store.chatUnread(chatId) > 0,
    ),
    insights: (workspace && workspace !== 'unknown' && insightsByWorkspace.value.get(workspace)) || [],
  }
}

function workspaceLabel(name: string): string {
  return name
    .split(/[-_\s]+/)
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
}

function colorOf(chat: ChatInfo): WorkspaceColorId {
  const workspace = store.projectFor(chat.chat_id)?.workspace
  return colorForWorkspace(store.workspaceOptions.find(item => item.name === workspace))
}

function insightWorkspace(insight: MemoryInsight): string | undefined {
  return store.projectFor(insight.passChatId || insight.sourceChatId)?.workspace
}

function insightColor(insight: MemoryInsight): WorkspaceColorId {
  return colorForWorkspace(
    store.workspaceOptions.find(item => item.name === insightWorkspace(insight)),
  )
}

function isActiveLane(lane: HomeLane): boolean {
  return lane.workspace === store.activeWorkspace
}

function laneHasChats(lane: HomeLane): boolean {
  return lane.chats.length > 0
}

// Derived from the same chat set as the rows beneath it, so the header can
// never claim a chat needs you with no row to answer.
function laneNeedsCount(lane: HomeLane): number {
  return lane.tiers.needsYou.length
}

function laneWorkingCount(lane: HomeLane): number {
  return lane.tiers.working.length
}

function laneUnreadCount(lane: HomeLane): number {
  return lane.tiers.unread.length
}

// The glanceable sentence on the workspace line, in plain status grammar.
// Counts come from the same tiers and rows as the content below, so it can
// never disagree with what is rendered.
function laneStatusText(lane: HomeLane): string {
  // Both actionable tiers, as the glanceable sentence has always counted
  // them: an unread reply wants the user even though it is not blocking the
  // agent on a direct answer, and counting only `needsYou` told a reader with
  // unread replies waiting that "nothing needs your attention". The tiers are
  // mutually exclusive, so adding them cannot double-count a chat.
  const needs = laneNeedsCount(lane) + laneUnreadCount(lane) + lane.insights.length
  const sentences: string[] = []
  sentences.push(needs
    ? needs === 1 ? t('1 chat needs your attention') : t('{n} chats need your attention').replace('{n}', String(needs))
    : t('nothing needs your attention'))
  const working = laneWorkingCount(lane)
  sentences.push(working
    ? working === 1 ? t('1 agent still working') : t('{n} agents still working').replace('{n}', String(working))
    : t('no agents working'))
  return sentences.join('. ') + '.'
}

function newActionFor(workspace: string | null): NewWorkspaceChatAction | null {
  if (!workspace || workspace === 'unknown') return null
  const projectId = store.projects.find(
    project => project.name === 'General' && project.workspace === workspace,
  )?.project_id || ''
  if (!projectId) return null
  return { workspace, projectId, isCreating: Boolean(store.creatingChatProjectIds[projectId]) }
}

// Projects a new chat can be started in, in the sidebar's own order but with
// General hoisted: it is what plain "+ new" creates in, so it belongs first.
function projectsFor(workspace: string | null): ProjectInfo[] {
  if (!workspace || workspace === 'unknown') return []
  return store.projects
    .filter(project => project.workspace === workspace)
    .sort((a, b) => {
      if (a.name === 'General' && b.name !== 'General') return -1
      if (b.name === 'General' && a.name !== 'General') return 1
      return a.order - b.order || a.name.localeCompare(b.name)
    })
}

function tierEntries(lane: HomeLane): Array<{ key: HomeTierKey; label: string; chats: ChatInfo[] }> {
  const entries: Array<{ key: HomeTierKey; label: string; chats: ChatInfo[] }> = [
    { key: 'needsYou', label: t('needs you'), chats: lane.tiers.needsYou },
    { key: 'unread', label: t('unread'), chats: lane.tiers.unread },
    { key: 'working', label: t('working'), chats: lane.tiers.working },
    { key: 'retry', label: t('waiting to retry'), chats: lane.tiers.retry },
    { key: 'quiet', label: t('Recent chats'), chats: [...lane.tiers.quiet, ...lane.tiers.older] },
  ]
  if (isActiveLane(lane) && props.pinned?.length) {
    const pins = new Set(props.pinned)
    for (const entry of entries) {
      if (entry.key === 'quiet') entry.chats = entry.chats.filter(chat => !pins.has(chat.chat_id))
    }
  }
  return entries
}

// The sub-line's status phrase. The tier was derived from the store's
// needs-input / working / unread signals, so it restates that fact in words.
function tierPhrase(tier: HomeTierKey): string {
  if (tier === 'needsYou') return t('waiting for you')
  if (tier === 'working') return t('agent is working')
  if (tier === 'unread') return t('new reply')
  return t('no new activity')
}

// A delegated chat's sub-line names where its task stands, in the board's
// own words, rather than the generic tier phrase. Its tier is unchanged:
// the phrase says why the row sits where it does, never more.
function statusPhrase(tier: HomeTierKey, chat: ChatInfo): string {
  // A live question or permission card is what files the row under Needs you,
  // whatever the attempt says (a running turn that raised an approval card).
  if (tier === 'needsYou' && store.chatNeedsInput(chat.chat_id)) return tierPhrase(tier)
  if (tier === 'needsYou' && store.chatNeedsManualRetry(chat)) {
    if (chat.retry?.status === 'pending' && chat.retry.manual_only) return t('draft waiting for retry')
    return `${t(classifyError(chat.last_error || '').label).toLocaleLowerCase(formatLocale.value)} · ${t('switch model or retry')}`
  }
  if (tier === 'retry') {
    const at = formatTime(chat.retry?.next_at || '')
    const status = at ? t('automatic retry at {time}').replace('{time}', at) : t('automatic retry scheduled')
    const error = chat.last_error || chat.retry?.last_error || ''
    return hasRetryError(error) ? `${status} · ${t(classifyError(error).label).toLocaleLowerCase(formatLocale.value)}` : status
  }
  if (tier === 'working' && hasAutomaticRetry(chat)) {
    const at = formatTime(chat.retry?.next_at || '')
    const retry = at ? t('retry scheduled for {time}').replace('{time}', at) : t('retry scheduled')
    return `${workingPhrase(chat)} · ${retry}`
  }
  const task = taskSignals.taskForChat(chat)
  // A chat from an earlier attempt does not speak for the newer one.
  if (task && taskSignals.chatHoldsTask(chat, task)) {
    if (taskSignals.isWaitingOnUser(task)) {
      if (task.attempt_outcome === 'needs_input') return t('needs input')
      if (task.attempt_outcome === 'blocked') return t('blocked')
      return t('waiting on you')
    }
    if (taskSignals.isAwaitingReview(task)) return t('ready for review')
    if (tier === 'working' || task.attempt_state === 'running') return t('working')
  }
  if (tier === 'needsYou' && store.chatStalled(chat.chat_id)) return t('not responding since {time}').replace('{time}', formatTime(store.chatStalled(chat.chat_id)!.since))
  if (tier === 'needsYou' && rowReview(chat)) return ''
  return tier === 'working' ? workingPhrase(chat) : tierPhrase(tier)
}

function workingPhrase(chat: ChatInfo): string {
  if (!store.chatIsWorking(chat.chat_id)) {
    const agents = store.chatRunningAgents(chat.chat_id)
    if (agents > 0) return agents === 1 ? t('1 subagent running') : t('{n} subagents running').replace('{n}', String(agents))
    if (store.chatReplyPending(chat.chat_id)) return tierPhrase('working')
    const shells = store.chatRunningShells(chat.chat_id)
    if (shells > 0) return runningShellsLabel(shells)
  }
  return tierPhrase('working')
}

function relativeActivity(chat: ChatInfo): string {
  return formatRelative(chatActivityTimestamp(chat))
}

/**
 * Which relation the task badge stands for: the board task is delegated to
 * this chat, or the chat is only linked to it. The word on the badge stays
 * `task`; the qualifier is in the tooltip and the accessible name, so a linked
 * chat never claims to be the task's attempt.
 */
function taskBadgeTitle(chat: ChatInfo): string {
  return taskSignals.isDelegatedChat(chat) ? t('Delegated board task') : t('Linked to a board task')
}

// A sole suggestion is already revealed by the chat's NeedsYouStack on open.
// Keep HomeAnswer and the status for mixed requests.
function terminalReview(chat: ChatInfo): boolean {
  return store.chatActions[chat.chat_id]?.[0]?.state === 'working' && !!rowReview(chat)
}

function rowReview(chat: ChatInfo): string {
  const actions = store.chatActions[chat.chat_id]
  if (chat.local === false || actions?.length !== 1
    || store.chatNeedsInput(chat.chat_id) || store.chatNeedsManualRetry(chat)) return ''
  const [action] = actions
  if (action.kind === 'command' && action.state === 'working') return t('Open chat')
  if (action.state !== 'open') return ''
  if (action.kind === 'command') return t('Review command')
  if (action.kind !== 'system_setting') return ''
  const setting = SYSTEM_SETTING_TITLES[action.params.setting ?? '']
  return typeof setting === 'string' ? t('Review {setting}').replace('{setting}', t(setting)) : t('Review')
}

// Check ownership immediately before removal, while the focused control still
// exists. A later tick could steal focus from another row or the composer.
function returnAnswerFocus({ el }: VNode) {
  if (el instanceof HTMLElement && el.contains(document.activeElement)) {
    el.parentElement?.querySelector<HTMLElement>('.home-chat-item')?.focus()
  }
}

function homeRowTitle(chat: ChatInfo): string {
  if (chat.local === false) return t('This chat lives on another instance')
  return taskSignals.isTaskChat(chat) ? `${chat.title}\n${taskBadgeTitle(chat)}` : chat.title
}

function setLaneRef(key: string, element: HTMLElement | null) {
  if (element) laneElements.value[key] = element
  else delete laneElements.value[key]
}

function focusableLanes(): HTMLElement[][] {
  const container = lanesEl.value
  if (!container) return []
  // Every lane renders in full at every width now, so there is one selector.
  return Array.from(container.querySelectorAll<HTMLElement>('.home-lane')).map(lane =>
    Array.from(lane.querySelectorAll<HTMLElement>('.home-chat-item:not([disabled])')),
  )
}

// ChatLayout owns the global keydown; the roaming itself is the shared helper
// (lib/listRoaming.ts) the Automations overview uses. The model is 2-D, with
// axes that follow the rendered lane layout: the selected workspace's lane
// first, then any rescue lanes (stale or unknown workspaces) stacked beneath
// it. Stacked, Up/Down move between lanes and Left/Right within one; side by
// side it is the reverse. With a single lane every arrow stays in that lane or
// is consumed at its edge.
function onArrow(key: string): boolean {
  const model = focusableLanes()
  // Focus is somewhere the grid does not model: a lane header control ("+ new"),
  // the sidebar, or the body after a click on empty space or a return from a
  // chat. Anchor to the lane the user is actually looking at — the lane holding
  // that focus, or the active workspace's lane — instead of whichever lane
  // comes first in DOM order.
  // From a row's quick actions, arrows move on from that row.
  const active = document.activeElement?.closest('.home-chat-row')?.querySelector('.home-chat-item') ?? document.activeElement
  return roamFocus(model, key, laneAxis() === 'vertical' ? 'rows' : 'columns', () => ({ group: anchorLaneIndex(model), item: -1 }), active)
}

// Marking read, marking unread and archiving all take the row out of its place.
// From the keyboard, hand focus to the next row so a list can be worked through.
async function runRowAction(host: HTMLElement | null, run: () => Promise<unknown>): Promise<void> {
  if (!host) {
    await run()
    return
  }
  const row = host.querySelector<HTMLElement>('.home-chat-item')
  const rows = focusableLanes().flat()
  const at = row ? rows.indexOf(row) : -1
  const neighbours = at >= 0 ? [...rows.slice(at + 1), ...rows.slice(0, at).reverse()] : []
  await run()
  await nextTick()
  if (row?.isConnected || (document.activeElement && document.activeElement !== document.body)) return
  neighbours.find(item => item.isConnected)?.focus()
}

// The grid is a single column now, but rescue lanes (stale or unknown
// workspaces) still stack beneath the selected workspace's lane, so the axis
// question survives: read the first rendered lane transition instead of
// assuming. In jsdom the boxes have no geometry, so the historical
// side-by-side mapping remains the safe fallback for unit tests and
// non-layout environments.
function laneAxis(): 'horizontal' | 'vertical' {
  const lanes = Array.from(lanesEl.value?.querySelectorAll<HTMLElement>('.home-lane') ?? [])
  for (let index = 1; index < lanes.length; index += 1) {
    const previous = lanes[index - 1].getBoundingClientRect()
    const current = lanes[index].getBoundingClientRect()
    const horizontalDistance = Math.abs(current.left - previous.left)
    const verticalDistance = Math.abs(current.top - previous.top)
    if (horizontalDistance <= 1 && verticalDistance <= 1) continue
    return verticalDistance > horizontalDistance ? 'vertical' : 'horizontal'
  }
  return 'horizontal'
}

// Where arrows start when nothing in the chat grid has focus. Prefer the lane
// the focused element already lives in (a "+ new" / caret control), then the
// active workspace's lane (the first one on screen), then any lane with cards.
// The model's lane order matches the DOM `.home-lane`
// order because focusableLanes() builds from the same query.
function anchorLaneIndex(model: HTMLElement[][]): number {
  const lanes = () => Array.from(lanesEl.value?.querySelectorAll<HTMLElement>('.home-lane') ?? [])
  const host = (document.activeElement as HTMLElement | null)?.closest?.('.home-lane') as HTMLElement | null
  if (host) {
    const index = lanes().indexOf(host)
    if (index >= 0 && model[index]?.length) return index
  }
  const activeIndex = lanes().findIndex(lane => lane.dataset.laneKey === store.activeWorkspace)
  if (activeIndex >= 0 && model[activeIndex]?.length) return activeIndex
  return model.findIndex(lane => lane.length > 0)
}

defineExpose({ onArrow })

</script>

<style scoped>
.home-recent {
  width: 100%;
  max-width: var(--home-max);
  margin: 42px auto 0;
  text-align: left;
  /* Stacking is decided by the width the lanes actually get, not the window's.
     The sidebar is resizable and takes a large share, so a viewport media query
     stacked far too late: at a 1750px window the lanes still had only ~450px
     each and ellipsed almost every title. */
  container-type: inline-size;
}

.home-list-search {
  margin-inline-start: auto;
}
.home-recent--loading .home-tier-label { min-height: var(--touch); }
.recent-toggle + .home-list-search { margin-inline-start: 0; }
.home-lanes {
  display: grid;
  /* One lane at a time: the grid holds the selected workspace only, so a
     single full-width column beats two half columns. Deliberately no own
     max-width: .home-recent is the same --home-max shell the status line
     above centers in, and a second cap here re-centered the lane inside it —
     the lane floated mid-screen, unaligned with the greeting and leaving the
     shell's width unused. */
  grid-template-columns: minmax(0, 1fr);
  align-items: start;
  gap: 20px;
}

.home-lane {
  min-width: 0;
  /* Vertical rhythm only: the lane background is transparent, and horizontal
     padding here was the last few pixels offsetting the lane's left edge from
     the status row above it. The shell padding already keeps focus rings
     clear of the scroll edges. */
   padding: 0 0 var(--space-2);
  border-radius: var(--radius-sm);
  background: transparent;
}

/* The header is a single row now: the workspace line with its summary counts
   and the "+ new" split. The accent border stays on the whole header, so the
   divider lands below the line (above the tier labels). */
.home-lane-header {
  display: flex;
  flex-direction: row;
  align-items: center;
  min-width: 0;
  min-height: 44px;
  padding: 0;
}

.home-lane-header--quiet {
  position: absolute;
  width: 1px;
  height: 1px;
  min-height: 0;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}

/* Row one of the header: the workspace line and the "+ new" split share it,
   pushed to the two ends. The split must stay a compact control here — it
   was previously caught by this row's own justify-content, which flung
   "+ new" and the caret to opposite edges of the lane and centered the
   workspace name in the leftover space. */
.home-lane-topline {
  display: flex;
  flex: 1 1 auto;
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
  width: 100%;
}

.home-lane-heading {
  display: flex;
  flex: 1 1 auto;
  flex-direction: row;
  align-items: baseline;
  justify-content: flex-start;
  gap: 7px;
  min-width: 0;
  overflow: hidden;
}

/* A bordered badge rather than bracketed text: it is a key you can press, and
   the box is what makes that legible. Squared corners, per the design. */
.home-lane-shortcut {
  flex: 0 0 auto;
  min-width: 18px;
  padding: 0 var(--space-1);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-xs);
  color: var(--fg3);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  font-weight: 700;
  text-align: center;
}

.home-lane-name {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  color: var(--fg2);
  font-size: var(--text-sm);
  font-weight: 650;
  text-overflow: ellipsis;
  text-transform: capitalize;
  white-space: nowrap;
}

.home-lane-status-text {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  color: var(--fg3);
  font-size: var(--text-sm);
  text-overflow: ellipsis;
  white-space: nowrap;
}

@keyframes home-lane-archiving-spin {
  to { transform: rotate(360deg); }
}

.home-lane-new {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: var(--touch, 44px);
  flex: 0 0 auto;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm, 6px);
  background: transparent;
  color: var(--fg3);
  cursor: pointer;
  font: inherit;
  font-size: var(--text-sm);
  white-space: nowrap;
}

/* A quiet secondary: the composer above is the page's primary way in. */
.home-lane-new:hover,
.home-lane-new:focus-visible {
  border-color: var(--border);
  background: var(--bg-elev);
  color: var(--fg);
}

.home-lane-new:disabled {
  cursor: wait;
  opacity: 0.65;
}

/* Solid, not dashed — mid-creation this is a status readout, not an
   affordance to invite another click. Ellipsis text alone read as inert
   during the multi-second round trip to create the chat, so the spinner
   carries the "still working" signal. */
.home-lane-new--creating {
  border-color: var(--border);
}

.home-lane-new-spinner {
  width: 9px;
  height: 9px;
  flex: 0 0 auto;
  border: 2px solid color-mix(in srgb, var(--accent) 28%, transparent);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: home-lane-new-spin 0.8s linear infinite;
}

@keyframes home-lane-new-spin {
  to { transform: rotate(360deg); }
}

.home-lane-body {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  min-width: 0;
  padding-top: 4px;
}

.home-lane-empty {
  padding: 10px 2px;
  border-top: 1px solid var(--border);
  color: var(--fg3);
  font-size: var(--text-sm);
}

.home-tier {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.home-answer { display: grid; min-width: 0; }
.home-answer:empty, .home-chat-status:empty { display: none; }
.home-tier .home-tier-label {
  align-items: center;
  color: var(--fg);
  font-family: inherit;
  font-weight: 600;
  font-size: var(--text-base);
}
.recent-toggle {
  min-height: var(--touch);
  margin-inline-start: auto;
  border: 0;
  background: transparent;
  color: var(--fg2);
  font: inherit;
  font-size: var(--text-sm);
  cursor: pointer;
}
.recent-toggle:hover { color: var(--accent); }
.home-tier-label span::first-letter { text-transform: uppercase; }

/* The label also carries the top rule of the row list. */
.home-tier-label {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding-bottom: var(--space-1);
  border-bottom: 1px solid var(--border);
  color: var(--fg3);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}

/* Prototype A's chat row is ListRow (shared with the Automations overview):
   a flat hairline list, title over a project/status sub-line, time in its own
   right column. Every tier shares the row; urgency rides the title weight, the
   ChatSignals dot and the tier label rather than a card treatment. Rules that
   change ListRow's own box name two classes, so they win over its base rule
   whatever order the stylesheets load in. */
/* Every chat row gets the same padded, rounded highlight. Keep the rule on
   the wrapper and let the row fill extend into the page gutter so the text
   stays on the same left edge as the tier label. */
.home-tier .chat-line {
  padding-block: var(--space-1);
  border-bottom: 1px solid var(--border);
}
.home-chat-item.home-chat-item {
  --row-highlight: color-mix(in srgb, var(--bg3) 60%, transparent);
  width: calc(100% + 2 * (var(--space-3) - 2px));
  margin-inline: calc(2px - var(--space-3));
  padding-inline: var(--space-3);
  border-bottom-color: transparent;
  border-radius: var(--radius);
}
@media (hover: hover) {
  .home-chat-item:hover:not(:disabled):not(:active) {
    background: var(--row-highlight, var(--bg3));
    opacity: 1;
  }
}
.home-chat-item:focus-visible {
  background: var(--row-highlight, var(--bg3));
  opacity: 1;
}

/* Needs-you rows keep one quiet accent: a short rail on the left edge, so
   the tier stays findable when it is scrolled past its label. */
.home-chat-item.home-chat-item--needsYou {
  box-shadow: inset 2px 0 0 var(--accent);
}

.home-chat-item.home-chat-item--needsYou:focus-visible {
  box-shadow: inset 2px 0 0 var(--accent), 0 0 0 2px var(--bg);
}

.home-chat-item.home-chat-item--insight {
  min-height: var(--touch, 44px);
  flex: 1;
  /* The hairline lives on the wrapper. */
  border-bottom: 0;
}

/* An insight's state and time sit on one line in the end column. */
.home-chat-insight-end {
  display: flex;
  align-items: center;
  gap: 6px;
}

/* The row wrapper carries the workspace colour; it has no background and no
   radius of its own — only the rule every other row in the section draws. */
.home-insight-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
  padding-block: var(--space-1);
  border-bottom: 1px solid var(--border);
}


/* Quiet rows step the title back a register; anything that wants the user
   (needs you, unread) keeps full weight. A memory-insight row is a quiet row
   until it asks for something, and the two states that do take the accent
   colour below. */
.home-chat-item--quiet .home-chat-title { color: var(--fg); font-weight: 600; }
.home-chat-item--insight .home-chat-title {
  color: var(--fg2);
  font-weight: 500;
}

.home-chat-item--insight-needsYou .home-chat-title,
.home-chat-item--insight-attention .home-chat-title {
  color: var(--fg);
  font-weight: 600;
}

.home-chat-item .home-chat-title--unread {
  color: var(--fg);
  font-weight: 650;
}

.home-chat-question {
  display: block;
  margin-top: 4px;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
  color: var(--fg);
  font-size: var(--text-sm);
  line-height: 1.45;
}

/* Only reply previews are clamped. A decision needs the full question. */
.home-chat-snippet {
  display: -webkit-box;
  margin-top: 4px;
  overflow: hidden;
  color: var(--fg2);
  font-size: var(--text-sm);
  line-height: 1.45;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.home-chat-project {
  min-width: 0;
  flex: 0 1 auto;
  overflow: hidden;
  color: var(--ink-project, var(--fg2));
  text-overflow: ellipsis;
  white-space: nowrap;
}

.home-chat-status {
  flex: 0 0 auto;
  white-space: nowrap;
}

/* The sidebar's task mark (ProjectSidebar `.chat-task-tag`): a checkbox glyph
   after the title. */
.home-chat-task {
  display: inline-flex;
  align-items: center;
  flex: 0 0 auto;
  height: 16px;
  color: var(--fg3);
}

.home-chat-project-group {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  flex: 0 1 auto;
  overflow: hidden;
}

.home-chat-project-group + .home-chat-status::before {
  content: '·';
  margin-right: 6px;
  color: var(--fg3);
}

.home-chat-item--needsYou .home-chat-status {
  color: var(--accent);
}

.home-terminal-icon {
  flex: none;
  align-self: flex-start;
  color: var(--accent);
}
.home-terminal-hint {
  color: var(--fg2);
  font-size: var(--text-sm);
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.home-terminal-open {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  color: var(--accent);
  font-size: var(--text-sm);
  font-weight: 600;
}
.home-chat-item:has(.home-terminal-hint) {
  box-shadow: none;
  padding-block: var(--space-4);
}
.home-chat-item:has(.home-terminal-hint) .home-chat-title {
  white-space: normal;
  overflow-wrap: anywhere;
}
.home-chat-project-group ~ .home-chat-time::before,
.home-chat-status:not(:empty) + .home-chat-time::before {
  content: '· ';
}
@container (width <= 570px) {
  .home-terminal-icon { display: none; }
  .home-terminal-open span {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }
  @media (max-width: 767px), (hover: none), (pointer: coarse) {
    .home-chat-item:has(.home-terminal-hint) :deep(.list-row-end) { min-width: 0; }
  }
}

.home-command-review {
  color: var(--accent);
  font-size: var(--text-sm);
  font-weight: 600;
  overflow-wrap: anywhere;
}

@container (width > 560px) {
  .home-chat-item :deep(.list-row-main:has(.home-command-review)) {
    display: grid;
    grid-template-columns: minmax(0, 1fr) fit-content(45%);
    column-gap: var(--space-4);
  }
  .home-command-review {
    grid-area: 1 / 2 / 3;
    align-self: center;
  }
}

/* Keep the pulse at the timestamp's right edge as other signals appear. */
.home-chat-item :deep(.chat-signal--working) {
  order: 1;
}

.home-chat-time {
  flex: 0 0 auto;
  min-width: 5ch;
  color: var(--fg3);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  text-align: right;
  white-space: nowrap;
}

.home-chat-tidy-note {
  min-width: 0;
  overflow: hidden;
  color: var(--fg3);
  font-size: var(--text-xs);
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* A pass blocked on the owner and a pass that stopped with work left both take
   the accent; the words, not the colour, tell them apart. Both are rows you are
   meant to act on, so neither reads as the muted background chatter an
   in-flight row is.
   One rule per phase, so nothing has to win a specificity fight to colour a
   row correctly. */
.home-chat-item--insight-needsYou .home-chat-tidy-note {
  color: var(--accent);
}

.home-chat-item--insight-attention .home-chat-tidy-note {
  color: var(--accent);
}

.remote-chip {
  flex: 0 0 auto;
  padding: 1px 4px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm, 6px);
  color: var(--fg2);
  font-size: var(--text-xs);
  letter-spacing: 0.04em;
  text-transform: uppercase;
}

/* The naming placeholder comes from the shared stylesheet (titleShimmer.css),
   the same bar the sidebar's rows and the chat header use. */

@container (max-width: 760px) {
  /* The lane is already one column; this only widens the gap between the
     selected workspace's lane and any rescue lane beneath it on a phone. */
  .home-lanes {
    gap: var(--space-5);
  }
}

@container (max-width: 560px) {
  /* On a phone the lane header (badge + workspace name + status sentence +
     "+ new") has ~320px to share. Keeping name and status on one flex row
     made both ellipsis to ~2–3 chars ("WO…", "nothing needs…") — neither
     was readable. Hiding the status when a workspace name is present gives
     the name its full width; the single-workspace case has no name, so its
     status stays visible as the only heading text. Two-line stacking is the
     alternative if the status must remain glanceable on mobile. */
  .home-lane-name ~ .home-lane-status-text {
    display: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .home-lane-new-spinner { animation: none; }
}
</style>

<style scoped src="./titleShimmer.css"></style>
