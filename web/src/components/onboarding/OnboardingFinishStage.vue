<script setup lang="ts">
import { t } from '../../i18n'
import DictationField from '../DictationField.vue'
import { computed, onMounted, ref, watch } from 'vue'
import { useProjectStore } from '../../stores/projects'
import { api } from '../../lib/api'
import { apiErrorMessage } from '../../lib/errorMessage'
import type {
  OnboardingStageProps,
  OnboardingSummaryItem,
  StageState,
} from '../../lib/onboarding'
import OnboardingSummary from './OnboardingSummary.vue'
import OnboardingStack from './OnboardingStack.vue'
import OnboardingButton from './OnboardingButton.vue'

const props = defineProps<OnboardingStageProps>()
const emit = defineEmits<{ state: [state: StageState] }>()
const store = useProjectStore()

const items = ref<OnboardingSummaryItem[]>([])
// Only what needs a look is listed; a ready or deliberately deferred row is noise.
const left = computed(() => items.value.filter(item => item.state === 'deferred').length)
const attention = computed(() => items.value
  .filter(item => item.state === 'attention' || item.state === 'unknown')
  .map(item => ({ ...item, value: t(item.value) })))
const loading = ref(true)
const readError = ref('')
const prompt = ref('')
const sending = ref(false)
const recording = ref(false)
const sendError = ref('')
const sent = ref(false)

const canContinue = computed(() => !loading.value && !readError.value && !sending.value)
watch([canContinue, loading, readError, sending, sent, prompt], () => {
  emit('state', {
    dirty: !!prompt.value.trim(),
    pending: loading.value || sending.value,
    canContinue: canContinue.value,
    error: sendError.value || readError.value || null,
  })
}, { immediate: true })

function row(
  id: OnboardingSummaryItem['id'],
  label: string,
  value: string,
  state: OnboardingSummaryItem['state'],
  href?: string,
): OnboardingSummaryItem {
  return { id, label, value, state, href }
}

const APPROVAL_LABELS: Record<string, string> = { auto: 'Auto', manual: 'Manual approvals', bypass: 'Bypass permissions' }
const BACKUP_HREF = '/settings'
const SETTINGS_HREF = '/settings/workspace'
const AUTOMATIONS_HREF = '/automations'

async function loadSummary(): Promise<void> {
  loading.value = true
  readError.value = ''
  // Each read is independent: an unavailable one becomes `unknown`, not a
  // guessed value, and never a "ready".
  const [workspaces, setup, backup, providers, schedules] = await Promise.allSettled([
    api.get<{ workspaces?: Array<{ name: string; provider_overrides?: Record<string, Record<string, string>> }> }>('/api/workspaces'),
    api.get<{ vault_root?: string; ready?: boolean }>('/api/setup-status'),
    api.get<{ context?: Record<string, unknown> }>('/api/local/backup/setup-prompt'),
    api.get<{ connections?: Record<string, { ok?: boolean; auth?: string }> }>('/api/settings/providers'),
    api.get<Array<{ schedule_id?: string; scope?: string; enabled?: boolean; daily_time_utc?: string; timezone_name?: string }>>('/api/schedules'),
  ])
  const value = <T,>(result: PromiseSettledResult<T>): T | null =>
    result.status === 'fulfilled' ? result.value : null

  const wsRow = value(workspaces)?.workspaces?.find(item => item.name === props.context.workspace)
  const setupRow = value(setup)
  const backupContext = (value(backup)?.context ?? {}) as Record<string, unknown>
  const connections = value(providers)?.connections ?? null
  const scheduleRows = value(schedules) ?? null

  const rows: OnboardingSummaryItem[] = []

  rows.push(
    // The folder is only verified by the setup read; without it the state is
    // unknown even when the workspace registry answered.
    !setupRow
      ? row('location', 'Folder and workspace', t('Could not read the folder'), 'unknown', SETTINGS_HREF)
      : row(
          'location',
          'Folder and workspace',
          `${props.context.workspace}${setupRow?.vault_root ? ` · ${setupRow.vault_root}` : ''}`,
          setupRow?.vault_root ? 'ready' : 'deferred',
          SETTINGS_HREF,
        ),
  )

  if (!value(backup)) {
    rows.push(row('backup', 'Git and backup', t('Could not read Git or backup state'), 'unknown', BACKUP_HREF))
  } else if (backupContext.has_remote) {
    rows.push(row('backup', 'Git and backup', t('A backup remote is set; not checked yet'), 'attention', BACKUP_HREF))
  } else if (backupContext.has_commits) {
    rows.push(row('backup', 'Git and backup', t('Saved on this computer only; no backup elsewhere'), 'attention', BACKUP_HREF))
  } else if (backupContext.has_repo) {
    rows.push(row('backup', 'Git and backup', t('Git is set up; nothing saved yet'), 'attention', BACKUP_HREF))
  } else {
    rows.push(row('backup', 'Git and backup', t('No history or backup yet'), 'deferred', BACKUP_HREF))
  }

  const readyConnections = connections
    ? Object.entries(connections).filter(([, status]) => status?.ok)
    : []
  if (!connections) {
    rows.push(row('runtime', 'AI tool', t('Couldn\'t check the AI tools'), 'unknown', SETTINGS_HREF))
  } else if (readyConnections.length) {
    rows.push(row('runtime', 'AI tool', t('{tools} ready on this computer').replace('{tools}', () => readyConnections.map(([id]) => id).join(', ')), 'ready', SETTINGS_HREF))
  } else {
    rows.push(row('runtime', 'AI tool', t('No AI tool is ready yet'), 'deferred', SETTINGS_HREF))
  }

  // Without the workspace read, a missing value is unknown, not "not chosen".
  const overrides = wsRow?.provider_overrides ?? {}
  const chosenModel = Object.values(overrides).map(entry => entry?.model).find(Boolean)
  if (!wsRow) {
    rows.push(row('model', 'Model', t('Could not read the workspace settings'), 'unknown', SETTINGS_HREF))
  } else {
    rows.push(
      chosenModel
        ? row('model', 'Model', chosenModel, 'ready', SETTINGS_HREF)
        : row('model', 'Model', t('No model chosen yet'), 'deferred', SETTINGS_HREF),
    )
  }

  const explicitMode = Object.values(overrides).map(entry => entry?.permission_mode).find(Boolean)
  if (!wsRow) {
    rows.push(row('approvals', 'Approvals', t('Could not read the workspace settings'), 'unknown', SETTINGS_HREF))
  } else {
    rows.push(
      explicitMode
        ? row('approvals', 'Approvals', t(APPROVAL_LABELS[explicitMode] ?? explicitMode), 'ready', SETTINGS_HREF)
        : row('approvals', 'Approvals', t('Default'), 'deferred', SETTINGS_HREF),
    )
  }

  const routine = scheduleRows?.find(
    entry => entry.scope === 'system' && entry.schedule_id === `system-memory-curation@${props.context.workspace}`,
  )
  if (!scheduleRows) {
    rows.push(row('care', 'Care timing', t('Could not read care timing'), 'unknown', AUTOMATIONS_HREF))
  } else if (!routine) {
    rows.push(row('care', 'Care timing', t('No care routine for this workspace'), 'deferred', AUTOMATIONS_HREF))
  } else {
    const timing = `${routine.daily_time_utc || t('unknown time')} ${routine.timezone_name || ''}`.trim()
    rows.push(row('care', 'Care timing', (routine.enabled ? t('{time} (on)') : t('{time} (paused)')).replace('{time}', () => timing), 'ready', AUTOMATIONS_HREF))
  }

  items.value = rows
  loading.value = false
}

async function submit(): Promise<void> {
  const text = prompt.value.trim()
  if (!text || sending.value || recording.value) return
  sending.value = true
  sendError.value = ''
  try {
    const project = store.projects.find(item => item.workspace === props.context.workspace)
    if (!project) throw new Error('No project is available for a new chat.')
    const chat = await store.newChatInProject(project.project_id)
    if (!chat) throw new Error('Could not create a chat.')
    // `sendMessage` reports a synchronous boolean and refuses without throwing
    // (offline, a blocked send, no bridge), so the text must survive a refusal.
    if (!store.sendMessage(chat.chat_id, text)) {
      throw new Error('The task could not be sent. Your text is still here.')
    }
    prompt.value = ''
    sent.value = true
  } catch (reason) {
    sendError.value = apiErrorMessage(reason, 'Could not send the task.')
  } finally {
    sending.value = false
  }
}

onMounted(loadSummary)
defineExpose({ refresh: loadSummary })
</script>

<template>
  <OnboardingStack as="div" gap="2xl" class="finish-stage">
    <OnboardingStack as="section" aria-labelledby="ready-title">
      <h2 id="ready-title">{{ t('You\'re set') }}</h2>
      <p v-if="!loading && attention.length" class="hint">{{ t('These could use a look before you rely on them.') }}</p>
      <p v-else-if="!loading" class="hint">{{ t('Nothing needs attention.') }} <template v-if="left">{{ left === 1 ? t('1 item was left for later.') : t('{count} items were left for later.').replace('{count}', String(left)) }}</template></p>
      <OnboardingSummary :items="attention" :loading="loading" />
    </OnboardingStack>

    <!-- An adopted folder already has its own work; the short journey skips the first task. -->
    <OnboardingStack v-if="context.journey !== 'short'" as="section" aria-labelledby="first-task-title">
      <h2 id="first-task-title">{{ t('Start with a real task') }}</h2>
      <p class="hint">{{ t('Ask for something you actually want. It opens a new chat and sends your text as the first message.') }}</p>
      <form @submit.prevent="submit">
        <label for="first-task">{{ t('What should Ciaobot help with?') }}</label>
        <DictationField @recording="recording = $event">
          <textarea id="first-task" v-model="prompt" rows="3" :disabled="sending" />
        </DictationField>
        <p v-if="recording" class="hint" role="status">{{ t('Stop dictation to start the task.') }}</p>
        <div><OnboardingButton type="submit" variant="primary" :disabled="recording || sending || !prompt.trim()">{{ sending ? t('Starting…') : t('Start task') }}</OnboardingButton></div>
      </form>
      <p v-if="sendError" class="error" role="alert">{{ t(sendError) }}</p>
      <p v-if="sent" role="status">{{ t('Task sent in a new chat.') }}</p>
    </OnboardingStack>

    <details class="tips">
      <summary>{{ t('Tips') }}</summary>
      <OnboardingStack gap="xl" class="tips-body">
        <p><strong>{{ t('Dictation') }}</strong> — {{ t('In the Mac and iPhone apps, tap the microphone to dictate on device. Choose Edit to review your words before sending.') }}</p>
        <p><strong>{{ t('Keeping the host awake') }}</strong> — {{ t('In Ciaobot for Mac, look for Keep this Mac awake in Settings → Preferences → This Mac. On Linux, use the system power settings.') }}</p>
        <OnboardingStack as="section" aria-labelledby="tools-title">
          <h3 id="tools-title">{{ t('Tools to pair with Ciaobot') }}</h3>
          <p class="hint">
            {{ t('Optional, independent tools — nothing is installed or changed here.') }}
            <a href="https://www.raffaelefarinaro.com/ciaobot/companions.html" target="_blank" rel="noopener noreferrer">{{ t('See the guide') }}</a>.
          </p>
          <ul>
            <li><strong>{{ t('An agent browser') }}</strong> — {{ t('ego lite, for pages without an API.') }}</li>
            <li><strong>{{ t('Usage left') }}</strong> — {{ t('OpenUsage, to see a subscription limit coming.') }}</li>
          </ul>
        </OnboardingStack>

        <OnboardingStack as="section" aria-labelledby="video-title">
          <h3 id="video-title">{{ t('See chat, archive and memory') }}</h3>
          <video
            controls
            preload="none"
            poster="https://www.raffaelefarinaro.com/ciaobot/assets/img/archive-poster.webp"
          >
            <source src="https://www.raffaelefarinaro.com/ciaobot/assets/img/archive.mp4" type="video/mp4">
            {{ t('Your browser cannot play this video.') }}
          </video>
        </OnboardingStack>
      </OnboardingStack>
    </details>
  </OnboardingStack>
</template>

<style scoped>
.hint { color: var(--fg2); line-height: 1.5; }
.error { color: var(--error-text); }
form { display: grid; gap: var(--space-2, 8px); }
label { font-weight: 600; }
textarea { font: inherit; padding: var(--space-3, 12px); color: var(--fg); background: var(--bg); border: 1px solid var(--border-strong); border-radius: var(--radius); }
textarea:focus-visible, summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
summary { display: flex; align-items: center; gap: var(--space-2, 8px); min-height: var(--touch, 44px); font-weight: 600; cursor: pointer; list-style: none; }
summary::-webkit-details-marker { display: none; }
/* A chevron, so Tips reads as a disclosure and not a heading with nothing under it. */
summary::before { content: ''; width: 8px; height: 8px; border-right: 2px solid var(--fg2); border-bottom: 2px solid var(--fg2); transform: rotate(-45deg); transition: transform .15s; }
details[open] > summary::before { transform: rotate(45deg); }
.tips-body { padding-top: var(--space-3, 12px); }
h3 { font: 600 14px var(--font); }
video { width: 100%; max-width: 640px; border-radius: var(--radius); background: var(--bg); }
ul { margin: 0; padding-left: var(--space-5, 24px); display: grid; gap: var(--space-2, 8px); }
</style>
