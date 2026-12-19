<script lang="ts">
export interface DirectoryListing {
  path: string
  display_path: string
  parent: string | null
  dirs: Array<{ name: string; path: string }>
}
</script>

<script setup lang="ts">
import { t } from '../i18n'
import { nextTick, ref, watch } from 'vue'

const props = defineProps<{ listing: DirectoryListing | null; loading: boolean; disabled?: boolean }>()
const emit = defineEmits<{ navigate: [path: string] }>()
const current = ref<HTMLElement | null>(null)
let opener: HTMLElement | undefined

function navigate(path: string, event: MouseEvent) {
  if (props.loading || props.disabled) return
  opener = event.currentTarget as HTMLElement
  emit('navigate', path)
}

watch(() => props.listing?.path, async () => {
  // The clicked folder row disappears after navigation; return focus to the
  // current location unless the user already moved it elsewhere.
  if (!opener || document.activeElement !== opener) return
  await nextTick()
  if (document.activeElement === document.body) current.value?.focus()
})
</script>

<template>
  <div class="dir-navigation" :aria-busy="loading">
    <div class="dir-head">
      <button
        type="button"
        class="dir-up"
        :disabled="!listing?.parent"
        :aria-disabled="loading || disabled"
        @click="listing?.parent && navigate(listing.parent, $event)"
      >{{ t('Up') }}</button>
      <code ref="current" class="dir-current" role="status" tabindex="-1">{{ listing?.display_path || (loading ? t('Loading folders…') : '…') }}</code>
    </div>
    <ul class="dir-list" :aria-label="t('Folders')">
      <li v-for="dir in listing?.dirs || []" :key="dir.path">
        <button
          type="button"
          class="dir-entry"
          :aria-disabled="loading || disabled"
          @click="navigate(dir.path, $event)"
        >{{ dir.name }}</button>
      </li>
      <li v-if="listing && !listing.dirs.length" class="dir-empty">{{ t('No folders here') }}</li>
    </ul>
  </div>
</template>

<style scoped>
.dir-navigation { border: 1px solid var(--border); border-radius: var(--radius); overflow: hidden; }
.dir-head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-1) var(--space-2);
  border-bottom: 1px solid var(--border);
  background: var(--bg2);
}
.dir-current { min-width: 0; overflow-wrap: anywhere; font-size: 0.85rem; }
.dir-up, .dir-entry {
  min-height: 38px;
  border: 0;
  background: transparent;
  color: var(--fg);
  font: inherit;
  cursor: pointer;
}
.dir-up { flex: none; padding: 0 var(--space-2); border-radius: var(--radius-sm); color: var(--accent); }
.dir-up:disabled, .dir-entry[aria-disabled="true"] { color: var(--fg3); cursor: default; }
.dir-list { max-height: 12rem; margin: 0; padding: 0; overflow-y: auto; list-style: none; }
.dir-entry { display: block; width: 100%; padding: 0 var(--space-3); text-align: left; overflow-wrap: anywhere; }
.dir-entry:hover:not([aria-disabled="true"]), .dir-up:hover:not(:disabled) { background: var(--bg3); }
.dir-up:focus-visible, .dir-entry:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.dir-empty { padding: var(--space-2) var(--space-3); color: var(--fg3); }
@media (pointer: coarse) {
  .dir-up, .dir-entry { min-height: var(--touch); min-width: var(--touch); }
}
</style>
