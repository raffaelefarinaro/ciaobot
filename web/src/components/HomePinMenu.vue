<script setup lang="ts">
import { DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuRoot, DropdownMenuTrigger } from 'reka-ui'
import { t } from '@/i18n'
import type { HomePin } from './HomePins.vue'

defineProps<{ row: HomePin; index: number; count: number; busy: boolean; expanded: boolean }>()
defineEmits<{ move: [index: number]; remove: [] }>()

let keyboardOpen = false
function onPinMenuOpen(event: Event) {
  if (!keyboardOpen) return
  keyboardOpen = false
  // Vue can skip Reka's roving-focus listener when the capture listener
  // stamps the focus event in the same millisecond as the menu mounted.
  const first = (event.target as HTMLElement).querySelector<HTMLElement>('[role="menuitem"]:not([data-disabled])')
  if (!first) return
  event.preventDefault()
  first.focus({ preventScroll: true })
}
</script>

<template>
  <DropdownMenuRoot :modal="false">
    <DropdownMenuTrigger class="btn-icon dots" :class="{ compact: !expanded }"
      :aria-label="t('More actions for {title}').replace('{title}', () => row.title)"
      @keydown.enter.space.down="keyboardOpen = true" @pointerdown="keyboardOpen = false">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <circle cx="5" cy="12" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle cx="19" cy="12" r="1.6" />
      </svg>
    </DropdownMenuTrigger>
    <DropdownMenuPortal>
      <DropdownMenuContent class="context-menu pin-menu" align="end" :side-offset="4" :collision-padding="8"
        @open-auto-focus="onPinMenuOpen">
        <DropdownMenuItem v-if="row.artifact" as-child>
          <RouterLink :to="row.path">{{ t('Open chat') }}</RouterLink>
        </DropdownMenuItem>
        <DropdownMenuItem v-if="index" as="button" type="button" @select="$emit('move', index - 1)">
          {{ t('Move up') }}
        </DropdownMenuItem>
        <DropdownMenuItem v-if="index < count - 1" as="button" type="button" @select="$emit('move', index + 1)">
          {{ t('Move down') }}
        </DropdownMenuItem>
        <DropdownMenuItem as="button" type="button" :disabled="!!row.artifact && busy" @select="$emit('remove')">
          {{ t('Remove from Home') }}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenuPortal>
  </DropdownMenuRoot>
</template>

<style scoped>
button { min-height: var(--touch); min-width: var(--touch); white-space: normal; }
.dots { align-self: start; }
.dots.compact { align-self: center; }
.dots:hover { color: var(--accent); }
.pin-menu { max-height: var(--reka-popper-available-height); overflow-wrap: anywhere; }
.pin-menu a { display: flex; align-items: center; min-height: var(--touch); padding-inline: var(--space-4); color: var(--fg); text-decoration: none; }
.pin-menu [data-disabled] { color: var(--fg3); cursor: default; }
</style>
