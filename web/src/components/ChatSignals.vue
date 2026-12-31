<template>
  <span
    class="chat-signals"
    :class="`chat-signals--${density}`"
    :data-workspace-color="hue"
  >
    <span
      v-if="primarySignal === 'needs'"
      class="chat-signal chat-signal--needs"
      :role="density === 'row' ? 'img' : undefined"
      :title="t('Needs your answer')"
      :aria-label="t('Needs your answer')"
    >
      <span v-if="density === 'card'" class="chat-signal-label">{{ t('needs you') }}</span>
      <ActivityGlyph v-else kind="alert" />
    </span>
    <span
      v-else-if="primarySignal === 'memory'"
      class="chat-signal chat-signal--memory"
      role="img"
      :title="t('Memory pass needs you')"
      :aria-label="t('Memory pass needs you')"
    ><ActivityGlyph kind="alert" /></span>
    <span
      v-else-if="primarySignal === 'stalled'"
      class="chat-signal chat-signal--stalled"
      role="img"
      :title="t('Not responding')"
      :aria-label="t('Not responding')"
    ><ActivityGlyph kind="alert" /></span>
    <span
      v-else-if="primarySignal === 'working'"
      class="chat-signal chat-signal--working"
      role="img"
      :title="workingTitle"
      :aria-label="workingTitle"
    ><ActivityGlyph kind="working" /></span>
    <!-- Background shells still running after the turn ended. A streaming chat
         shows working instead: its turn already says the chat is alive. -->
    <span
      v-else-if="primarySignal === 'shells'"
      class="chat-signal chat-signal--shells"
      role="img"
      :title="shellsTitle"
      :aria-label="shellsTitle"
    ><ActivityGlyph kind="run" /></span>
    <span
      v-else-if="primarySignal === 'retry'"
      class="chat-signal chat-signal--retry"
      role="img"
      :title="retryTitle"
      :aria-label="retryTitle"
    ><AppIcon name="clock" :size="14" /></span>
    <span
      v-else-if="primarySignal === 'recovery'"
      class="chat-signal chat-signal--recovery"
      role="img"
      :title="recoveryTitle"
      :aria-label="recoveryTitle"
    ><AppIcon name="warning" :size="14" /></span>
    <span
      v-else-if="primarySignal === 'failed'"
      class="chat-signal chat-signal--failed"
      role="img"
      :title="t('Failed')"
      :aria-label="t('Failed')"
    ><ActivityGlyph kind="alert" /></span>
    <span
      v-if="scheduleSummary"
      class="chat-signal chat-signal--schedule"
      :class="{ stopped: !scheduleSummary.running }"
      role="img"
      :title="scheduleTitle"
      :aria-label="scheduleTitle"
    ><ScheduleGlyph /></span>

    <!-- Not beside needs-you: that mark already asks for the chat to be
         opened, and a second one next to it reads as a stutter. -->
    <span
      v-if="unread && primarySignal !== 'needs'"
      class="chat-signal chat-signal--unread"
      role="img"
      :title="t('Unread chat')"
      :aria-label="t('Unread chat')"
    >
      <svg width="14" height="9" viewBox="0 0 16 10" aria-hidden="true">
        <path d="M1 5C4 .8 12 .8 15 5C12 9.2 4 9.2 1 5Z" fill="none" stroke="currentColor" stroke-width="1.6" />
        <circle cx="8" cy="5" r="2.2" fill="currentColor" />
      </svg>
    </span>
  </span>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { computed } from 'vue'
import { useProjectStore } from '../stores/projects'
import { useTaskStore } from '../stores/tasks'
import type { WorkspaceAccent } from '../lib/workspaceColors'
import type { ChatInfo } from '../lib/types'
import { runningShellsLabel } from '../lib/runningShellsLabel'
import { hasAutomaticRetry } from '../lib/homeLanes'
import ActivityGlyph from './ActivityGlyph.vue'
import AppIcon from './AppIcon.vue'
import ScheduleGlyph from './ScheduleGlyph.vue'

const props = withDefaults(defineProps<{
  chatId: string
  density?: 'card' | 'row'
  hue?: WorkspaceAccent
  mentionChat?: ChatInfo
}>(), {
  density: 'row',
})

const store = useProjectStore()
const taskStore = useTaskStore()

const needsInput = computed(() => store.chatNeedsInput(props.chatId))
const working = computed(() => store.chatReplyPending(props.chatId))
const workingTitle = computed(() => {
  const n = store.chatRunningAgents(props.chatId)
  if (store.isChatStreaming(props.chatId)) return t('Working')
  if (!n) return t('Reply pending')
  return n === 1 ? t('1 subagent running') : t('{n} subagents running').replace('{n}', String(n))
})
const stored = computed(() => store.chats.find(c => c.chat_id === props.chatId))
const chat = computed(() => stored.value ?? props.mentionChat)
const retryPending = computed(() => Boolean(chat.value && hasAutomaticRetry(chat.value)))
const manualRetry = computed(() => chat.value?.retry?.status === 'pending' && chat.value.retry.manual_only)
const recoveryTitle = computed(() => manualRetry.value ? t('Draft waiting for retry') : t('Run failed, needs attention'))
// An agent can schedule a retry from a turn that succeeded, so only say
// "failed" when there is an error on the chat.
const retryTitle = computed(() =>
  chat.value?.last_error
    ? t('Run failed, retry scheduled')
    : t('Retry scheduled'),
)
const unread = computed(() => store.chatUnread(props.chatId) > 0)
const shells = computed(() => store.chatRunningShells(props.chatId))
const shellsTitle = computed(() => runningShellsLabel(shells.value))

// A memory pass that ended unclean. Ranked below `needs` and above `working`:
// it is the one background job whose unfinished state is the owner's problem,
// so it must outrank the "still going" signals that are not asking anything.
const memoryAttention = computed(() => store.memoryPassNeedsAttention(props.chatId))

// Unread is a separate static notification eye. The per-chat value is binary,
// so the numeric counts remain reserved for project/workspace rollups.
// Shells rank under working and over retry: a chat whose shells still run is
// alive, and its retry (if any) waits behind them anyway.
const primarySignal = computed(() => {
  if (needsInput.value) return 'needs'
  if (memoryAttention.value) return 'memory'
  if (store.chatStalled(props.chatId)) return 'stalled'
  if (working.value) return 'working'
  if (shells.value > 0) return 'shells'
  if (retryPending.value) return 'retry'
  if (chat.value && store.chatNeedsManualRetry(chat.value)) return 'recovery'
  // The exact lookup can arrive before the active list. In that gap the
  // store's recovery predicate cannot see the failed run.
  if (!stored.value && props.mentionChat?.last_error) return 'failed'
  return null
})

// Automations bound to this chat, of any cadence -- the "this chat runs on a
// schedule" clock, an attribute like the task and code marks.
const scheduleSummary = computed(
  () => taskStore.schedulesByChat.get(props.chatId) || null,
)
const scheduleTitle = computed(() => {
  if (!scheduleSummary.value) return ''
  const { count, running } = scheduleSummary.value
  if (count > 1) {
    return (running ? t('{n} automations running in this chat') : t('{n} automations attached to this chat (paused)'))
      .replace('{n}', String(count))
  }
  return running ? t('An automation running in this chat') : t('An automation attached to this chat (paused)')
})

// A mention has one focus target. Describe exactly the marks shown in the row.
const description = computed(() => {
  const labels: string[] = []
  switch (primarySignal.value) {
    case 'needs': labels.push(t('Needs your answer')); break
    case 'memory': labels.push(t('Memory pass needs you')); break
    case 'stalled': labels.push(t('Not responding')); break
    case 'working': labels.push(workingTitle.value); break
    case 'shells': labels.push(shellsTitle.value); break
    case 'retry': labels.push(retryTitle.value); break
    case 'recovery': labels.push(recoveryTitle.value); break
    case 'failed': labels.push(t('Failed')); break
  }
  if (scheduleTitle.value) labels.push(scheduleTitle.value)
  if (unread.value && primarySignal.value !== 'needs') labels.push(t('Unread chat'))
  return labels.join(' · ')
})
defineExpose({ description })
</script>

<style scoped>
.chat-signals {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
  min-width: 0;
}

.chat-signal {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  line-height: 1;
}

/* Unread is an eye in the row's accent, still: status takes the accent and
   shape carries the meaning, because a workspace accent can sit next to the
   semantic error red. */
.chat-signal--unread {
  color: var(--accent);
}

/* Card headings top-align their row so a two-line title can wrap, which
   leaves this box only as tall as its dot — the dot then rides high next to
   the meta text. Match the title's first line (1.35 x text-sm, see
   .home-chat-title in HomeRecentChats.vue) so the dot centers on the row. */
.chat-signals--card {
  min-height: calc(1.35 * var(--text-sm));
}

/* A small squared tag, not a pill. The design this came from used a 4px radius
   deliberately: the pill shape reads as a count badge, and counts mean something
   else in this vocabulary. */
.chat-signals--card .chat-signal--needs {
  min-height: 20px;
  background: var(--accent);
  padding: 0 var(--space-2);
  border-radius: var(--radius-xs);
  color: var(--bg);
}

:global(:root.theme-light) .chat-signals--card .chat-signal--needs {
  color: var(--fg);
}

.chat-signal-label {
  font-size: var(--text-xs);
  font-weight: 700;
  letter-spacing: 0.02em;
  white-space: nowrap;
}

/* Working and shells draw ActivityGlyph. */
.chat-signal--working,
.chat-signal--shells {
  gap: var(--space-1);
}

.chat-signal--retry { color: var(--warning); }
.chat-signal--recovery { color: var(--error-text); }

/* An attribute of the chat, not a state, so it stays muted like the task and
   code marks. */
.chat-signal--schedule {
  color: var(--fg3);
}

/* Paused must still differ from running without colour. */
.chat-signal--schedule.stopped {
  opacity: 0.55;
}
</style>
