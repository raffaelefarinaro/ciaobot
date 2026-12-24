<template>
  <svg
    class="app-icon"
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="square"
    stroke-linejoin="miter"
    :aria-label="label || undefined"
    :aria-hidden="label ? undefined : 'true'"
    :role="label ? 'img' : undefined"
  >
    <!-- Framed picture: rect, sun, horizon. -->
    <template v-if="name === 'grid'">
      <path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z" />
    </template>
    <template v-else-if="name === 'list'">
      <path d="M3 5h1m5 0h12M3 12h1m5 0h12M3 19h1m5 0h12" />
    </template>
    <template v-else-if="name === 'image'">
      <rect x="3" y="4" width="18" height="16" />
      <path d="M3 16l5-5 4 4 3-3 6 6" />
      <rect x="15" y="7" width="2" height="2" fill="currentColor" stroke="none" />
    </template>

    <!-- Text document: page with ruled lines. -->
    <template v-else-if="name === 'doc'">
      <rect x="4" y="3" width="16" height="18" />
      <line x1="8" y1="8" x2="16" y2="8" />
      <line x1="8" y1="12" x2="16" y2="12" />
      <line x1="8" y1="16" x2="13" y2="16" />
    </template>

    <!-- Anything else: page with a clipped corner. -->
    <template v-else-if="name === 'file'">
      <path d="M6 3h8l4 4v14H6z" />
      <polyline points="14 3 14 7 18 7" />
    </template>

    <!-- Model: a chip, pins on both sides. -->
    <template v-else-if="name === 'model'">
      <rect x="7" y="7" width="10" height="10" />
      <line x1="3" y1="10" x2="7" y2="10" />
      <line x1="3" y1="14" x2="7" y2="14" />
      <line x1="17" y1="10" x2="21" y2="10" />
      <line x1="17" y1="14" x2="21" y2="14" />
    </template>

    <!-- Open question: framed query. -->
    <template v-else-if="name === 'question'">
      <rect x="3" y="3" width="18" height="18" />
      <path d="M9 9a3 3 0 1 1 3 3v2" />
      <rect x="11" y="17" width="2" height="2" fill="currentColor" stroke="none" />
    </template>

    <!-- Comment: a log window with a tail. -->
    <template v-else-if="name === 'comment'">
      <rect x="3" y="4" width="18" height="13" />
      <line x1="7" y1="9" x2="15" y2="9" />
      <line x1="7" y1="13" x2="17" y2="13" />
      <polyline points="8 17 8 20 11 17" />
    </template>

    <!-- Remove: a bin with its lid. -->
    <template v-else-if="name === 'trash'">
      <path d="M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7" />
    </template>

    <!-- Unread: the comment window with the unread dot on its corner. -->
    <template v-else-if="name === 'unread'">
      <path d="M13 5H3v13h5v3l3-3h10v-6" />
      <circle cx="19" cy="6" r="3" fill="currentColor" stroke="none" />
    </template>

    <!-- Schedule: clock face with markers, matching the sidebar nav icon. -->
    <template v-else-if="name === 'clock'">
      <rect x="3" y="3" width="18" height="18" />
      <line x1="12" y1="3" x2="12" y2="5" />
      <line x1="12" y1="19" x2="12" y2="21" />
      <line x1="3" y1="12" x2="5" y2="12" />
      <line x1="19" y1="12" x2="21" y2="12" />
      <polyline points="12 8 12 12 15 14" />
    </template>

    <!-- Activity trace: a step signal. -->
    <template v-else-if="name === 'activity'">
      <polyline points="3 16 7 16 9 8 13 20 15 14 21 14" />
    </template>

    <!-- Shield: permission request. -->
    <template v-else-if="name === 'shield'">
      <path d="M12 3l8 3.5v5c0 5-3.4 8.6-8 9.5-4.6-.9-8-4.5-8-9.5v-5L12 3z" />
      <line x1="12" y1="9" x2="12" y2="13" />
      <rect x="11" y="15" width="2" height="2" fill="currentColor" stroke="none" />
    </template>

    <!-- Spark: durable memory. A four-point star, drawn as one closed path so
         it keeps the set's square caps and miter joins. -->
    <template v-else-if="name === 'spark'">
      <path d="M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2z" />
    </template>

    <!-- Check: done. A stroke-only tick, so it keeps the set's caps and joins. -->
    <template v-else-if="name === 'check'">
      <polyline points="4 12 10 18 20 6" />
    </template>

    <template v-else-if="name === 'close'">
      <path d="M6 6l12 12M18 6 6 18" />
    </template>

    <template v-else-if="name === 'refresh'">
      <path d="M20 10a8 8 0 1 0-1.5 7M20 4v6h-6" />
    </template>

    <!-- Terminal: a window with a prompt chevron and a cursor line. -->
    <template v-else-if="name === 'terminal'">
      <rect x="3" y="4" width="18" height="16" />
      <polyline points="7 9 10 12 7 15" />
      <line x1="12" y1="15" x2="17" y2="15" />
    </template>

    <!-- Arrow: navigation to another surface. -->
    <template v-else-if="name === 'arrow'">
      <line x1="4" y1="12" x2="19" y2="12" />
      <polyline points="13 6 19 12 13 18" />
    </template>

    <template v-else-if="name === 'download'">
      <path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4" />
    </template>
    <template v-else-if="name === 'external-link'">
      <path d="M11 5H5v14h14v-6M13 5h6v6m0-6-8 8" />
    </template>

    <!-- Chevron: a disclosure, pointing right when closed. -->
    <template v-else-if="name === 'chevron'">
      <polyline points="9 6 15 12 9 18" />
    </template>

    <!-- Skill: a five-point star. -->
    <template v-else-if="name === 'skill'">
      <path d="M12 3l2.6 5.9 6.4.6-4.8 4.3 1.4 6.3L12 16.8l-5.6 3.3 1.4-6.3L3 9.5l6.4-.6z" />
    </template>

    <!-- Plug: an MCP server. -->
    <template v-else-if="name === 'plug'">
      <line x1="9" y1="3" x2="9" y2="7" />
      <line x1="15" y1="3" x2="15" y2="7" />
      <path d="M6 7h12v4a6 6 0 0 1-12 0z" />
      <line x1="12" y1="17" x2="12" y2="21" />
    </template>

    <!-- Folder: a linked repository or project. -->
    <template v-else-if="name === 'folder'">
      <path d="M3 5h6l2 3h10v11H3z" />
    </template>

    <!-- Branch: a git branch. -->
    <template v-else-if="name === 'branch'">
      <rect x="4" y="3" width="4" height="4" />
      <rect x="4" y="17" width="4" height="4" />
      <rect x="16" y="5" width="4" height="4" />
      <line x1="6" y1="7" x2="6" y2="17" />
      <path d="M18 9v2c0 3-4 3-10 6" />
    </template>

    <!-- Code: angle brackets, for code mode and repository instructions. -->
    <template v-else-if="name === 'code'">
      <polyline points="8 7 3 12 8 17" />
      <polyline points="16 7 21 12 16 17" />
    </template>

    <!-- Copy: two overlapping sheets. -->
    <template v-else-if="name === 'copy'">
      <rect x="9" y="9" width="12" height="12" />
      <path d="M15 9V3H3v12h6" />
    </template>

    <!-- Warning: a triangle with a mark. -->
    <template v-else-if="name === 'warning'">
      <path d="M12 3l10 18H2z" />
      <line x1="12" y1="10" x2="12" y2="14" />
      <rect x="11" y="16.5" width="2" height="2" fill="currentColor" stroke="none" />
    </template>

    <template v-else-if="name === 'archive'">
      <path d="M3 4h18v5H3zM5 9v11h14V9M10 13h4" />
    </template>
    <!-- Task: a checked box, the board task. -->
    <template v-else-if="name === 'pin'">
      <path d="M6 3h12M8 3v7l-4 5h16l-4-5V3M12 15v6" />
    </template>
    <template v-else-if="name === 'edit'">
      <path d="M3 16 16 3l5 5L8 21H3zM13 6l5 5" />
    </template>
    <template v-else-if="name === 'task'">
      <rect x="3" y="3" width="18" height="18" />
      <polyline points="8 12 11 15 16 9" />
    </template>
  </svg>
</template>

<script setup lang="ts">
/**
 * The app's icon set, as SVG.
 *
 * Emoji cannot inherit `currentColor`, so they can never carry a workspace hue
 * or dim with a priority tier — they are the one glyph type that cannot join the
 * design system, and they render differently on every platform. This component
 * is the sanctioned replacement; see docs/DESIGN_SYSTEM.md rule S4.
 *
 * House style, matching the sidebar nav icons: 24 viewBox, `stroke-width: 2`,
 * square caps and miter joins, `currentColor`, geometric rather than rounded.
 */
export type AppIconName =
  | 'image'
  | 'grid'
  | 'list'
  | 'doc'
  | 'file'
  | 'model'
  | 'question'
  | 'comment'
  | 'unread'
  | 'trash'
  | 'clock'
  | 'activity'
  | 'shield'
  | 'spark'
  | 'check'
  | 'close'
  | 'refresh'
  | 'terminal'
  | 'arrow'
  | 'download'
  | 'external-link'
  | 'chevron'
  | 'skill'
  | 'plug'
  | 'folder'
  | 'branch'
  | 'code'
  | 'copy'
  | 'warning'
  | 'task'
  | 'edit'
  | 'pin'
  | 'archive'

withDefaults(defineProps<{
  name: AppIconName
  /** Pixel box. Defaults to the 16px inline size used beside text. */
  size?: number | string
  /** Set only when the icon is the sole label for a control. */
  label?: string
}>(), {
  size: 16,
})
</script>

<style scoped>
.app-icon {
  display: block;
  flex-shrink: 0;
}
</style>
