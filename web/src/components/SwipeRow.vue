<template>
  <div class="swipe-row" :class="{ 'swipe-row--quick': $slots.desktop, 'swipe-row--dragging': offset }"
    @touchstart.passive="start" @touchmove.passive="move" @touchend="finish" @touchcancel="reset"
    @click.capture="guardClick">
    <div v-if="offset" class="swipe-hint" aria-hidden="true"
      :class="{ 'swipe-hint--left': offset < 0, 'swipe-hint--danger': offset < 0 && destructive,
        'swipe-hint--ready': Math.abs(offset) >= threshold }"
      :style="{ width: `${Math.abs(offset)}px` }">
      <svg v-if="hintIcon === 'pause' || hintIcon === 'play'" width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
        <path :d="hintIcon === 'pause' ? 'M3 2h3v12H3zM10 2h3v12h-3z' : 'M3 2l11 6-11 6z'" />
      </svg>
      <AppIcon v-else-if="hintIcon" :name="hintIcon" />
      <span>{{ offset > 0 ? rightLabel : leftLabel }}</span>
    </div>
    <div class="swipe-content" :class="{ 'swipe-content--menu': !$slots.desktop || !desktop }"
      :style="offset ? { transform: `translateX(${offset}px)` } : undefined">
      <slot />
      <template v-if="!disabled && (rightLabel || leftLabel)">
        <slot name="desktop" />
        <ItemHeaderMenu v-if="!$slots.desktop || !desktop" row :label="t('More actions for {title}').replace('{title}', () => label)">
          <DropdownMenuItem v-if="rightLabel" as-child @select="emit('right')">
            <button type="button">{{ rightLabel }}</button>
          </DropdownMenuItem>
          <DropdownMenuItem v-if="leftLabel" as-child @select="emit('left')">
            <button type="button" :class="{ danger: destructive }">{{ leftLabel }}</button>
          </DropdownMenuItem>
        </ItemHeaderMenu>
      </template>
    </div>
  </div>
</template>

<script lang="ts">
import { createSharedComposable, useMediaQuery } from '@vueuse/core'
import { defineAsyncComponent } from 'vue'

// Home has dedicated desktop controls. Share one listener across rows and
// only load the overflow menu when a list actually needs it.
const useDesktopActions = createSharedComposable(() => useMediaQuery('(min-width: 768px) and (hover: hover) and (pointer: fine)'))
const ItemHeaderMenu = defineAsyncComponent(() => import('./ItemHeaderMenu.vue'))
</script>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { DropdownMenuItem } from 'reka-ui'
import { t } from '../i18n'
import AppIcon, { type AppIconName } from './AppIcon.vue'
const desktop = useDesktopActions()

const props = defineProps<{
  label: string
  rightLabel: string
  leftLabel: string
  rightIcon?: string
  leftIcon?: string
  disabled?: boolean
  destructive?: boolean
}>()
const emit = defineEmits<{ right: []; left: [] }>()
const offset = ref(0)
const hintIcon = computed(() => (offset.value > 0 ? props.rightIcon : props.leftIcon) as AppIconName | 'pause' | 'play' | undefined)
const threshold = 76
const edge = 24 // ChatLayout's back/sidebar gesture and the browser's opposite edge.
let origin: Touch | undefined
let horizontal = false
let suppressUntil = 0

function reset() {
  origin = undefined
  horizontal = false
  offset.value = 0
}

function start(event: TouchEvent) {
  reset()
  suppressUntil = 0
  if (props.disabled || event.touches.length !== 1 || event.defaultPrevented) return
  if (!(event.target instanceof Element) || !event.target.closest('.list-row')) return
  const touch = event.touches[0]
  if (touch.clientX <= edge || touch.clientX >= window.innerWidth - edge) return
  origin = touch
}

function move(event: TouchEvent) {
  if (!origin) return
  if (event.touches.length !== 1 || props.disabled) return reset()
  const touch = event.touches[0]
  const dx = touch.clientX - origin.clientX
  const dy = touch.clientY - origin.clientY
  if (!horizontal) {
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) return
    if (Math.abs(dx) < Math.abs(dy) * 1.5) return reset()
    horizontal = true
  }
  offset.value = (dx > 0 ? props.rightLabel : props.leftLabel) ? Math.max(-144, Math.min(144, dx)) : 0
}

function finish(event: TouchEvent) {
  if (!origin || !horizontal) return reset()
  if (event.cancelable) event.preventDefault()
  suppressUntil = performance.now() + 450
  const end = event.changedTouches[0]
  const dx = end.clientX - origin.clientX
  const dy = end.clientY - origin.clientY
  const ready = !event.touches.length && !props.disabled && Math.abs(dx) >= threshold
    && Math.abs(dx) > Math.abs(dy) * 1.5 && dx * offset.value > 0
  reset()
  if (!ready) return
  if (dx > 0 && props.rightLabel) emit('right')
  if (dx < 0 && props.leftLabel) emit('left')
}

function guardClick(event: MouseEvent) {
  if (!event.detail || performance.now() >= suppressUntil) return
  event.preventDefault()
  event.stopPropagation()
}
</script>

<style scoped>
.swipe-row {
  position: relative;
  min-width: 0;
  touch-action: pan-y pinch-zoom;
  --row-highlight: color-mix(in srgb, var(--bg3) 60%, transparent);
}
.swipe-row--dragging { overflow: hidden; border-radius: var(--radius); }
.swipe-row:not(.swipe-row--quick) {
  padding-block: var(--space-1);
  border-bottom: 1px solid var(--border);
}
.swipe-content { position: relative; min-width: 0; }
.swipe-content :deep(.list-row:focus-visible) { background: var(--row-highlight); }
.swipe-content :deep(.item-menu-trigger) {
  position: absolute;
  right: -6px;
  top: 50%;
  transform: translateY(-50%);
  width: var(--touch);
  height: var(--touch);
}
/* Outrank the row's own padding-inline regardless of chunk load order. */
.swipe-row .swipe-content--menu :deep(.list-row) {
  padding-right: calc(var(--space-3) + var(--touch));
}
.swipe-hint {
  position: absolute;
  inset-block: 0;
  display: grid;
  justify-items: center;
  align-content: center;
  gap: 2px;
  overflow: hidden;
  color: var(--accent);
  background: color-mix(in srgb, currentColor 9%, transparent);
  font-size: var(--text-xs);
  text-align: center;
}
.swipe-hint--left { right: 0; }
.swipe-hint--danger { color: var(--error-text); }
.swipe-hint--ready { background: color-mix(in srgb, currentColor 20%, transparent); font-weight: 600; }
@media (min-width: 768px) and (hover: hover) and (pointer: fine) {
  .swipe-content:not(:hover):not(:focus-within) :deep(.item-menu-trigger:not([aria-expanded="true"])) {
    opacity: 0;
    pointer-events: none;
  }
  .swipe-content:hover :deep(.list-row:not(:disabled):not(:active)) { background: var(--row-highlight); }
}
</style>
