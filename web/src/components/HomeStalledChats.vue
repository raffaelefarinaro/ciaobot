<script setup lang="ts">
/** One decision for several chats that went silent together, such as when the disk filled up. */
import { computed, ref } from 'vue'
import { formatLocale, t } from '../i18n'
import type { ChatInfo } from '../lib/types'
import { continueStalledChat } from '../lib/continueStalledChat'
import { useProjectStore } from '../stores/projects'

const props = defineProps<{ chats: ChatInfo[] }>()
const store = useProjectStore()
// A chat with a step still open may only be slow: leave that one to its own card.
const silent = computed(() => props.chats.filter(({ chat_id }) => store.chatStalled(chat_id)?.step_open === false))
const disk = computed(() => {
  const states = silent.value.map(chat => store.chatStalled(chat.chat_id)?.disk)
  return states.includes('full') ? 'full' : states.includes('was_full') ? 'was_full' : ''
})
const total = ref(0)
const done = ref(0)
const n = (value: number) => value.toLocaleString(formatLocale.value)

async function restartAll() {
  const ids = silent.value.map(chat => chat.chat_id)
  if (total.value || !ids.length) return
  total.value = ids.length
  done.value = 0
  // One at a time: each stop may wait for its agent process to close.
  for (const id of ids) {
    if (store.chatStalled(id)) await continueStalledChat(store, id)
    done.value++
  }
  total.value = 0
}
</script>

<template>
  <section v-if="total || silent.length > 1" class="card stalled-chats" role="status">
    <h3>{{ t('{n} chats stopped responding').replace('{n}', n(total || silent.length)) }}</h3>
    <p v-if="disk === 'full'">{{ t('The disk is full. Free some space, then continue.') }}</p>
    <p v-else>
      <template v-if="disk === 'was_full'">{{ t('The disk filled up while they were working, so their last steps may not have been saved.') }}</template>
      {{ t('Each chat is stopped, then asked to check its last steps and carry on.') }}
    </p>
    <div>
      <button type="button" class="btn-primary" :disabled="Boolean(total) || disk === 'full'" @click="restartAll">
        {{ total ? t('Restarting {done} of {n}…').replace('{done}', n(Math.min(done + 1, total))).replace('{n}', n(total)) : t('Stop and continue all') }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.stalled-chats { min-width: 0; margin-block: var(--space-3); color: var(--fg); overflow-wrap: anywhere; }
h3 { margin: 0; font-size: var(--text-base); text-wrap: balance; }
p { margin: 0; max-width: 70ch; color: var(--fg2); font-size: var(--text-sm); line-height: 1.5; }
@media (pointer: coarse) { button { min-height: var(--touch); } }
</style>
