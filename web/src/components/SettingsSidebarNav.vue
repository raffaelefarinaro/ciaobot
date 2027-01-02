<template>
  <nav ref="list" class="settings-nav-list" :class="{ mobile }" :aria-label="t('Settings sections')">
    <h2 v-if="!mobile" class="nav-title">{{ t('Settings') }}</h2>
    <div v-for="group in groups" :key="group.id" class="settings-nav-group" role="group" :aria-labelledby="`${uid}-${group.id}`">
      <h2 :id="`${uid}-${group.id}`" class="settings-nav-heading" :data-workspace-color="group.id === 'workspace' ? color : undefined">
        <span v-if="group.id === 'workspace' && mark" class="workspace-scope-mark" aria-hidden="true">{{ mark }}</span>
        {{ group.title }}
      </h2>
      <RouterLink v-for="entry in group.items" :key="entry.id" v-slot="{ href, navigate }" :to="entry.to" custom>
        <a :href="href" class="settings-nav-item" :class="{ active: !mobile && current === entry.id }" :data-section="entry.id"
          :aria-current="!mobile && current === entry.id ? 'page' : undefined" @click="activate($event, navigate, entry.id)">
          <AppIcon :name="entry.icon" :size="18" />
          <span>{{ entry.label }}</span>
          <small v-if="entry.id === 'health' && healthSignal" class="health">{{ healthSignal }}</small>
          <AppIcon v-if="mobile" name="chevron" />
        </a>
      </RouterLink>
      <template v-if="group.id === 'help'">
        <a v-for="entry in SETTINGS_RESOURCES" :key="entry.href" :href="entry.href" class="settings-nav-item" target="_blank" rel="noopener noreferrer">
          <AppIcon name="external-link" />{{ entry.label }}
        </a>
      </template>
    </div>
  </nav>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, useId } from 'vue'
import { RouterLink, useRoute } from 'vue-router'
import { t } from '../i18n'
import { SETTINGS_RESOURCES, settingsSection, visibleSettingsGroups } from '../lib/settingsNav'
import { useHousekeepingStore } from '../stores/housekeeping'
import AppIcon from './AppIcon.vue'

const props = defineProps<{ label: string; mark?: string; color?: string; mobile?: boolean }>()
const uid = useId()
const route = useRoute()
const current = computed(() => settingsSection(route.path, route.hash).id)
const groups = computed(() => visibleSettingsGroups(props.label))
const list = ref<HTMLElement>()
let pointerSection: string | undefined
/** WebKit can draw a keyboard ring on programmatic focus after a swipe. */
function restoreFocus(section: string) {
  const fromPointer = pointerSection === section
  pointerSection = undefined
  if (fromPointer) return
  list.value?.querySelector<HTMLElement>(`[data-section="${section}"]`)?.focus()
}
defineExpose({ restoreFocus })

// The keyboard follows into the page it opened; a pointer keeps its place in the list.
async function activate(event: MouseEvent, navigate: (event: MouseEvent) => Promise<unknown>, id: string) {
  if (event.defaultPrevented || event.button || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return
  const link = event.currentTarget
  if (props.mobile) pointerSection = event.detail ? id : undefined
  await navigate(event)
  await nextTick()
  // Workspace health focuses its own report.
  if (event.detail !== 0 || current.value !== id || id === 'health') return
  const heading = document.querySelector<HTMLElement>(`.settings-main[data-section="${id}"] h1`)
  const active = document.activeElement
  if (!heading || (active !== document.body && active !== heading && active !== link)) return
  heading.focus({ preventScroll: true })
  heading.scrollIntoView?.({ block: 'start' })
}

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
