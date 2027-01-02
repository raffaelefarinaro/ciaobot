<template>
  <div class="settings-form-panel guidance">
    <p class="hint">{{ note || t(provider ? PROVIDER_NOTE : DEFAULT_NOTE) }}</p>
    <code>{{ activeCommand }}</code>
    <div class="guidance-actions">
      <button
        v-if="provider"
        type="button"
        class="btn-small signin-start"
        :disabled="phase === 'starting'"
        @click="primaryAction"
      >{{ primaryLabel }}</button>
      <button type="button" class="set-link" :aria-label="t('Copy sign-in command for {context}').replace('{context}', () => context)" @click="copyCommand">{{ copied ? t('Copied') : t('Copy') }}</button>
      <button type="button" class="set-link" :aria-label="t('Open browser terminal for {context}').replace('{context}', () => context)" @click="openTerminal">{{ t('Open browser terminal') }}</button>
    </div>
    <p v-if="provider && signInError" class="hint guidance-error" role="alert">{{ signInError }}</p>
    <p v-if="provider && signInMessage" class="hint" role="status">{{ signInMessage }}</p>
    <p v-if="provider && deviceAuth" class="hint guidance-device">
      {{ t('Follow the link shown in the terminal and enter its code there. The code stays in the terminal; Ciaobot only checks the provider status automatically.') }}
    </p>
    <p class="hint">{{ t('The terminal runs on the engine host. Workspace grouping is not isolation; shell startup files may run. Remote access is subject to terminal policy.') }}</p>
    <p v-if="message" class="hint" role="status">{{ t(message) }}</p>
  </div>
</template>

<script setup lang="ts">
import { t } from '../../i18n'
import { computed, onUnmounted, ref, watch } from 'vue'
import { writeClipboard } from '../../lib/codeCopy'
import { useTerminalStore } from '../../stores/terminal'
import { useProviderSignIn } from '../../composables/useProviderSignIn'
import type { ProviderConnection } from '../../lib/types'

// The sign-in command is the connection payload's `command`, never a literal: each
// provider reports its own, so a new runtime cannot be shown another one's command.
const props = defineProps<{
  workspace: string
  context: string
  command: string
  note?: string
  /** Provider id from the registry. When present, the guidance drives sign-in and status checks. */
  provider?: string
}>()
const emit = defineEmits<{ verified: [connection: ProviderConnection] }>()
const DEFAULT_NOTE = "Run this command yourself on the engine's computer. The CLI must be installed and available on your PATH."
const PROVIDER_NOTE = "The CLI must be installed and available on your PATH. Sign-in runs in Terminal on the computer running Ciaobot, or in the Ciaobot terminal from another device."
const terminal = useTerminalStore()
const message = ref('')
const copied = ref(false)
let alive = true
let generation = 0

const signIn = useProviderSignIn({
  provider: () => props.provider || '',
  workspace: () => props.workspace,
  onVerified: connection => emit('verified', connection),
})

const phase = computed(() => signIn.phase.value)
const deviceAuth = computed(() => signIn.deviceAuth.value)
const signInMessage = computed(() => signIn.message.value)
const signInError = computed(() => signIn.error.value)
const activeCommand = computed(() => signIn.command.value || props.command)
const primaryLabel = computed(() => {
  if (phase.value === 'starting') return t('Starting…')
  if (phase.value === 'waiting') return t('Check status')
  if (phase.value === 'connected') return t('Sign in again')
  return t('Start sign-in')
})

watch(() => props.workspace, () => {
  generation++
  message.value = ''
  copied.value = false
  signIn.reset()
}, { flush: 'sync' })
watch(() => props.provider, () => {
  copied.value = false
  signIn.reset()
}, { flush: 'sync' })
onUnmounted(() => { alive = false; signIn.stop() })

async function primaryAction() {
  if (!props.provider) return
  if (phase.value === 'waiting') {
    await signIn.checkNow()
    return
  }
  await signIn.start()
}

async function copyCommand() {
  try {
    const copiedOk = await writeClipboard(activeCommand.value)
    if (alive) {
      copied.value = copiedOk
      message.value = copiedOk ? 'Command copied.' : 'Could not copy. Select the command and copy it yourself.'
    }
  } catch {
    if (alive) message.value = 'Could not copy. Select the command and copy it yourself.'
  }
}

async function openTerminal() {
  const current = generation
  if (!props.workspace) {
    message.value = 'Select a workspace before opening the terminal.'
    return
  }
  try {
    const result = await terminal.openWorkspaceForSettings(props.workspace)
    if (!alive || current !== generation) return
    message.value = result === 'busy'
      ? 'Another terminal is open. Close it before opening this workspace terminal.'
      : result === 'invalid'
        ? 'The workspace is unavailable. Select a workspace and try again.'
        : 'Terminal opening requested. Check the terminal pane for availability.'
  } catch {
    if (alive && current === generation) message.value = 'Could not open the terminal. You can run the command in a shell on the engine host.'
  }
}
</script>

<style scoped>
/* Margin comes from the shared `.settings-form-panel` rule; a margin here was
   always overridden by the parent pane's copy of that sheet. */
.guidance { min-width: 0; }
.guidance .hint { max-width: 70ch; }
.guidance-actions { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-3); }
.guidance-error { color: var(--error-text); }
code { user-select: text; overflow-wrap: anywhere; }
</style>
