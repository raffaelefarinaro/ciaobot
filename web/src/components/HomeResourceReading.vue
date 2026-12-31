<template>
  <RouterLink v-if="warning" class="docked-row" to="/settings/advanced"
    :title="t('Server health')">
    <span class="docked-row-title">
      <AppIcon name="warning" :size="15" />{{ warning.title }}<AppIcon name="chevron" :size="14" />
    </span>
    <span class="docked-row-detail">{{ warning.host }} · {{ warning.reading }}</span>
  </RouterLink>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { RouterLink } from 'vue-router'
import { formatLocale, t } from '@/i18n'
import AppIcon from './AppIcon.vue'

interface Usage { used: number; total: number }
export interface Snapshot {
  platform: string
  alerts: string[]
  cpu_percent: number | null
  memory: Usage | null
  disk: Usage | null
}

function validUsage(pair: Usage | null): pair is Usage {
  return !!pair && Number.isFinite(pair.used) && Number.isFinite(pair.total)
    && pair.total > 0 && pair.used >= 0 && pair.used <= pair.total
}

function freeSpace(bytes: number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  let unit = 0
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024
    unit++
  }
  const size = bytes.toLocaleString(formatLocale.value, { maximumFractionDigits: 1 })
  return t('{size} free').replace('{size}', `${size} ${units[unit]}`)
}

const props = defineProps<{ snapshot: Snapshot }>()
const warning = computed(() => {
  const { platform, alerts, cpu_percent: cpu, memory, disk } = props.snapshot
  if (platform !== 'macos' && platform !== 'linux') return
  const host = platform === 'macos' ? 'Mac' : t('Server')
  // Server health supplies active codes, not severity. All three have the
  // same threshold; rank by utilisation, preferring CPU then memory for ties.
  const candidates: { title: string; reading: string; percent: number }[] = []
  if (alerts.includes('cpu_high') && typeof cpu === 'number' && cpu >= 0 && cpu <= 100) {
    candidates.push({ title: t('High CPU usage'), reading: `${t('CPU')} ${Math.round(cpu)}%`, percent: cpu })
  }
  if (alerts.includes('memory_high') && validUsage(memory)) {
    const percent = memory.used * 100 / memory.total
    candidates.push({ title: t('High memory usage'), reading: `${t('Memory')} ${Math.round(percent)}%`, percent })
  }
  if (alerts.includes('disk_low') && validUsage(disk)) {
    candidates.push({ title: t('Low disk space'), reading: freeSpace(disk.total - disk.used), percent: disk.used * 100 / disk.total })
  }
  const top = candidates.sort((a, b) => b.percent - a.percent)[0]
  if (top) return { host, ...top }
})

</script>

<style scoped>
.home-resource-alert .docked-row {
  padding-block: 10px;
  border-bottom: 0;
}
@container chat-pane (width > 700px) {
  .home-resource-alert .docked-row { border-top: 1px solid var(--border); }
}
@container chat-pane (max-width: 700px) {
  .home-resource-alert .docked-row { border-bottom: 1px solid var(--border); }
}
.home-resource-alert .docked-row-title {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--warning);
}
.docked-row-title svg { flex: none; }
.docked-row-title svg:last-child { margin-inline-start: auto; }
</style>
