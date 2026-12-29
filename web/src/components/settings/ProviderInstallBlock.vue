<template>
  <p v-if="missing">
    <template v-if="connKey !== 'opencode'">{{ conn.detail }}</template>
    {{ t('Install it with') }} <code>{{ conn.command }}</code>
    <template v-if="conn.path_command">
      {{ t(', then put it on your PATH with') }}
      <code>{{ conn.path_command }}</code>
    </template>&nbsp;<a
      v-if="conn.install_url"
      :href="conn.install_url"
      target="_blank"
      rel="noopener noreferrer"
    >{{ t('installation guide') }} ↗</a>
  </p>
  <p v-if="(missing || conn.auth === 'unsupported_version') && conn.terminal_action">
    <HostTerminalButton
      :action="conn.terminal_action"
      safe-errors
      variant="small"
      :aria-label="t('Install {provider} in Terminal').replace('{provider}', () => conn.label || connKey)"
      :label="t('Install in Terminal')"
    />
  </p>
  <p v-if="(missing || conn.auth === 'unsupported_version') && showBrowserFallback">
    <button
      type="button"
      class="btn-small provider-terminal-fallback"
      :disabled="running"
      :aria-label="fallbackAriaLabel"
      @click="runFallback"
    >{{ running ? t('Starting…') : fallbackLabel }}</button>
  </p>
  <p v-if="notice" class="set-row-sub" role="status">{{ notice }}</p>
  <p v-if="fallbackError" class="set-row-sub provider-terminal-error" role="alert">{{ fallbackError }}</p>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch, type WatchStopHandle } from 'vue'
import { t } from '../../i18n'
import HostTerminalButton from '../HostTerminalButton.vue'
import { isMissingInstall } from '../../lib/providerState'
import { useHostTerminal } from '../../composables/useHostTerminal'
import { safeShellCommand } from '../../composables/useProviderSignIn'
import { invalidateProviderReads } from '../../lib/providerOperations'
import { api } from '../../lib/api'
import type { ProviderConnection } from '../../lib/types'

// Shown only when the CLI or its adapter is missing, and only ever a user-initiated
// Terminal action: nothing here installs a CLI by itself.
const props = defineProps<{ connKey: string; conn: ProviderConnection }>()

const missing = computed(() => isMissingInstall(props.conn.state))
const row = computed(() => props.conn)
const host = useHostTerminal()
const running = ref(false)
const notice = ref('')
const fallbackError = ref('')
let stopTerminalWatch: WatchStopHandle | undefined

onMounted(() => { void host.ensureCapabilities() })
onUnmounted(() => { stopTerminalWatch?.() })

const nativeAvailable = computed(() => {
  const action = props.conn.terminal_action
  return !!action && host.available.value && host.canRun(action)
})

const fallbackCommand = computed(() => {
  if (missing.value) {
    // Prefer the engine's exact action command (it includes adapter repair).
    // If the engine sent one, never substitute a different row command.
    if (typeof row.value.terminal_command === 'string' && row.value.terminal_command) {
      return safeShellCommand(row.value.terminal_command)
    }
    return safeShellCommand(row.value.command)
  }
  if (props.conn.auth === 'unsupported_version') return safeShellCommand(row.value.command)
  return ''
})

const showBrowserFallback = computed(() =>
  host.capabilities.value !== null && !nativeAvailable.value && Boolean(fallbackCommand.value))

const fallbackLabel = computed(() => {
  if (props.conn.auth === 'unsupported_version') return t('Update in Ciaobot terminal')
  if (props.conn.state === 'adapter_missing') return t('Repair in Ciaobot terminal')
  return t('Install in Ciaobot terminal')
})

const fallbackAriaLabel = computed(() =>
  t('{action} for {provider}').replace('{action}', () => fallbackLabel.value).replace('{provider}', () => props.conn.label || props.connKey),
)

function verifyAfterTerminalClose(): void {
  stopTerminalWatch?.()
  void (async () => {
    try {
      const { useTerminalStore } = await import('../../stores/terminal')
      const terminal = useTerminalStore()
      let sawVisible = terminal.visible
      if (!sawVisible) return
      stopTerminalWatch = watch(() => terminal.visible, async visible => {
        if (visible) { sawVisible = true; return }
        if (!sawVisible) return
        stopTerminalWatch?.()
        stopTerminalWatch = undefined
        try {
          await api.post(`/api/settings/providers/${props.conn.name}/verify`)
        } catch {
          // The normal Settings refresh still runs; the next Verify reports the state.
        }
        invalidateProviderReads()
      })
    } catch {
      // Status refresh stays available from the row's Verify button.
    }
  })()
}

async function runFallback(): Promise<void> {
  if (running.value) return
  const command = safeShellCommand(fallbackCommand.value)
  if (!command) return
  running.value = true
  notice.value = ''
  fallbackError.value = ''
  try {
    const [{ useRunInTerminal }, { useProjectStore }] = await Promise.all([
      import('../../composables/useRunInTerminal'), import('../../stores/projects'),
    ])
    const workspace = useProjectStore().activeWorkspace
    if (!workspace) {
      fallbackError.value = t('Select a workspace before starting this command.')
      return
    }
    const result = await useRunInTerminal().run(command, { workspace, copyFallback: false })
    if (result === 'typed') {
      notice.value = t('Running in the Ciaobot terminal. Check the terminal for progress.')
      verifyAfterTerminalClose()
    } else if (result !== 'stale') {
      fallbackError.value = t('Could not start this command in the Ciaobot terminal. Copy the command and run it on the computer running Ciaobot.')
    }
  } catch {
    fallbackError.value = t('Could not start this command in the Ciaobot terminal. Copy the command and run it on the computer running Ciaobot.')
  } finally {
    running.value = false
  }
}
</script>

<style scoped>
.provider-terminal-error { color: var(--error-text); }
</style>
