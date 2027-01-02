<script setup lang="ts">
/**
 * The decision under a live turn the engine reports as silent. It never acts on
 * its own: a long step can be legitimate, and stopping may leave work half done.
 */
import { computed, ref } from 'vue'
import { t } from '../i18n'
import { formatTime } from '../lib/time'
import { continueStalledChat } from '../lib/continueStalledChat'
import { useProjectStore } from '../stores/projects'
import { vStatusChange } from './workflowMotion'

const props = defineProps<{ chatId: string }>()
const emit = defineEmits<{ busy: [value: boolean] }>()
const store = useProjectStore()
const live = computed(() => store.chatStalled(props.chatId))
const busy = ref(false)
// Keep the card in place while the restart runs: the mark clears as soon as the stop lands.
const held = ref(live.value)
const stalled = computed(() => (busy.value ? held.value : live.value))

async function restart() {
  if (busy.value || !live.value) return
  held.value = live.value
  busy.value = true
  emit('busy', true)
  await continueStalledChat(store, props.chatId)
  busy.value = false
  emit('busy', false)
}
</script>

<template>
  <section v-if="stalled" class="card stalled-turn" role="status">
    <h3>{{ stalled.step_open ? t('This chat may be stuck') : t('This chat stopped responding') }}</h3>
    <p>
      {{ t('Nothing has arrived since {time}.').replace('{time}', formatTime(stalled.since)) }}
      <template v-if="stalled.step_open">{{ t('A step is still open and may just be slow.') }}</template>
      <template v-if="stalled.disk === 'was_full'">{{ t('The disk was full around then, so the last steps may not have been saved.') }}</template>
    </p>
    <p v-if="stalled.disk === 'full'" class="stalled-turn-blocked">{{ t('The disk is full. Free some space, then continue.') }}</p>
    <div class="stalled-turn-actions">
      <button type="button" class="btn-primary" v-status-change="busy" :disabled="busy || stalled.disk === 'full'" @click="restart">{{ busy ? t('Restarting…') : t('Stop and continue') }}</button>
      <button type="button" class="btn-small" :disabled="busy" @click="store.stopChat(chatId)">{{ t('Stop') }}</button>
    </div>
  </section>
</template>

<style scoped>
.stalled-turn { flex: none; min-width: 0; margin-block: var(--space-3); color: var(--fg); overflow-wrap: anywhere; }
h3 { margin: 0; font-size: var(--text-base); text-wrap: balance; }
p { margin: 0; max-width: 70ch; color: var(--fg2); font-size: var(--text-sm); line-height: 1.5; }
.stalled-turn-blocked { color: var(--fg); }
.stalled-turn-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
@media (pointer: coarse) { .stalled-turn-actions button { min-height: var(--touch); } }
</style>
