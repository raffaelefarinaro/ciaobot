<template>
  <div class="home-resource-alert" aria-live="polite" aria-atomic="true">
    <HomeResourceReading v-if="snapshot" :snapshot="snapshot" />
  </div>
</template>

<script setup lang="ts">
import { defineAsyncComponent, onBeforeUnmount, onMounted, shallowRef } from 'vue'
import { api } from '../lib/api'
import type { Snapshot } from './HomeResourceReading.vue'

// Only load the row and its formatters on a resource alert.
const HomeResourceReading = defineAsyncComponent(() => import('./HomeResourceReading.vue'))
const snapshot = shallowRef<Snapshot | null>(null)
const resources = new Set(['cpu_high', 'memory_high', 'disk_low'])
// Match Settings → Server health. Push incidents are opt-in and carry no readings.
const POLL_MS = 30_000
let timer: ReturnType<typeof setTimeout> | undefined
let request: AbortController | undefined
function stop() {
  clearTimeout(timer)
  request?.abort()
}
async function refresh() {
  stop()
  if (document.visibilityState === 'hidden') return
  request = new AbortController()
  const { signal } = request
  let data: Snapshot | null = null
  try {
    data = await api.get<Snapshot>('/api/server/health', signal)
  } catch { /* A failed read cannot confirm an active warning. */ }
  if (signal.aborted) return
  snapshot.value = data && Array.isArray(data.alerts) && data.alerts.some(code => resources.has(code)) ? data : null
  timer = setTimeout(refresh, POLL_MS)
}
onMounted(() => {
  document.addEventListener('visibilitychange', refresh)
  void refresh()
})
onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', refresh)
  stop()
})
</script>
