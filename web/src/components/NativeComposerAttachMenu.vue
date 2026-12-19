<template>
  <DropdownMenuRoot :modal="false">
    <DropdownMenuTrigger as-child><slot /></DropdownMenuTrigger>
    <DropdownMenuPortal>
      <DropdownMenuContent as-child side="top" align="start" :side-offset="6" :collision-padding="8">
        <div class="composer-attach-menu">
          <DropdownMenuItem as-child @select="emit('pick-copy')">
            <button type="button">
              <span class="composer-attach-text">
                <span class="composer-attach-name">{{ t('Attach a copy') }}</span>
                <span class="composer-attach-detail">{{ t('Copies the file into the project and attaches it. Images go in as images.') }}</span>
              </span>
            </button>
          </DropdownMenuItem>
          <DropdownMenuItem as-child @select="emit('in-place')">
            <button type="button">
              <span class="composer-attach-text">
                <span class="composer-attach-name">{{ t('Use in place') }}</span>
                <span class="composer-attach-detail">{{ t('Insert the file or folder’s path into your message. Nothing is copied.') }}</span>
              </span>
            </button>
          </DropdownMenuItem>
        </div>
      </DropdownMenuContent>
    </DropdownMenuPortal>
  </DropdownMenuRoot>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuTrigger,
} from 'reka-ui'

const emit = defineEmits<{ 'pick-copy': []; 'in-place': [] }>()
</script>

<style scoped>
.composer-attach-menu {
  z-index: 310;
  box-sizing: border-box;
  min-width: 260px;
  max-width: min(360px, calc(100vw - 16px));
  max-height: var(--reka-popper-available-height, 60dvh);
  overflow-y: auto;
  padding: var(--space-1);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  background: var(--bg-elev);
  box-shadow: 0 16px 36px -12px rgb(0 0 0 / 60%);
}
.composer-attach-menu button {
  display: flex;
  align-items: flex-start;
  width: 100%;
  min-height: var(--touch);
  padding: 8px 12px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--fg);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.composer-attach-menu button:hover,
.composer-attach-menu button[data-highlighted] { background: var(--bg3); }
.composer-attach-menu button:focus-visible { outline: 2px solid var(--accent); outline-offset: -1px; }
.composer-attach-text { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.composer-attach-name { font-size: var(--text-base); font-weight: 600; }
.composer-attach-detail { font-size: var(--text-sm); color: var(--fg2); line-height: 1.3; }
</style>
