<script setup lang="ts">
import { t } from '@/i18n'
import AppIcon from './AppIcon.vue'

// Load both decorations together, keeping the focusable ListRow mounted.
defineProps<{ part: 'icon' | 'open' }>()
</script>

<template>
  <AppIcon v-if="part === 'icon'" class="home-terminal-icon" name="terminal" :size="22" />
  <span v-else class="home-terminal-open" aria-hidden="true">
    <span>{{ t('Open chat') }}</span>
    <AppIcon name="chevron" :size="18" />
  </span>
</template>

<style>
.home-chat-item .home-terminal-icon {
  align-self: flex-start;
  color: var(--accent);
}
.home-terminal-hint {
  color: var(--fg2);
  font-size: var(--text-sm);
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.home-terminal-open {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  color: var(--accent);
  font-size: var(--text-sm);
  font-weight: 600;
}
.home-chat-item.home-chat-item--needsYou:has(.home-terminal-hint) {
  box-shadow: none;
  padding-block: var(--space-4);
}
.home-chat-item:has(.home-terminal-hint) .home-chat-title {
  white-space: normal;
  overflow-wrap: anywhere;
}
.home-chat-project-group ~ .home-chat-time::before,
.home-chat-status:not(:empty) + .home-chat-time::before {
  content: '· ';
}
@container (width <= 570px) {
  .home-chat-item .home-terminal-icon { display: none; }
  .home-terminal-open span { display: none; }
  @media (max-width: 767px), (hover: none), (pointer: coarse) {
    .home-chat-item:has(.home-terminal-hint) .list-row-end { min-width: 0; }
  }
}
</style>
