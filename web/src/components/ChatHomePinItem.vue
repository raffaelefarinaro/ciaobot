<script setup lang="ts">
import { computed } from 'vue'
import { DropdownMenuItem } from 'reka-ui'
import { useHomePinOrder } from '../composables/useHomePinOrder'
import { useProjectStore } from '../stores/projects'
import { t } from '../i18n'
import type { ChatInfo } from '../lib/types'

const props = defineProps<{ chat: ChatInfo }>()
const store = useProjectStore()
const workspace = store.activeWorkspace
const { keys, setPinned } = useHomePinOrder(workspace)
const key = computed(() => `chat:${props.chat.chat_id}`)
const pinned = computed(() => keys.value.has(key.value))
const eligible = computed(() => {
  const chat = props.chat
  return workspace && workspace === store.activeWorkspace && !chat.archived && chat.local !== false
    && store.projectFor(chat.chat_id)?.workspace === workspace
    && store.activeChatsAll.some(c => c.chat_id === chat.chat_id)
})
function toggle() {
  if (eligible.value) setPinned(key.value, !pinned.value)
}
</script>

<template>
  <DropdownMenuItem v-if="eligible" as-child @select="toggle">
    <button type="button">
      <slot :label="pinned ? t('Unpin from Home') : t('Pin to Home')" />
    </button>
  </DropdownMenuItem>
</template>
