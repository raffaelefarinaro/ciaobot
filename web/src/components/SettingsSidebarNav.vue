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
          <SidebarRow
            v-for="item in group.items"
            :key="item.to"
            :to="item.to"
            class="settings-nav-item"
            :text="item.label"
            :active="route.path === item.to"
            :aria-current="route.path === item.to ? 'page' : undefined"
          />
        </div>
      </div>
    </template>
  </nav>
</template>

<script setup lang="ts">
import { useRoute } from 'vue-router'
import SidebarRow from './SidebarRow.vue'
import { SETTINGS_NAV_GROUPS, WORKSPACES_NAV } from '../lib/settingsNav'

defineProps<{ label: string; mark: string; color?: string }>()
const route = useRoute()
</script>

<style scoped>
.settings-nav-list { display: flex; flex-direction: column; padding: 4px 12px 12px; gap: 2px; }
.settings-nav-group, .settings-nav-engine-items, .settings-nav-workspace-items { display: flex; flex-direction: column; gap: 2px; }
.settings-workspaces-link { margin-top: 12px; }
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
