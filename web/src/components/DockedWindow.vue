<template>
  <section :class="{ 'docked-window': !inline, 'docked-window--closed': closed }" :aria-labelledby="headingId">
    <div :class="inline ? 'inline-head' : 'docked-window-head'">
      <h2 :id="headingId" class="rail-title">
        <button v-if="collapsible && !inline" type="button" class="dock-toggle"
          :aria-expanded="!closed" :aria-controls="`${headingId}-body`" @click="folded = !folded">
          <AppIcon name="chevron" :size="15" />{{ title }}
        </button>
        <template v-else>{{ title }}</template>
      </h2>
      <span v-if="$slots.head" class="docked-window-head-end"><slot name="head" :closed="closed" /></span>
    </div>
    <div v-if="collapsible" :hidden="closed" :id="`${headingId}-body`" class="dock-body"><slot /></div>
    <slot v-else />
  </section>
</template>

<script setup lang="ts">
/*
 * A page rail's docked window: Home's *At a glance*, the Automations
 * *Recent runs*, and Memory · Unsure's *How this works* and *Always loaded*. The Chat details window's vocabulary without its close (a
 * rail window is part of the page, not a dismissible panel): the tonal --bg2
 * surface, a 1px border, the 14px radius, the docked shadow, and a 44px title
 * bar with 16px insets over hairline rows.
 *
 * API, kept small so any rail can adopt it unchanged:
 * - prop `title` (required): the title bar's text and the window's accessible
 *   name (a `<section>` labelled by its `<h2 class="rail-title">`);
 * - prop `id` (optional): the heading's id, for a caller or test that needs a
 *   stable one; otherwise one is generated;
 * - default slot: the window's body, anything at all;
 * - `head` slot (optional): a quiet value at the right end of the title bar,
 *   such as a mono total (Memory's *Always loaded* shows its tokens there);
 * - optional row classes for the body: `docked-row` (a link or button row)
 *   holding `docked-row-title` (two lines at most) over `docked-row-detail`;
 *   `docked-row--static` for a row that opens nothing; a `docked-list--end`
 *   wrapper drops the last row's rule where the list ends the window.
 * - `docked-facts` / `docked-fact` for the same hairline grammar as definition
 *   rows, with `docked-facts--end` when no link or note follows;
 *   `docked-window-note` and `docked-window-empty` for quiet supporting copy.
 * Host classes land on the root.
 */
import { computed, ref, useId } from 'vue'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  /** The window's title, its accessible name. */
  title: string
  /** The heading's id, when a caller or test needs a stable one. */
  id?: string
  collapsible?: boolean
  /** Keep the same controls and body mounted when moving into a compact row. */
  inline?: boolean
}>()

const headingId = props.id || `docked-${useId()}`
const folded = ref(false)
const closed = computed(() => props.collapsible && !props.inline && folded.value)
</script>

<style scoped>
.docked-window {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  padding: 16px;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--bg2);
  box-shadow: 0 12px 32px -14px rgb(0 0 0 / 45%);
  font-size: var(--text-sm);
}

:global(:root.theme-light .docked-window) {
  box-shadow: 0 10px 28px -14px rgb(26 26 46 / 28%);
}

.docked-window-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  min-height: 44px;
  margin: -16px -16px 6px;
  padding: 0 16px;
  border-bottom: 1px solid var(--border);
}

.docked-window-head .rail-title {
  margin: 0;
}

.dock-body:not([hidden]) { display: contents; }
.dock-toggle {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  min-height: var(--touch);
  padding: 0;
  color: inherit;
  font: inherit;
  text-align: start;
  overflow-wrap: anywhere;
  background: none;
  border: 0;
  cursor: pointer;
}
.dock-toggle:hover { color: var(--accent); }
.dock-toggle[aria-expanded="true"] svg { transform: rotate(90deg); }
.docked-window--closed { padding-bottom: 0; }
.docked-window--closed .docked-window-head { margin-bottom: 0; border-bottom: 0; }

.docked-window-head-end {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--fg3);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  font-variant-numeric: tabular-nums;
}

</style>

<!-- The rows are the host's own elements, often inside a RouterLink, where a
     scoped :slotted() rule does not reach; these rules are scoped by the
     window's class instead. -->
<style>
/* Hairline rows, not cards: a short list, not a second inbox to clear. */
.docked-window .docked-row {
  display: flex;
  flex-direction: column;
  gap: 2px;
  box-sizing: border-box;
  width: 100%;
  min-height: var(--touch);
  padding: 13px 0;
  border: 0;
  border-bottom: 1px solid var(--border);
  background: transparent;
  color: var(--fg);
  font: inherit;
  text-align: left;
  text-decoration: none;
  cursor: pointer;
}

/* A list that ends the window drops the last rule: the window's edge closes it. */
.docked-window .docked-list--end > .docked-row:last-child {
  border-bottom: 0;
}

.docked-window .docked-row--static {
  cursor: default;
}

.docked-window .docked-row:not(.docked-row--static):hover .docked-row-title {
  color: var(--accent);
}

.docked-window .docked-row:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: var(--radius-xs);
}

/* Two lines at most: a long automation title wraps once, then ellipsises. */
.docked-window .docked-row-title {
  display: -webkit-box;
  min-width: 0;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  font-size: calc(13px * var(--font-scale));
  font-weight: 650;
  line-height: 1.35;
  overflow-wrap: anywhere;
  transition: color 120ms var(--ease);
}

.docked-window .docked-row-detail {
  color: var(--fg2);
  font-size: var(--text-sm);
  line-height: 1.4;
  overflow-wrap: anywhere;
}

/* Definition facts and supporting copy use the same hairlines and measure as link rows. */
.docked-window .docked-facts {
  margin: 0;
}
.docked-window .docked-fact {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-3);
  box-sizing: border-box;
  min-height: 40px;
  padding: 10px 0;
  border-bottom: 1px solid var(--border);
  color: var(--fg2);
  line-height: 1.4;
}
.docked-window .docked-fact > dt {
  min-width: 0;
  color: var(--fg2);
  overflow-wrap: anywhere;
}
.docked-window .docked-fact > dd {
  min-width: 0;
  max-width: 62%;
  margin: 0;
  color: var(--fg);
  font-weight: 600;
  text-align: right;
  overflow-wrap: anywhere;
}
.docked-window .docked-facts--end > .docked-fact:last-child {
  padding-bottom: 0;
  border-bottom: 0;
}
.docked-window .docked-window-note,
.docked-window .docked-window-empty {
  margin: 10px 0 0;
  color: var(--fg3);
  font-size: var(--text-sm);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.docked-window .docked-window-empty { color: var(--fg2); }
.docked-window .docked-fact > .docked-attention,
.docked-window .docked-window-note.docked-attention { color: var(--warning); }

@media (prefers-reduced-motion: reduce) {
  .docked-window .docked-row-title {
    transition: none;
  }
}
</style>
