<template>
  <div class="turn-timing">
    <dl>
      <template v-for="[label, duration] in rows" :key="label">
        <dt>{{ label }}</dt><dd>{{ duration }}</dd>
      </template>
      <template v-if="local != null">
        <dt>{{ t('First text render on this device (estimate)') }}</dt><dd>{{ formatDuration(local) }}</dd>
      </template>
    </dl>
    <span v-if="rows.length > 1">{{ t('Server timings can overlap.') }}</span>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { t } from '../i18n'
import { formatDuration } from '../lib/elapsedTime'
import type { TurnTiming } from '../lib/types'

const props = defineProps<{ server?: TurnTiming; local?: number }>()
const rows = computed(() => {
  const result: [string, string][] = []
  const add = (key: keyof TurnTiming, label: string) => {
    const ms = props.server?.[key]
    if (ms != null) result.push([label, formatDuration(ms)])
  }
  add('context_ms', t('Context'))
  add('memory_ms', t('Memory'))
  add('provider_init_ms', t('Provider setup'))
  add('first_text_ms', t('Time to first text'))
  add('stream_ms', t('Response stream'))
  add('tools_ms', t('Tool calls'))
  add('total_ms', t('Server total'))
  return result
})
</script>

<style scoped>
.turn-timing {
  align-self: flex-end;
  max-width: min(100%, 24rem);
  font-size: var(--text-sm);
  color: var(--fg2);
  overflow-wrap: anywhere;
}
dl {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 4px 16px;
  margin: 8px 0;
}
dd { margin: 0; text-align: right; font-variant-numeric: tabular-nums; }
span { font-size: var(--text-xs); }
</style>
