<template>
  <router-link v-if="state === 'linked'" class="cd-row cd-row--link"
    :to="{ path: memorySectionPath('queue'), query: { section: 'unsure', discussion: chatId, workspace } }">
    <AppIcon class="cd-icon" name="spark" />
    <span class="cd-main">
      <span class="cd-primary">{{ t('Open finding') }}</span>
      <span class="cd-detail">{{ t('Unsure discussion') }}</span>
    </span>
    <span class="cd-trail" aria-hidden="true"><AppIcon name="arrow" /></span>
  </router-link>
  <div v-else class="cd-row">
    <AppIcon class="cd-icon" name="spark" />
    <span class="cd-main">
      <span class="cd-primary">{{ t('Unsure discussion') }}</span>
      <span v-if="!archived" class="cd-detail" role="status">
        {{ state === 'checking' ? t('Checking the original finding…')
          : state === 'unavailable' ? t('Could not check the original finding')
            : t('Original finding no longer linked') }}
      </span>
    </span>
  </div>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'
import { memorySectionPath } from '../stores/memoryMap'
import { readUnsureList } from '../stores/unsure'

const props = defineProps<{ chatId: string; workspace: string; archived: boolean }>()
const state = ref<'checking' | 'linked' | 'unlinked' | 'unavailable'>('checking')

watch(() => [props.chatId, props.workspace, props.archived] as const, async ([id, workspace, archived], _, onCleanup) => {
  state.value = workspace ? 'checking' : 'unavailable'
  if (!workspace || archived) return
  let current = true
  onCleanup(() => { current = false })
  try {
    const list = await readUnsureList(workspace)
    if (current) state.value = list.items.some(item => item.discussion_chat_id === id) ? 'linked' : 'unlinked'
  } catch {
    if (current) state.value = 'unavailable'
  }
}, { immediate: true })
</script>

<style scoped src="./chatDetails.css"></style>
