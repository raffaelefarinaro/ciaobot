<template>
  <div :class="variant ? ['theme-options', { 'theme-options--palette': variant === 'palette' }] : 'instance-toggle'" role="radiogroup" :aria-label="label" @keydown="onKeydown">
    <button
      v-for="(option, index) in options"
      :key="option.value"
      ref="buttons"
      type="button"
      role="radio"
      :aria-checked="modelValue === option.value"
      :class="[variant ? 'theme-option' : 'toggle-btn', { active: modelValue === option.value }]"
      :style="option.fontFamily ? { fontFamily: option.fontFamily } : undefined"
      :tabindex="index === tabStop ? 0 : -1"
      @click="emit('update:modelValue', option.value)"
    >
      <span v-if="variant" class="theme-preview" aria-hidden="true">
        <span
          v-for="(pair, window) in previews(option)"
          :key="window"
          class="theme-window"
          :style="{ background: pair.bg, color: pair.fg }"
        ></span>
      </span>
      {{ option.label }}
    </button>
  </div>
</template>

<script setup lang="ts" generic="T extends string">
import { computed, ref } from 'vue'
import { DEFAULT_PAIRS } from '../../lib/appearance'
import type { ColorPair } from '../../lib/contrast'

/** The windows an option draws: its own pairs, else the default theme's for its mode. */
function previews(option: { value: string; preview?: ColorPair[] }): ColorPair[] {
  if (option.preview) return option.preview
  if (option.value === 'light' || option.value === 'dark') return [DEFAULT_PAIRS[option.value]]
  return [DEFAULT_PAIRS.light, DEFAULT_PAIRS.dark]
}

/**
 * A segmented control with the WAI-ARIA radio pattern: one tab stop (the
 * checked option), Arrow keys move and select, Home/End jump to the ends.
 */
const props = defineProps<{
  label: string
  options: { value: T; label: string; fontFamily?: string; preview?: ColorPair[] }[]
  modelValue: T | null
  /** `theme` draws three preview windows in a row; `palette` wraps any number of them. */
  variant?: 'theme' | 'palette'
}>()
const emit = defineEmits<{ 'update:modelValue': [value: T] }>()

const buttons = ref<HTMLButtonElement[]>([])
const tabStop = computed(() => {
  const checked = props.options.findIndex((option) => option.value === props.modelValue)
  return checked === -1 ? 0 : checked
})

function onKeydown(event: KeyboardEvent) {
  if (event.altKey || event.ctrlKey || event.metaKey) return
  const count = props.options.length
  const current = buttons.value.findIndex((button) => button === document.activeElement)
  const from = current === -1 ? tabStop.value : current
  let next: number
  switch (event.key) {
    case 'ArrowRight': case 'ArrowDown': next = (from + 1) % count; break
    case 'ArrowLeft': case 'ArrowUp': next = (from - 1 + count) % count; break
    case 'Home': next = 0; break
    case 'End': next = count - 1; break
    default: return
  }
  event.preventDefault()
  buttons.value[next]?.focus()
  emit('update:modelValue', props.options[next].value)
}
</script>

<style scoped>
.theme-options {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: clamp(8px, 2cqi, 20px);
  width: 100%;
}
.theme-options--palette {
  grid-template-columns: repeat(auto-fill, minmax(104px, 1fr));
}
.theme-option {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 5px;
  align-items: center;
  background: transparent;
  border: none;
  border-radius: var(--radius);
  color: var(--fg2);
  font: inherit;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.theme-preview {
  display: flex;
  container-type: inline-size;
  width: 100%;
  aspect-ratio: 1.85;
  max-height: 112px;
  border-radius: var(--radius-sm);
  overflow: hidden;
  outline: 1px solid var(--border);
}
.theme-window { flex: 1; position: relative; }
.theme-window::before, .theme-window::after {
  content: '';
  position: absolute;
  background: currentColor;
  border-radius: var(--radius-xs);
}
.theme-window::before { inset: 12% 71% -4px 6%; opacity: .12; }
.theme-window::after {
  inset: 22% 12% 72% 36%;
  opacity: .42;
  box-shadow: 0 8cqi currentColor, 0 16cqi currentColor;
}
.theme-option:hover { background: var(--bg3); }
.theme-option.active { font-weight: 600; color: var(--accent); }
.theme-option.active .theme-preview { outline: 2px solid var(--accent); outline-offset: 2px; }
</style>

