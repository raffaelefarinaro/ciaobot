<script setup lang="ts">
import { t } from '../../i18n'
import { onMounted, onBeforeUnmount, ref } from 'vue'
import { api } from '../../lib/api'
import { useProjectStore } from '../../stores/projects'
import ProviderMcpButton from '../ProviderMcpButton.vue'
import type { ChatAction, HostTerminalCapabilities, ProviderConnection } from '../../lib/types'

const props = defineProps<{ chatId: string; action: ChatAction; disabled?: boolean }>()
const emit = defineEmits<{ pending: [boolean] }>()
const store = useProjectStore()
const connection = ref<ProviderConnection | null>(null)
const host = ref(false)
const loaded = ref(false)
let disposed = false

function current() {
  return !disposed && !props.disabled && (store.chatActions[props.chatId] ?? [])
    .some(a => a.id === props.action.id && a.kind === 'provider_settings' && a.state === 'open')
}

async function authorize() {
  if (!current()) return false
  try {
    const result = await store.startChatAction(props.chatId, props.action.id, { step: 'authorize_launch' })
    return !!result && result.id === props.action.id && current()
  } catch {
    return false
  }
}

onMounted(async () => {
  if (props.action.params.destination !== 'cli_mcp') return
  try {
    const [capabilities, providers] = await Promise.all([
      api.get<HostTerminalCapabilities>('/api/host/terminal'),
      api.get<{ connections: Record<string, ProviderConnection> }>('/api/settings/providers'),
    ])
    host.value = capabilities.reason !== 'not_on_host'
    connection.value = providers.connections?.[props.action.params.provider] ?? null
  } catch {
    host.value = false
  } finally {
    loaded.value = true
  }
})
onBeforeUnmount(() => { disposed = true })
</script>

<template>
  <a v-if="action.params.destination === 'claude_hosted_connectors'"
    class="needs-you-btn needs-you-btn--primary"
    href="https://claude.ai/settings/connectors" target="_blank" rel="noopener noreferrer"
    :aria-disabled="disabled || undefined" @click="disabled && $event.preventDefault()"
  >{{ t('Open Claude.ai account settings') }}</a>
  <template v-else>
    <p v-if="!loaded">{{ t('Checking available settings…') }}</p>
    <p v-else-if="!host">{{ t('Continue on the computer running Ciaobot.') }}</p>
    <ProviderMcpButton v-else-if="connection?.mcp_command" :connection="connection"
      :workspace="action.params.workspace" :authorize="authorize" :is-current="current" :disabled="disabled"
      @pending="emit('pending', $event)" />
    <p v-else>{{ t('Provider MCP settings are unavailable. Open Settings → Extensions → MCP servers on the computer running Ciaobot.') }}</p>
  </template>
</template>
