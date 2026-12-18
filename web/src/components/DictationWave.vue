<template>
  <svg class="waves" aria-hidden="true" viewBox="0 0 600 14" preserveAspectRatio="none">
    <path v-if="output" class="output" :d="trace(output, true)" />
    <path v-if="!outputOnly" class="mic" :d="trace(levels, false)" />
  </svg>
</template>

<script setup lang="ts">
// Position against the composer's outer edge. Only conversational voice
// supplies a second channel (or shows playback alone during a progress cue).
const props = defineProps<{ levels: number[]; output?: number[]; outputOnly?: boolean }>()

// Mirror the newest level at the centre. Keep duplex audio on opposite sides.
function trace(samples: number[], output: boolean) {
  const duplex = props.output && !props.outputOnly
  const base = duplex ? 6 : 1
  let path = `M0 ${base}`
  let prev = base
  for (let i = -14; i <= 15; i++) {
    const age = Math.abs(i)
    const level = (samples.at(-1 - age) ?? 0) * Math.min(1, (15 - age) / 5)
    const y = base + level * (duplex ? (output ? -5 : 5) : 6)
    const x = 300 + 20 * i
    path += ` C${x - 10} ${prev} ${x - 10} ${y} ${x} ${y}`
    prev = y
  }
  return path
}
</script>

<style scoped>
.waves {
  position: absolute; inset: -2px var(--radius-composer) auto; pointer-events: none;
  transform-origin: top center;
  transform: scaleY(-1.35);
  width: calc(100% - 2 * var(--radius-composer)); height: 14px;
  fill: none; stroke-width: 1.5; opacity: .68;
  mask-image: linear-gradient(to right, transparent, black 22% 78%, transparent);
}
.waves path { vector-effect: non-scaling-stroke; stroke: currentColor; }
.mic { color: var(--accent); }
.output { color: color-mix(in srgb, var(--accent2) 55%, var(--fg)); }
@media (prefers-reduced-motion: reduce) {
  .waves { height: 3px; }
}
</style>
