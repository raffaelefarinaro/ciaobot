<script setup lang="ts">
import { t } from '@/i18n'
</script>

<template>
  <div class="home-boot-body">
    <!-- Skeleton of the home screen this will become (lane header
         with the status row inside it, housekeeping tile, chat
         rows) — a spinner pill read as "nothing is coming", while
         the shapes promise the layout that is about to land. -->
    <div class="home-boot-skeleton" role="status" aria-live="polite" :aria-label="t('Loading your workspaces')">
      <div class="boot-tile" aria-hidden="true">
        <span class="boot-line boot-shimmer" style="width: 38%"></span>
        <span class="boot-line boot-shimmer" style="width: 88%"></span>
        <span class="boot-line boot-shimmer" style="width: 62%"></span>
      </div>
      <div class="boot-lane" aria-hidden="true">
        <div class="boot-lane-header">
          <span class="boot-chip boot-shimmer"></span>
          <span class="boot-line boot-shimmer" style="width: 26%"></span>
          <span class="boot-pill boot-shimmer"></span>
        </div>
        <div class="boot-status">
          <span class="boot-line boot-shimmer" style="width: 46%" aria-hidden="true"></span>
        </div>
        <div class="boot-row"><span class="boot-line boot-shimmer" style="width: 52%"></span><span class="boot-meta boot-shimmer"></span></div>
        <div class="boot-row"><span class="boot-line boot-shimmer" style="width: 68%"></span><span class="boot-meta boot-shimmer"></span></div>
        <div class="boot-row"><span class="boot-line boot-shimmer" style="width: 44%"></span><span class="boot-meta boot-shimmer"></span></div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* Keep the placeholder visible through both bootstrap and the Home import. */
.home-boot-body {
  flex: 1;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: var(--space-4);
}

/* Skeleton of the home screen while workspaces load: the same vertical
   rhythm as the real thing (status line, tile, lane header, chat rows) so
   the handover from skeleton to content is a fill-in, not a jump. */
.home-boot-skeleton {
  width: 100%;
  max-width: var(--home-max);
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  animation: home-boot-enter 220ms ease-out both;
}

.boot-shimmer {
  background: linear-gradient(90deg, var(--bg2) 0%, var(--bg3) 50%, var(--bg2) 100%);
  background-size: 200% 100%;
  animation: home-boot-shimmer 1.4s ease-in-out infinite;
}

.boot-line {
  display: block;
  height: 13px;
  border-radius: var(--radius-pill);
}

.boot-status {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  /* The promised status row sits inside the lane, under its header, in the
     muted register the real row uses (HomeRecentChats.vue). */
  padding: var(--space-2) 0;
}

.boot-status .boot-line {
  margin: 8px 0;
}

.boot-tile {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius);
}

.boot-lane {
  display: flex;
  flex-direction: column;
}

.boot-lane-header {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding-bottom: var(--space-2);
  border-bottom: 1px solid var(--border);
}

.boot-chip {
  width: 22px;
  height: 22px;
  flex: 0 0 auto;
  border-radius: var(--radius-sm);
}

.boot-pill {
  width: 64px;
  height: 28px;
  margin-left: auto;
  flex: 0 0 auto;
  border-radius: var(--radius-sm);
  border: 1px dashed var(--border-strong);
  background: none;
  animation: none;
}

.boot-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-3) 0;
  border-bottom: 1px solid var(--border);
}

.boot-row:last-child {
  border-bottom: none;
}

.boot-row .boot-line {
  flex: 0 1 auto;
}

.boot-meta {
  width: 72px;
  height: 11px;
  flex: 0 0 auto;
  border-radius: var(--radius-pill);
}

@keyframes home-boot-shimmer {
  from { background-position: 200% 0; }
  to { background-position: -200% 0; }
}

@keyframes home-boot-enter {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: translateY(0); }
}

@media (prefers-reduced-motion: reduce) {
  .home-boot-skeleton {
    animation: none;
  }
  .boot-shimmer {
    animation: none;
  }
}
</style>
