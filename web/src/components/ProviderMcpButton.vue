<script setup lang="ts">
import { ref } from 'vue'
import { t } from '../i18n'
import { useRunInTerminal } from '../composables/useRunInTerminal'
import type { ProviderConnection } from '../lib/types'

// The launch command and the follow-up are the provider row's `mcp_command` and
// `mcp_slash`. The browser never builds either. Settings → Extensions → MCP servers is the only
// place it appears.
const props = defineProps<{
  connection: ProviderConnection
  workspace?: string
  authorize?: () => Promise<boolean>
  isCurrent?: () => boolean
  disabled?: boolean
}>()

const terminal = useRunInTerminal()
const runNote = ref('')
const authorizing = ref(false)
const emit = defineEmits<{ pending: [boolean] }>()

async function openInTerminal() {
  const cmd = props.connection.mcp_command
  if (!cmd || terminal.busy.value || authorizing.value) return
  if (props.disabled || (props.isCurrent && !props.isCurrent())) return
  authorizing.value = true
  emit('pending', true)
  try {
    if (props.authorize && !(await props.authorize())) {
      runNote.value = 'This request changed or could not be authorized.'
      return
    }
    const result = await terminal.run(cmd, { followUp: props.connection.mcp_slash, workspace: props.workspace, isCurrent: props.isCurrent })
    runNote.value = result === 'typed'
    ? ''
    : result === 'stale'
      ? 'This request changed; no further terminal input was sent.'
    : result === 'copied'
      ? 'The terminal was not ready, so the command was copied. Paste it into a terminal on the computer running Ciaobot.'
      : 'Could not reach the terminal or the clipboard. Run the command in a terminal on the computer running Ciaobot.'
  } finally {
    authorizing.value = false
    emit('pending', false)
  }
}
</script>

<template>
  <div v-if="connection.mcp_command" class="mcp-open">
    <button class="btn-small" type="button" :disabled="terminal.busy.value || authorizing || disabled" @click="openInTerminal">
      {{ t('Open MCP settings in {provider}').replace('{provider}', () => connection.label || connection.name) }}
    </button>
    <p v-if="runNote" class="mcp-open-note" role="status">{{ t(runNote) }}</p>
  </div>
</template>

<style scoped>
.mcp-open {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-2);
  margin-top: var(--space-3);
}
.mcp-open-note {
  margin: 0;
  color: var(--fg2);
  font-size: var(--text-sm);
}
.mcp-open button:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}
@media (pointer: coarse) {
  .mcp-open .btn-small { min-height: 44px; min-width: 44px; }
}
</style>
