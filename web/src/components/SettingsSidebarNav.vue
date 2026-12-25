<template>
  <nav class="settings-nav-list" :class="{ mobile }" :aria-label="t('Settings sections')">
    <h2 v-if="!mobile" class="nav-title">{{ t('Settings') }}</h2>
    <div class="search-header">
      <label class="settings-search">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <circle cx="10" cy="10" r="7" /><path d="m15 15 6 6" />
        </svg>
        <input ref="search" v-model="query" type="search" :placeholder="t('Search settings')" :aria-label="t('Search settings')" @keydown.esc.stop="query = ''" />
      </label>
    </div>
    <div v-for="group in groups" :key="group.id" class="settings-nav-group" role="group" :aria-labelledby="`${uid}-${group.id}`">
      <h2 :id="`${uid}-${group.id}`" class="settings-nav-heading" :data-workspace-color="group.id === 'workspace' ? color : undefined">
        <span v-if="group.id === 'workspace' && mark" class="workspace-scope-mark" aria-hidden="true">{{ mark }}</span>
        {{ group.title }}
      </h2>
      <RouterLink v-for="entry in group.items" :key="entry.to + entry.selector + entry.hit" v-slot="{ href, navigate }" :to="entry.to" custom>
        <a :href="href" class="settings-nav-item" :class="{ active: !filter && !mobile && current === entry.id }"
          :aria-current="!filter && !mobile && current === entry.id ? 'page' : undefined" @click="activate($event, navigate, entry.id, entry.selector)">
          <AppIcon :name="entry.icon" :size="18" />
          <span>{{ entry.hit || entry.label }}<small v-if="entry.hit">{{ group.title }} › {{ entry.label }}</small></span>
          <small v-if="entry.id === 'health' && healthSignal" class="health">{{ healthSignal }}</small>
          <AppIcon v-if="mobile" name="chevron" />
        </a>
      </RouterLink>
      <template v-if="group.id === 'help'">
        <a v-for="entry in resources" :key="entry.href" :href="entry.href" class="settings-nav-item" target="_blank" rel="noopener noreferrer">
          <AppIcon name="external-link" />{{ entry.label }}
        </a>
      </template>
    </div>
    <p v-if="!groups.length" role="status">{{ t('No matching settings.') }}</p>
  </nav>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, shallowRef, ref, useId, watch } from 'vue'
import { RouterLink, useRoute } from 'vue-router'
import { t } from '../i18n'
import { isDesktopClient, isPhone } from '../lib/pwaPlatform'
import { dictationHandler, hasVoiceModels } from '../lib/voiceModelBridge'
import { SETTINGS_NAV_GROUPS, SETTINGS_RESOURCES, settingsSection } from '../lib/settingsNav'
import { useHousekeepingStore } from '../stores/housekeeping'
import { useProjectStore } from '../stores/projects'
import type { MacAppSettings } from '../lib/macAppSettings'
import type { SearchIndex } from '../lib/settingsSearch'
import AppIcon from './AppIcon.vue'

const props = defineProps<{ label: string; mark?: string; color?: string; mobile?: boolean }>()
const uid = useId()
const route = useRoute()
const current = computed(() => settingsSection(route.path, route.hash).id)
const query = ref('')
const search = ref<HTMLInputElement>()
let origin: HTMLElement | null = null
function restoreFocus() {
  if (origin?.isConnected) origin.focus()
  else search.value?.focus()
}
defineExpose({ restoreFocus })

let releaseTarget: (() => void) | undefined
function cancelFocus() {
  releaseTarget?.()
  releaseTarget = undefined
}
const projects = useProjectStore()
watch([() => route.fullPath, () => projects.activeWorkspace], cancelFocus, { flush: 'sync' })
onBeforeUnmount(cancelFocus)
async function activate(event: MouseEvent, navigate: (event: MouseEvent) => Promise<unknown>, id: string, selector?: string) {
  if (event.defaultPrevented || event.button || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return
  cancelFocus()
  const link = event.currentTarget as HTMLElement
  origin = link
  await navigate(event)
  await nextTick()
  if (current.value !== id || (id === 'health' && !selector)) return
  if (!selector && event.detail !== 0) return
  const pane = document.querySelector<HTMLElement>(`.settings-main[data-section="${id}"]`)
  const heading = pane?.querySelector('h1')
  if (!pane || !heading) return
  const active = document.activeElement
  if (active !== document.body && active !== heading && active?.id !== 'workspace-health' && active !== link && active !== search.value) return
  heading.focus({ preventScroll: true })
  if (!selector) {
    heading.scrollIntoView?.({ block: 'start' })
    return
  }
  releaseTarget = catalog.value?.focusSetting(pane, heading, selector)
}

// Keep the control catalogue out of Home and chat. The destination list is
// usable even if loading the detailed Settings chunk fails.
const catalog = shallowRef<typeof import('../lib/settingsSearch')>()
const mac = shallowRef<MacAppSettings | null>(null)
const visit = new AbortController()
onMounted(() => {
  void import('../lib/settingsSearch').then(module => {
    catalog.value = module
    module.observeMacControls(value => { mac.value = value }, visit.signal)
  }).catch(() => {})
})
onBeforeUnmount(() => visit.abort())
const controls = computed<SearchIndex>(() => catalog.value?.settingsControls(mac.value) ?? {})
const filter = computed(() => query.value.trim().toLocaleLowerCase())
watch([() => filter.value && catalog.value?.detailControls.value, () => projects.activeWorkspace], ([details], _, cleanup) => {
  if (!details) return
  const timer = setTimeout(details.load, 180)
  cleanup(() => clearTimeout(timer))
}, { flush: 'sync' })
function matches(text: string) {
  return filter.value.split(/\s+/).every(word => text.toLocaleLowerCase().includes(word))
}
const resources = computed(() => SETTINGS_RESOURCES.filter(entry => matches(entry.label)))
const groups = computed(() => SETTINGS_NAV_GROUPS.map(group => {
  const title = group.id === 'workspace' && props.label ? `${group.label} · ${props.label}` : group.label
  const items = group.items.flatMap(entry => {
    if (entry.id === 'mac' && !isDesktopClient()) return []
    if (entry.id === 'keyboard' && isPhone()) return []
    if (entry.id === 'voice' && !hasVoiceModels() && !dictationHandler()) return []
    if (filter.value) {
      const hits = (controls.value[entry.id] ?? []).flatMap(([key, selector, aliases]) => {
        const hit = t(key)
        return matches(`${hit} ${key} ${aliases ?? ''}`) ? [{ ...entry, hit, selector }] : []
      })
      if (hits.length) return hits
      if (!matches(`${title} ${entry.label} ${entry.name}`)) return []
    }
    return [{ ...entry, hit: '', selector: '' }]
  })
  return { id: group.id, title, items }
}).filter(group => group.items.length || (group.id === 'help' && resources.value.length)))
const housekeeping = useHousekeepingStore()
const healthSignal = computed(() => {
  const count = housekeeping.healthIssueCount
  if (count) return count === 1 ? t('1 health issue') : `${count} ${t('health issues')}`
  return undefined
})
</script>

<style scoped>
.settings-nav-list { padding: 8px 14px 24px; min-width: 0; }
.nav-title { margin: 0 10px 14px; font-size: var(--text-lg); }
.search-header {
  position: sticky;
  top: 0;
  z-index: 1;
  padding-block: 6px;
  margin-block: -6px;
  background: var(--bg2);
}
.mobile .search-header { background: var(--bg); }
.settings-search {
  display: flex;
  align-items: center;
  gap: 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg);
  color: var(--fg2);
  padding: 0 12px;
  min-height: 44px;
}
.settings-search:focus-within { outline: 2px solid var(--accent); }
.settings-search input {
  flex: 1;
  min-width: 0;
  border: 0;
  padding: 0;
  outline: none;
  font: inherit;
  font-size: max(16px, 1em);
  color: var(--fg);
  background: transparent;
}
.settings-search input::placeholder { color: var(--fg2); }
.settings-nav-heading {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 22px 10px 6px;
  font: 600 var(--text-sm)/1.3 var(--font);
  color: var(--fg2);
  overflow-wrap: anywhere;
}
.workspace-scope-mark { color: var(--accent); }
.settings-nav-item {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: var(--touch);
  scroll-margin-top: 60px;
  padding: 2px 10px;
  border-radius: 7px;
  font-size: var(--text-base);
  color: var(--fg);
  text-decoration: none;
  overflow-wrap: anywhere;
}
.settings-nav-item span:first-of-type { flex: 1; }
.settings-nav-item svg, small { display: block; color: var(--fg2); }
.settings-nav-item:hover, .settings-nav-item.active { background: var(--bg3); }
.settings-nav-item.active, .settings-nav-item.active svg { color: var(--fg); }
.settings-nav-item:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.settings-nav-item + .settings-nav-item { margin-top: 2px; }
.health { color: var(--warning); max-width: 42%; }
.mobile { flex: 1; overflow: auto; padding: 14px 20px 40px; }
.mobile .settings-nav-item { min-height: var(--touch); border-bottom: 1px solid var(--border); border-radius: 0; font-size: inherit; }
.mobile .settings-nav-heading { color: var(--accent); }
@media (pointer: fine) { .settings-nav-list:not(.mobile) .settings-nav-item { min-height: 36px; } }
</style>
