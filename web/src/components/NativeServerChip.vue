<template>
  <button
    v-if="server || homePicker"
    data-haptic="none"
    type="button"
    class="server-chip touch-hit"
    :class="{ 'server-chip--compact': compact, 'server-chip--home': homePicker && !compact }"
    :aria-label="label"
    @click="openNativeServerSwitcher()"
  >
    <span v-if="server && (!homePicker || compact)" class="server-tile" :style="{ '--tile': server.tint }" aria-hidden="true">{{ server.monogram }}</span>
    <template v-if="!compact">
      <span class="server-name">{{ server?.label ?? (savedName || t('Servers')) }}</span>
      <span v-if="server" class="server-dot" :class="`server-dot--${server.status}`" aria-hidden="true" />
      <svg class="server-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
    </template>
    <span v-if="server && server.othersNeedYou > 0" class="server-others" aria-hidden="true" />
  </button>
</template>

<script setup lang="ts">
// The iOS app has no bar of its own: this chip says which server the page
// belongs to and opens the app's native switcher. Renders nothing elsewhere.
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { t } from '../i18n'
import { NATIVE_SERVER_EVENT, nativeServer, nativeServerLabel, openNativeServerSwitcher } from '../lib/pwaPlatform'

const props = defineProps<{ compact?: boolean, homePicker?: boolean }>()

const server = ref(nativeServer())
const savedName = ref('')
let revision = 0
async function refresh() {
  server.value = nativeServer()
  const request = ++revision
  if (!props.homePicker || server.value) return
  const name = await nativeServerLabel()
  if (request === revision) savedName.value = name
}
onMounted(() => {
  window.addEventListener(NATIVE_SERVER_EVENT, refresh)
  void refresh()
})
onBeforeUnmount(() => window.removeEventListener(NATIVE_SERVER_EVENT, refresh))

const STATUS_WORDS = { live: 'connected', connecting: 'connecting', offline: 'offline', signedOut: 'not signed in' } as const

const label = computed(() => {
  const s = server.value
  if (!s) {
    return savedName.value
      ? t('Server: {name}. Switch server').replace('{name}', () => savedName.value)
      : t('Switch server')
  }
  const values: Record<string, string> = {
    name: s.label, status: t(STATUS_WORDS[s.status]), n: String(s.othersNeedYou),
  }
  return (s.othersNeedYou > 0
    ? t('Server: {name}, {status}, {n} waiting on other servers. Switch server')
    : t('Server: {name}, {status}. Switch server')).replace(/\{(name|status|n)\}/g, (_, key) => values[key])
})
</script>

<style scoped>
.server-chip {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
  max-width: 100%;
  min-height: 36px;
  padding: 4px 10px 4px 4px;
  border: 0;
  border-radius: 12px;
  background: color-mix(in srgb, var(--fg) 6%, transparent);
  color: var(--fg);
  font: inherit;
  cursor: pointer;
}
.server-chip:not(.server-chip--compact) {
  box-sizing: border-box;
  min-height: 44px;
  margin: 0;
}
.server-chip:active { background: color-mix(in srgb, var(--fg) 11%, transparent); }
.server-chip:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.server-chip--compact {
  padding: 4px;
  background: transparent;
}
.server-tile {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 26px;
  height: 26px;
  border-radius: 7px;
  background: var(--tile);
  /* The tile colours are all light-to-mid; the app canvas ink reads on every one. */
  color: #1a1a2e;
  font-size: 13px;
  font-weight: 700;
}
.server-chip--home { padding-inline: 10px; }
.server-chip--home .server-others { left: 1px; }
.server-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-base);
  font-weight: 600;
}
.server-dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--fg3);
}
.server-dot--live { background: var(--success); }
.server-dot--offline { background: var(--warning); }
.server-chevron { flex: none; color: var(--fg3); }
.server-others {
  position: absolute;
  top: 1px;
  left: 25px;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 0 2px var(--bg);
}
</style>
