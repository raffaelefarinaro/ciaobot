<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { formatLocale, t } from '../i18n'
import { formatRelative } from '../lib/elapsedTime'
import type { OpenUsageAccount, useOpenUsage } from '../stores/openUsage'
import OpenUsageLogo from './OpenUsageLogo.vue'
import SkeletonLoader from './SkeletonLoader.vue'

const props = defineProps<{ usage: ReturnType<typeof useOpenUsage>; compact?: boolean }>()
const sourceName = 'OpenUsage'
const now = ref(new Date())
let timer: number
onMounted(() => { timer = window.setInterval(() => { now.value = new Date() }, 60_000) })
onBeforeUnmount(() => window.clearInterval(timer))

const windows = computed(() => [
  { key: 'session', label: t('Session') },
  { key: 'weekly', label: t('Weekly') },
] as const)
const accounts = computed(() => props.compact && !props.usage.prefs?.home ? [] : props.usage.visibleAccounts)
const stale = computed(() => accounts.value.filter(account => account.stale))
const groups = computed(() => {
  const result: OpenUsageAccount[][] = []
  for (let i = 0; i < accounts.value.length; i += 3) result.push(accounts.value.slice(i, i + 3))
  return result
})
const pending = computed(() => !props.usage.prefsError && (!props.usage.prefs ||
  (props.usage.loading && !accounts.value.length)))
const message = computed(() => {
  if (props.usage.prefsError) return t('Could not load usage settings.')
  if (props.usage.error || (props.usage.prefs && !props.usage.prefs.installed)) {
    return t('Couldn’t read usage. Check that OpenUsage is available on your Mac.')
  }
  if (pending.value) return ''
  if (!accounts.value.length) return props.usage.accounts.length
    ? t('Choose accounts in Settings to see usage remaining.')
    : t('No readings yet. Add or refresh an account in OpenUsage on your Mac.')
  return stale.value.length ? t('Refresh OpenUsage on your Mac.') : ''
})
type Reading = OpenUsageAccount['session']
function percent(reading: Reading) {
  return reading ? (reading.remaining / 100).toLocaleString(formatLocale.value, { style: 'percent' }) : '—'
}
function low(reading: Reading) {
  return reading !== null && reading.remaining <= 10
}
function reset(iso: string | null) {
  if (!iso || !Number.isFinite(Date.parse(iso))) return t('Reset time unavailable')
  return t('Resets {time}').replace('{time}', new Date(iso).toLocaleString(formatLocale.value, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  }))
}
function freshness(account: OpenUsageAccount) {
  const age = formatRelative(account.fetched_at, now.value)
  return account.stale || props.usage.error
    ? [t('Out of date'), age].filter(Boolean).join(' · ')
    : t('Updated {age}').replace('{age}', age)
}
const summary = computed(() => [t('Usage remaining'), t('Details'), t('Open Usage'), ...accounts.value.map(account => {
  const values = windows.value.map(({ key, label }) => {
    const reading = account[key]
    return `${label}: ${reading ? percent(reading) : t('Not reported')}${low(reading) ? ` (${t('Low')})` : ''}`
  })
  return `${account.label}: ${values.join(', ')}`
})].join('. '))
</script>

<template>
  <section class="open-usage" :class="{ compact }" :aria-label="t('Usage remaining')">
    <div v-if="!compact || !accounts.length" class="heading">
      <h3 class="rail-title">{{ t('Usage remaining') }}</h3>
      <router-link v-if="!compact" to="/settings#home-usage">{{ t('Manage') }}</router-link>
      <router-link v-else to="/stats?range=today">{{ t('Details') }}</router-link>
    </div>
    <SkeletonLoader v-if="pending" variant="custom" :label="t('Checking OpenUsage…')">
      <div v-if="compact" class="mini">
        <span v-for="n in 12" :key="n" class="sk-line"></span>
      </div>
      <div v-else v-for="n in 3" :key="n" class="account">
        <span class="identity sk-line"></span>
        <div v-for="window in windows" :key="window.key" class="window">
          <span class="sk-line"></span><span class="sk-line sk-line--sub"></span>
        </div>
      </div>
    </SkeletonLoader>
    <router-link v-else-if="compact && accounts.length" class="overview"
      :aria-label="summary" to="/stats?range=today">
      <span class="heading">
        <span class="rail-title">{{ t('Usage remaining') }}</span>
        <span class="detail">{{ t('Details') }} ›</span>
      </span>
      <span v-for="group in groups" :key="group[0].key" class="mini"
        :style="{ '--count': group.length }">
        <span></span>
        <OpenUsageLogo v-for="account in group" :key="account.key" :account="account" compact />
        <template v-for="{ key, label } in windows" :key="key">
          <span class="label">{{ label }}</span>
          <b v-for="account in group" :key="account.key" :class="{ low: low(account[key]) }">{{ percent(account[key]) }}</b>
        </template>
      </span>
    </router-link>
    <template v-else-if="!compact && accounts.length">
      <div class="source">{{ sourceName }}</div>
      <div v-for="account in accounts" :key="account.key" class="account">
        <div class="identity">
          <OpenUsageLogo :account="account" />
          <small :class="{ stale: account.stale || usage.error }">{{ freshness(account) }}</small>
        </div>
        <div v-for="{ key, label } in windows" :key="key" class="window" :class="{ low: low(account[key]) }">
          <div class="line">{{ label }} <b>{{ low(account[key]) ? `${t('Low')} ` : '' }}{{ percent(account[key]) }}</b></div>
          <template v-if="account[key]">
            <span class="track" aria-hidden="true"><span :style="{ width: `${account[key].remaining}%` }"></span></span>
            <small>{{ reset(account[key].resets_at) }}</small>
          </template>
          <small v-else>{{ t('Not reported') }}</small>
        </div>
      </div>
    </template>
    <div v-if="message" class="notice">
      <div role="status">
        <template v-if="compact">
          <div v-for="account in usage.error ? accounts : stale" :key="account.key" class="stale">{{ account.label }}: {{ freshness(account) }}</div>
        </template>
        {{ message }}
      </div>
      <button v-if="usage.prefsError || usage.error || !usage.accounts.length || stale.length"
        type="button" :disabled="usage.loading" @click="usage.retry()">
        {{ stale.length && !usage.error ? t('Check again') : t('Try again') }}
      </button>
      <router-link v-else-if="compact" to="/settings#home-usage">{{ t('Manage') }}</router-link>
    </div>
  </section>
</template>

<style scoped>
.open-usage {
  min-width: 0;
  margin-bottom: var(--space-5);
  padding: 0 var(--space-4);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--bg2);
  color: var(--fg);
  font-size: var(--text-base);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.compact { margin: var(--space-2) 0 0; padding: 0; border: none; background: none; }
.heading { min-height: var(--touch); }
.detail { color: var(--fg2); }
.heading, .line, .notice { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); flex-wrap: wrap; }
.rail-title { margin: 0; }
a, button { color: var(--fg2); font: inherit; background: none; border: none; padding: 0; cursor: pointer; }
a, .notice button { display: inline-flex; align-items: center; min-height: var(--touch); min-width: var(--touch); text-decoration: underline; text-underline-offset: 3px; }
a:hover, .notice button:enabled:hover { color: var(--accent); }
button:disabled { color: var(--fg3); cursor: not-allowed; }
a:focus-visible, button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.overview { display: block; width: 100%; color: inherit; text-decoration: none; border-radius: var(--radius-sm); }
.overview:hover { background: var(--bg3); }
.mini {
  display: grid;
  grid-template-columns: minmax(0, 32%) repeat(var(--count, 3), minmax(0, 1fr));
  grid-auto-rows: minmax(1.45em, auto);
  gap: 3px 4px;
  align-items: center;
  padding-block: var(--space-1);
  font-size: var(--text-sm);
}
.mini + .mini { margin-top: var(--space-2); border-top: 1px solid var(--border); }
.mini .sk-line { width: 65%; justify-self: center; }
.mini b { text-align: center; }
.label { text-align: start; color: var(--fg2); }
b { font-weight: 600; }
.mini .low { text-decoration: underline dotted; text-underline-offset: 3px; }
.mini .low, .low b, .stale { color: var(--error-text); }
.account { display: grid; grid-template-columns: 1fr 1.25fr 1.25fr; gap: var(--space-5); align-items: center; padding-block: var(--space-3); border-top: 1px solid var(--border); }
.identity, .window { display: grid; min-width: 0; gap: var(--space-2); }
.window { align-content: start; align-self: stretch; min-height: 4.2em; }
.source, small, .notice { color: var(--fg2); font-size: var(--text-sm); }
.source, .notice { padding-bottom: var(--space-2); }
.notice > div { flex: 1 1 12em; }
.track { display: block; background: var(--border); border-radius: var(--radius-pill); height: 6px; overflow: hidden; }
.track span { display: block; height: 100%; border-radius: inherit; background: var(--accent); }
.low .track span { background: var(--error-text); }
@container chat-pane (max-width: 600px) {
  .account { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-3); }
  .identity { grid-column: 1 / -1; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; }
}
</style>
