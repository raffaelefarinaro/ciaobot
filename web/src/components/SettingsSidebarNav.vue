<template>
  <nav class="settings-nav-list" aria-label="Settings sections">
    <template v-for="group in SETTINGS_NAV_GROUPS" :key="group.id">
      <SidebarRow
        v-if="group.id === 'workspace'"
        :to="WORKSPACES_NAV.to"
        class="settings-workspaces-link"
        :text="WORKSPACES_NAV.label"
        :active="route.path === WORKSPACES_NAV.to"
        :aria-current="route.path === WORKSPACES_NAV.to ? 'page' : undefined"
      />
      <div class="settings-nav-group" role="group" :aria-labelledby="`settings-nav-heading-${group.id}`">
        <h2
          :id="`settings-nav-heading-${group.id}`"
          class="sidebar-list-label settings-nav-heading"
          :data-workspace-color="group.label === null ? color : undefined"
        >
          <template v-if="group.label !== null">{{ group.label }}</template>
          <template v-else>
            <span class="workspace-scope-mark" aria-hidden="true">{{ mark }}</span>
            <span class="settings-nav-heading-name">{{ label || 'Workspace' }}</span>
          </template>
        </h2>
        <div :class="group.id === 'workspace' ? 'settings-nav-workspace-items' : 'settings-nav-engine-items'">
          <div v-for="item in group.items" :key="item.to" class="settings-nav-row">
            <SidebarRow
              :to="item.to"
              class="settings-nav-item"
              :text="item.label"
              :active="route.path === item.to"
              :aria-current="route.path === item.to && route.fullPath !== WORKSPACE_HEALTH_ROUTE ? 'page' : undefined"
            />
            <RouterLink
              v-if="item.to === '/settings/workspace' && healthSignal"
              :to="WORKSPACE_HEALTH_ROUTE"
              class="settings-health-link"
              :aria-current="route.fullPath === WORKSPACE_HEALTH_ROUTE ? 'location' : undefined"
            >{{ healthSignal }}</RouterLink>
          </div>
        </div>
      </div>
    </template>
    <div class="settings-nav-group settings-resources" role="group" aria-labelledby="settings-nav-heading-resources">
      <h2 id="settings-nav-heading-resources" class="sidebar-list-label settings-nav-heading">Help &amp; resources</h2>
      <SidebarRow v-for="item in SETTINGS_RESOURCES" :key="item.href" :href="item.href" :text="item.label">
        <AppIcon name="external-link" :size="14" class="resource-icon" />
      </SidebarRow>
    </div>
  </nav>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { RouterLink, useRoute } from 'vue-router'
import AppIcon from './AppIcon.vue'
import SidebarRow from './SidebarRow.vue'
import { SETTINGS_NAV_GROUPS, SETTINGS_RESOURCES, WORKSPACE_HEALTH_ROUTE, WORKSPACES_NAV } from '../lib/settingsNav'
import { useHousekeepingStore } from '../stores/housekeeping'

defineProps<{ label: string; mark: string; color?: string }>()
const route = useRoute()
const housekeeping = useHousekeepingStore()
const healthSignal = computed(() => {
  const count = housekeeping.healthIssueCount
  if (!count) return undefined
  return count === 1 ? '1 health issue' : `${count} health issues`
})
</script>

<style scoped>
.settings-nav-list { display: flex; flex-direction: column; padding: 4px 12px 12px; gap: 2px; }
.settings-nav-group, .settings-nav-engine-items, .settings-nav-workspace-items { display: flex; flex-direction: column; gap: 2px; }
.settings-workspaces-link, .settings-resources { margin-top: var(--space-3); }
.settings-resources { border-top: 1px solid var(--border); padding-top: var(--space-2); }
.resource-icon { margin-inline-end: var(--space-2); color: var(--fg3); }
.settings-nav-row { display: flex; align-items: stretch; gap: var(--space-1); }
.settings-nav-item { flex: 1; }
.settings-health-link {
  display: flex;
  align-items: center;
  padding: 0 var(--space-2);
  color: var(--warning);
  border-radius: var(--radius-sm);
  font-size: var(--text-xs);
  text-decoration: none;
}
.settings-health-link:hover { background: var(--bg-elev); text-decoration: underline; }
.settings-nav-workspace-items { margin-left: var(--space-4); }
.settings-nav-heading { display: flex; align-items: center; gap: 8px; margin: 0; padding: 6px 10px 5px; color: var(--fg3); font: 600 var(--text-xs)/1.2 var(--font); }
.settings-nav-heading-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.workspace-scope-mark {
  display: grid;
  place-items: center;
  flex: 0 0 22px;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--accent) 18%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 40%, transparent);
  color: var(--accent);
  font-size: var(--text-xs);
  font-weight: 700;
  line-height: 1;
}
</style>
