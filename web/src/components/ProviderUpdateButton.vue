<script setup lang="ts">
import { onBeforeUnmount, ref, watch, type WatchStopHandle } from 'vue'
import { t } from '../i18n'
import { api } from '../lib/api'
import type { ProviderConnection } from '../lib/types'
import { useProjectStore } from '../stores/projects'

const props = defineProps<{ provider: string; disabled?: boolean }>()
const emit = defineEmits<{ recheck: [] }>()
const projects = useProjectStore()
const pending = ref(false)
let generation = 0
let stopWatching: WatchStopHandle | undefined
function invalidate() {
  generation++
  stopWatching?.()
  stopWatching = undefined
  pending.value = false
}
watch(() => [projects.activeWorkspace, props.provider, props.disabled], invalidate, { flush: 'sync' })
onBeforeUnmount(invalidate)

function notice(body: string) {
  projects.pushToast({ chat_id: '', title: t('Harness update'), body: t(body) })
}

async function update() {
  if (pending.value || props.disabled) return
  const provider = props.provider
  if (provider !== 'claude' && provider !== 'opencode') return
  const workspace = projects.activeWorkspace
  if (!workspace) return notice('Select a workspace before starting the update.')
  const request = ++generation
  const current = () => request === generation
  pending.value = true
  try {
    const [{ useRunInTerminal }, { useTerminalStore }] = await Promise.all([
      import('../composables/useRunInTerminal'), import('../stores/terminal'),
    ])
    if (!current()) return
    const terminal = useTerminalStore()
    const verify = () => api.post<ProviderConnection>(`/api/settings/providers/${provider}/verify`)
    const row = await verify()
    if (!current()) return
    const check = row.release_check
    if (row.state === 'disabled' || check?.state !== 'below_tested') {
      notice('The engine no longer recommends this update.')
      emit('recheck')
      return
    }
    const command = check.command
    // A shell line is sent as keystrokes. A control byte in a binary path
    // would be interpreted by the terminal, even inside shell quotes.
    if (check.terminal_action !== `${provider}-update` || !command
      || Array.from(command).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) {
      return notice('The engine did not return a runnable update command.')
    }
    if (terminal.visible) return notice('Close the open terminal pane first. Its session will stay available.')
    const result = await useRunInTerminal().run(command, { workspace, isCurrent: current, copyFallback: false })
    if (!current()) return
    if (result !== 'typed') return notice('The update was not sent. Check the Ciaobot terminal for availability.')
    // A sent command is not a completed update. Re-probe when the operator
    // leaves the terminal, including Claude's cached version.
    stopWatching = watch(() => terminal.visible, async visible => {
      if (visible) return
      stopWatching?.()
      stopWatching = undefined
      try {
        await verify()
      } catch {
        if (current()) notice('Could not recheck the installed version.')
      } finally {
        if (current()) {
          pending.value = false
          emit('recheck')
        }
      }
    })
  } catch {
    if (current()) notice('Could not verify or start the harness update.')
  } finally {
    if (current() && !stopWatching) pending.value = false
  }
}
</script>

<template>
  <button class="btn-small" type="button" :disabled="pending || disabled" @click="update">
    {{ t('Update in Ciaobot terminal') }}
  </button>
</template>
