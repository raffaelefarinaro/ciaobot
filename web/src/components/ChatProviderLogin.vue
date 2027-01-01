<script setup lang="ts">
import { onUnmounted, ref } from 'vue'
import { safeShellCommand } from '../composables/useProviderSignIn'
import { useRunInTerminal } from '../composables/useRunInTerminal'
import { t } from '../i18n'
import { api } from '../lib/api'
import { isLoopbackPage } from '../lib/loopback'
import type { ProviderConnection } from '../lib/types'

const props = defineProps<{ chatId: string; provider: string; model: string }>()
const terminal = useRunInTerminal()
const busy = ref(false)
const note = ref('')
const manual = ref('')
let mounted = true
onUnmounted(() => { mounted = false })

// OpenCode accepts URLs as well as integration IDs. Only append a literal
// from this list; custom providers can use the interactive chooser.
const integrations = ['openai', 'anthropic', 'google', 'github-copilot', 'openrouter', 'opencode', 'opencode-go', 'xai']

async function openLogin() {
  if (busy.value) return
  const { provider, model, chatId } = props
  const isCurrent = () => mounted && props.chatId === chatId && props.provider === provider && props.model === model
  busy.value = true
  manual.value = ''
  note.value = t('Looking up the sign-in command…')
  try {
    // Keep the engine's resolved binary (including app-bundled CLIs).
    const { connections } = await api.get<{ connections?: Record<string, ProviderConnection> }>('/api/settings/providers')
    if (!isCurrent()) return
    const row = connections?.[provider]
    const device = provider === 'codex' && !isLoopbackPage() && safeShellCommand(row?.device_auth_command)
    let command = device || safeShellCommand(row?.command)
    if (!command || row?.state === 'disabled' || row?.auth === 'not_installed') {
      note.value = t('Could not find the sign-in command for this provider.')
      return
    }
    if (provider === 'opencode' && command.endsWith(' auth login')) {
      const target = integrations.find(id => model.startsWith(`${id}/`))
      if (target) command += ` ${target}`
    }
    const result = await terminal.run(command, { chatId, freshSession: true, paste: true, enter: false, isCurrent })
    if (!isCurrent() || result === 'stale') return
    if (result === 'typed') note.value = t('Review the command in the terminal, then press Enter to run it.')
    else if (result === 'copied') note.value = t('The terminal was not ready, so the command was copied. Paste it into a terminal, review it, then press Enter.')
    else {
      manual.value = command
      note.value = t('Could not reach the terminal or the clipboard. Select the command above and run it on the computer running Ciaobot.')
    }
  } catch {
    note.value = t("Settings → Providers has the provider's sign-in button.")
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="chat-login">
    <button type="button" class="btn-small" :disabled="busy" @click="openLogin"
      :title="t(`Opens this chat's terminal with the command at the prompt. Nothing runs until you press Enter.`)"
    >{{ t('Sign in via terminal') }}</button>
    <code v-if="manual">{{ manual }}</code>
    <span v-if="note" role="status">{{ note }}</span>
  </div>
</template>

<style scoped>
.chat-login { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); margin-top: 6px; }
.chat-login code { overflow-wrap: anywhere; user-select: all; }
.chat-login span { color: var(--fg2); font-size: var(--text-sm); }
@media (pointer: coarse) {
  .chat-login button { min-height: var(--touch); }
}
</style>
