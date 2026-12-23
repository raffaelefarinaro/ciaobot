<template>
  <span class="upload-water" aria-hidden="true" :style="{ '--fill': `${percent}%` }">
    <svg viewBox="0 0 600 36" preserveAspectRatio="none">
      <path d="M0 14 C54 6 65 4 116 4 S224 25 300 14 C354 6 365 4 416 4 S524 25 600 14 V36 H0Z" />
    </svg>
    <svg viewBox="0 0 600 36" preserveAspectRatio="none">
      <path d="M0 19 C60 2 98 10 154 20 S242 35 300 19 C360 2 398 10 454 20 S542 35 600 19 V36 H0Z" />
    </svg>
  </span>
</template>

<script setup lang="ts">
defineProps<{ percent: number }>()
</script>

<style scoped>
.upload-water {
  position: absolute;
  inset: 0;
  z-index: -1;
  pointer-events: none;
  overflow: hidden;
  border-radius: var(--radius-pill);
  background: color-mix(in srgb, var(--upload-mint) 17%, transparent);
  clip-path: inset(0 calc(100% - var(--fill)) 0 0 round 0 12px 12px 0);
}
.upload-water svg {
  position: absolute;
  inset: 0;
  width: 200%;
  height: 100%;
  fill: var(--upload-mint);
  opacity: .08;
}
.upload-water svg + svg { opacity: .115; }
@media (prefers-reduced-motion: no-preference) {
  .upload-water { transition: clip-path 120ms linear; }
  .upload-water svg { animation: flow 7.5s linear infinite; }
  .upload-water svg + svg { animation-duration: 5s; }
}
@keyframes flow {
  from { transform: translateX(-50%); }
  to { transform: translateX(0); }
}
</style>
