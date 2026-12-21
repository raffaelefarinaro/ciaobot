<template>
  <DropdownMenuRoot :modal="false">
    <DropdownMenuTrigger as-child>
      <button ref="trigger" type="button" class="btn-icon queued-more" :aria-label="t('More queued message actions')">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>
        </svg>
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuPortal>
      <DropdownMenuContent as-child side="top" align="end" :side-offset="4" :collision-padding="8">
        <div class="queued-menu">
          <DropdownMenuItem v-if="canSendNext" @select="choose('next')">{{ t('Send next') }}</DropdownMenuItem>
          <DropdownMenuItem @select="choose('edit')">{{ t('Edit message') }}</DropdownMenuItem>
          <DropdownMenuItem v-if="canMoveUp" @select="choose('up')">{{ t('Move up') }}</DropdownMenuItem>
          <DropdownMenuItem v-if="canMoveDown" @select="choose('down')">{{ t('Move down') }}</DropdownMenuItem>
          <DropdownMenuSeparator class="queued-menu-divider" />
          <DropdownMenuItem v-if="streaming" @select="choose('interrupt')">{{ t('Stop reply & send now') }}</DropdownMenuItem>
          <DropdownMenuItem class="danger" @select="choose('remove')">{{ t('Remove message') }}</DropdownMenuItem>
        </div>
      </DropdownMenuContent>
    </DropdownMenuPortal>
  </DropdownMenuRoot>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { ref } from 'vue'
import { DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuRoot, DropdownMenuSeparator, DropdownMenuTrigger } from 'reka-ui'

defineProps<{ streaming: boolean; canSendNext: boolean; canMoveUp: boolean; canMoveDown: boolean }>()
type Action = 'next' | 'edit' | 'up' | 'down' | 'interrupt' | 'remove'
const emit = defineEmits<(event: Action) => void>()
const trigger = ref<HTMLButtonElement>()
function choose(action: Action) {
  // Anchor focus inside the row before an action can remove it. ChatPanel
  // then hands focus to the composer if the row disappears.
  trigger.value?.focus({ preventScroll: true })
  emit(action)
}
</script>

<style scoped>
.queued-more { flex: none; width: var(--touch); height: var(--touch); color: var(--fg2); }
.queued-menu {
  z-index: 310;
  max-width: calc(100vw - 16px);
  max-height: var(--reka-popper-available-height);
  overflow: auto;
  padding: var(--space-1);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  background: var(--bg-elev);
  box-shadow: 0 12px 32px rgb(0 0 0 / 35%);
  font-size: var(--text-base);
}
.queued-menu [role="menuitem"] {
  display: flex;
  align-items: center;
  min-height: var(--touch);
  padding: 4px 12px;
  border-radius: var(--radius-sm);
  color: var(--fg);
  cursor: pointer;
}
.queued-menu [data-highlighted] { background: var(--bg3); outline: 2px solid var(--accent); outline-offset: -2px; }
.queued-menu .danger { color: var(--error-text); }
.queued-menu-divider { height: 1px; margin: 4px 0; background: var(--border); }
</style>
