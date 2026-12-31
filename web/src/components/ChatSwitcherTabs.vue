<template>
  <div class="chat-filters" role="tablist" :aria-labelledby="headingId" @keydown="moveTab">
    <button
      v-for="key in filters"
      :id="`${headingId}-${key}`"
      :key="key"
      type="button"
      role="tab"
      :aria-controls="`${headingId}-panel`"
      :aria-selected="filter === key"
      :tabindex="filter === key ? 0 : -1"
      @click="filter = key"
    >{{ key === 'unread' || key === 'working' ? `${labels[key]} (${rows[key].length})` : labels[key] }}</button>
  </div>
</template>

<script setup lang="ts">
import type { ChatActivityRows, ChatFilter } from '../lib/chatSwitcher'

defineProps<{ headingId: string; rows: ChatActivityRows; labels: Record<ChatFilter, string> }>()
const filter = defineModel<ChatFilter>({ required: true })
const filters: ChatFilter[] = ['all', 'unread', 'working', 'earlier']

function moveTab(event: KeyboardEvent) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return
  const index = filters.indexOf(filter.value)
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? filters.length - 1
    : event.key === 'ArrowLeft' ? (index + filters.length - 1) % filters.length
    : event.key === 'ArrowRight' ? (index + 1) % filters.length : -1
  if (next < 0) return
  event.preventDefault()
  event.stopPropagation()
  filter.value = filters[next]
  const tabs = (event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('[role="tab"]')
  tabs[next].focus()
}
</script>

<style scoped>
.chat-filters {
  display: flex;
  justify-content: space-around;
  position: sticky;
  top: calc(-1 * var(--space-1));
  z-index: 1;
  border-bottom: 1px solid var(--border);
  background: var(--bg-elev);
}
.chat-filters button {
  min-width: var(--touch);
  min-height: var(--touch);
  padding: 0 6px;
  border: 0;
  border-bottom: 2px solid transparent;
  background: none;
  color: var(--fg2);
  font: 600 var(--text-sm) var(--font);
  overflow-wrap: anywhere;
  cursor: pointer;
}
.chat-filters button[aria-selected="true"] { border-bottom-color: var(--accent); color: var(--fg); }
.chat-filters button:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.chat-filters button:hover { color: var(--fg); }
@media (max-width: 340px) {
  .chat-filters { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>
