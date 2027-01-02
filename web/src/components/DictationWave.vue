<template>
  <span v-if="!embedded" role="status" class="sr-only">{{ processing ? t('Transcribing audio') : t('Listening…') }}</span>
  <span class="dictation-wave waves" :class="{ processing, embedded }" aria-hidden="true">
    <svg viewBox="0 0 100 26" preserveAspectRatio="none">
      <path v-for="(_, i) in 25" :key="i" class="mic" :d="bar(i)" :style="{ animationDelay: `${-610 + i * 11}ms` }" />
    </svg>
    <span v-if="!processing && since !== undefined" :key="since" ref="clock"></span>
  </span>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'
import { t } from '../i18n'
import { attachRecordingPill } from '../lib/recordingPill'

const props = defineProps<{ levels: number[]; processing: boolean; since?: number; embedded?: boolean }>()
const clock = ref<HTMLElement>()
watch(clock, (el, _, cleanup) => {
  if (el && props.since !== undefined) cleanup(attachRecordingPill(el, { since: props.since }))
}, { flush: 'post' })
function bar(i: number) {
  const age = Math.abs(i - 12)
  const height = props.processing
    ? 4 + Math.sin(i * .71) ** 2 * (9 + 10 * Math.sin(i * .13))
    : 1 + 19 * Math.sqrt(props.levels.at(-1 - age) ?? 0) * Math.min(1, (13 - age) / 4)
  return `M${2 + i * 4} ${13 - height / 2}v${height}`
}
</script>

<style scoped>
.dictation-wave, .dictation-exit {
  --warm: #fb923c;
  --rose: #dd749e;
  --violet: #9670eb;
  display: flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  position: absolute;
  z-index: 3;
  top: var(--wave-top, -32px);
  left: var(--wave-left, 0px);
  width: var(--wave-width, min(138px, 100%));
  height: 36px;
  padding-inline: 10px;
  gap: 4px;
  border-radius: var(--radius-pill);
  background: var(--bg2);
  border: 1px solid var(--border-strong);
  box-shadow: 0 4px 14px rgb(0 0 0 / 12%);
  pointer-events: none;
  transform-origin: var(--wave-tip, 50%) bottom;
  overflow: hidden;
}
.embedded { position: relative; inset: auto; min-width: 0; margin-inline: auto; }
svg { flex: 1; min-width: 0; height: 26px; }
:is(.dictation-field, .compose-field) > :is(.dictation-wave, .dictation-exit) { height: 22px; }
:is(.dictation-field, .compose-field) > :is(.dictation-wave, .dictation-exit) svg { height: 18px; }
path { stroke: var(--warm); stroke-linecap: round; stroke-width: 2.5; transform-origin: center; }
.processing path:nth-child(3n + 1) { stroke: var(--rose); }
.processing path:nth-child(3n + 2) { stroke: var(--violet); }
.dictation-wave .recording-pill { background: none; color: var(--fg); padding: 0; }
@media (prefers-reduced-motion: no-preference) {
  .dictation-wave { animation: unfold 220ms var(--ease); }
  .processing path { animation: transcribe 610ms ease-in-out infinite; }
  @keyframes unfold { from { opacity: 0; transform: scale(.55); } }
  @keyframes transcribe {
    0%, 100% { stroke: var(--warm); transform: scaleY(.65); }
    33% { stroke: var(--rose); transform: scaleY(1.06); }
    66% { stroke: var(--violet); transform: scaleY(.48); }
  }
}
</style>
