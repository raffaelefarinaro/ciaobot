<template>
  <div
    ref="root"
    class="title-rail"
    :class="{ 'title-rail--settled': !moving }"
    :style="{ '--pad-l': `${pad.left}px`, '--pad-r': `${pad.right}px` }"
    role="group"
    :aria-label="`${groupLabel}, ${t('{n} of {total}').replace('{n}', String(neighbours.index + 1)).replace('{total}', String(items.length))}`"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @lostpointercapture.self="onPointerCancel"
  >
    <!-- One item fills the strip; the neighbours sit off-screen and only slide in
         while a swipe or a step is under way, so the title keeps its place. -->
    <PopoverRoot v-model:open="recentOpen">
      <div
        ref="strip"
        class="title-rail-strip"
        @scroll.passive="onScroll"
        @wheel="onWheel"
      >
        <component
          v-for="entry in items"
          :key="entry.id"
          :is="$slots.recent && entry.id === currentId ? PopoverTrigger : 'button'"
          type="button"
          class="title-rail-item"
          :class="{
            'title-rail-item--recent': $slots.recent && entry.id === currentId,
            'title-rail-item--activity': activity?.length && entry.id === currentId,
          }"
          :aria-label="entry.label"
          :aria-current="entry.id === currentId ? 'page' : undefined"
          :aria-description="$slots.recent && entry.id === currentId ? recentDescription : undefined"
          :tabindex="entry.id === currentId ? 0 : -1"
          @click.capture="preventDragClick"
          @dblclick="onItemDblclick(entry.id)"
          @keydown="onItemKeydown($event, entry.id)"
        >
          <span class="title-rail-line">
            <span v-if="entry.titlePending" class="chat-title-shimmer" aria-hidden="true" />
            <template v-else>
              <span
                class="title-rail-title"
                :class="{ 'pane-title chat-title': entry.id === currentId }"
                :title="entry.title"
              >{{ entry.title }}</span>
              <!-- Decorative: the repository is in the item's accessible name. -->
              <CodeMark :repo="entry.repo" />
            </template>
            <AppIcon v-if="$slots.recent && entry.id === currentId" name="chevron" :size="14" class="title-rail-disclosure" />
          </span>
          <span v-if="activity?.length && entry.id === currentId" class="title-rail-subline">
            <span class="title-rail-project">{{ entry.subtitle }}</span>
            <span
              v-for="badge in activity"
              :key="badge.kind"
              class="title-rail-count"
              :title="`${badge.label}: ${badge.count}`"
            ><ActivityGlyph :kind="badge.kind" />{{ badge.count }}</span>
          </span>
          <span v-else class="title-rail-project">{{ entry.subtitle }}</span>
        </component>
      </div>
      <PopoverPortal v-if="$slots.recent">
        <PopoverContent
          as-child
          side="bottom"
          :side-offset="8"
          :collision-padding="8"
          position-strategy="fixed"
          @open-auto-focus="focusFirstRecent"
          @close-auto-focus="finishTabExit"
        >
          <div
            ref="recentsEl"
            :aria-labelledby="recentHeadingId"
            class="title-rail-recents"
            data-recent-chats
            @keydown.capture="tabOutOfRecents"
            @keydown="onRecentsKeydown"
          >
            <slot name="recent" :close="closeRecents" :heading-id="recentHeadingId" />
          </div>
        </PopoverContent>
      </PopoverPortal>
    </PopoverRoot>

    <!-- One segment per item on the header's bottom edge, under the title. The bright
         one follows the strip's scroll, so it moves with a finger mid-swipe. -->
    <div
      v-if="!activity && items.length > 1"
      class="title-rail-track"
      aria-hidden="true"
      :style="{ '--n': items.length, '--pos': position, ...(trackDrop === null ? {} : { bottom: `${-trackDrop}px` }) }"
    >
      <span
        v-for="entry in items"
        :key="entry.id"
        class="title-rail-seg"
        :class="entry.mark && `title-rail-seg--${entry.mark}`"
      />
      <span class="title-rail-seg-current" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, useSlots, watch } from 'vue'
import { PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui'
import {
  RAIL_SETTLE_MS,
  RAIL_SLIDE_MS,
  railNeighbours,
  settledIndex,
  type RailItem,
} from '../lib/titleRail'
import { prefersReducedMotion } from '../lib/motion'
import { t } from '../i18n'
import AppIcon from './AppIcon.vue'
import ActivityGlyph, { type ActivityGlyphKind } from './ActivityGlyph.vue'
import CodeMark from './CodeMark.vue'

/**
 * The swipeable title rail of an open item's header: a chat, or an automation.
 * Chats supply aggregate activity instead of a track. Each other track segment
 * shows its item's state with the app's marks in miniature,
 * told apart by shape and motion (DESIGN.md "Activity glyphs"): needs you is the
 * alert triangle, working the chase, unread the news dot; a quiet item is a plain
 * segment.
 *
 * The host marks itself `data-rail-host` and its reading column
 * `data-rail-column`, so the title centres on the column rather than the header;
 * an element that leans or slides with the rail carries `data-rail-lean`.
 */
const props = defineProps<{
  items: RailItem[]
  currentId: string
  groupLabel: string
  busy?: boolean
  activity?: { kind: ActivityGlyphKind; label: string; count: number }[]
}>()

const emit = defineEmits<{
  select: [id: string]
  rename: []
  // A downward drag on the title: how far, in px, so the pane can follow the finger.
  pull: [dy: number]
  // The drag ended: the distance and speed (px per ms) decide close or spring back.
  pullEnd: [dy: number, velocity: number]
  // How far the strip sits from the current item (-1 to 1) mid-swipe, so the
  // transcript can lean the same way.
  lean: [fraction: number]
}>()

const neighbours = computed(() => railNeighbours(props.items.map(i => i.id), props.currentId))
const slots = useSlots()
const recentOpen = ref(false)
const recentsEl = ref<HTMLElement | null>(null)
const recentHeadingId = useId()
const recentDescription = computed(() => props.activity
  ? [props.groupLabel, ...props.activity.map(badge => `${badge.label}: ${badge.count}`)].join(', ')
  : t('Recently opened chats'))

function closeRecents(): void { recentOpen.value = false }

function recentRows(): HTMLButtonElement[] {
  return Array.from(recentsEl.value?.querySelectorAll<HTMLButtonElement>('button:not(:disabled):not([role="tab"])') ?? [])
}

function focusFirstRecent(event: Event): void {
  if (focusRecentRow('first')) event.preventDefault()
}

// Focus a row of the open popover: a step wraps; from outside the rows, +1 is the first.
function focusRecentRow(to: 1 | -1 | 'first' | 'last'): boolean {
  const rows = recentRows()
  if (!rows.length) return false
  const at = rows.indexOf(document.activeElement as HTMLButtonElement)
  const index = to === 'first' ? 0 : to === 'last' ? rows.length - 1
    : at < 0 ? (to === 1 ? 0 : rows.length - 1)
    : (at + to + rows.length) % rows.length
  rows[index].focus()
  return true
}

function onRecentsKeydown(event: KeyboardEvent): void {
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  const to = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1
    : event.key === 'Home' ? 'first' : event.key === 'End' ? 'last' : null
  if (to !== null && focusRecentRow(to)) event.preventDefault()
}

/**
 * The keyboard way into Recently opened: opens on the first row;
 * while it is open, steps to the next row.
 */
function openRecents(): boolean {
  if (!slots.recent) return false
  if (!recentOpen.value) { recentOpen.value = true; return true }
  focusRecentRow(1)
  return true
}

// Reka loops Tab in the popup. At either end, continue in the header's natural
// tab order instead. Escape still uses Reka's normal focus return.
let tabbingOut = false
function tabOutOfRecents(event: KeyboardEvent): void {
  if (event.key !== 'Tab') return
  const items = (event.currentTarget as HTMLElement).querySelectorAll('button:not(:disabled):not([tabindex="-1"])')
  const edge = items[event.shiftKey ? 0 : items.length - 1]
  if (edge && event.target !== edge) return
  const trigger = strip.value?.querySelector<HTMLButtonElement>('[aria-current="page"]')
  if (!trigger) return
  event.stopImmediatePropagation()
  tabbingOut = true
  closeRecents()
  trigger.focus({ preventScroll: true })
}

function finishTabExit(event: Event): void {
  if (tabbingOut) event.preventDefault()
  tabbingOut = false
}

function onItemDblclick(id: string): void {
  if (id !== props.currentId) return
  closeRecents()
  emit('rename')
}

// The arrow keys on the focused title step to the neighbour, with the same slide as a swipe.
function onItemKeydown(e: KeyboardEvent, id: string): void {
  if (id !== props.currentId) return
  // Browser chords (Alt+ArrowLeft is Back) are not rail gestures.
  if (e.altKey || e.ctrlKey || e.metaKey) return
  const direction = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0
  if (!direction) return
  if (slide(direction)) e.preventDefault()
}

// Settle logic: a neighbour is chosen only after a real finger or wheel gesture.
// Programmatic centring, focus-induced scrolling and screen-reader scrolling
// move the strip without a gesture, so they never switch the chat.
const strip = ref<HTMLElement | null>(null)
const root = ref<HTMLElement | null>(null)
// How far the header's bottom edge sits below the rail. The header is 61px on desktop
// and taller on a phone (safe area, 44px targets), so it is measured, not assumed.
const trackDrop = ref<number | null>(null)
// The title centres on the chat's reading column, not on the header: close sits
// before the rail and the header actions after it, and Chat details can take the
// pane's right side. Padding the rail's longer side moves its centre onto the
// column's; the rail never grows, so the title only gives up room, never overlaps.
const pad = ref({ left: 0, right: 0 })
function readingColumn(): HTMLElement | null {
  return root.value?.closest('[data-rail-host]')?.querySelector<HTMLElement>('[data-rail-column]') ?? null
}
function measureTrack(): void {
  const rail = root.value
  const column = readingColumn()
  if (rail && column) {
    const r = rail.getBoundingClientRect()
    const c = column.getBoundingClientRect()
    // The column may be mid-lean or mid-arrival (a translateX on the lean element);
    // measure where it rests, not where the animation has it right now.
    const moving = column.closest<HTMLElement>('[data-rail-lean]')
    const shift = moving && typeof DOMMatrixReadOnly === 'function'
      ? new DOMMatrixReadOnly(getComputedStyle(moving).transform === 'none' ? undefined : getComputedStyle(moving).transform).m41
      : 0
    const centre = c.left - shift + c.width / 2
    const before = centre - r.left
    const after = r.right - centre
    pad.value = before > 0 && after > 0
      ? { left: Math.max(0, before - after), right: Math.max(0, after - before) }
      : { left: 0, right: 0 }
  }
  const header = rail?.closest('.pane-header')
  if (!rail || !header) { trackDrop.value = null; return }
  trackDrop.value = header.getBoundingClientRect().bottom - rail.getBoundingClientRect().bottom
}
let headerObserver: ResizeObserver | null = null
// Fractional index the strip shows (1.4 = forty percent of the way to the third chat).
const position = ref(neighbours.value.index)
// The track's highlight animates on its own only when the strip is at rest; mid-swipe it follows the scroll.
const moving = ref(false)
function trackPosition(): void {
  const el = strip.value
  position.value = el && el.clientWidth ? el.scrollLeft / el.clientWidth : neighbours.value.index
  emit('lean', Math.max(-1, Math.min(1, position.value - neighbours.value.index)))
}
let gestureSeen = false
// Captured at wheel input, before a resize-induced scroll can distort geometry.
let wheelFraction: number | null = null
let timer: ReturnType<typeof setTimeout> | null = null

function itemEls(): HTMLElement[] {
  return Array.from(strip.value?.querySelectorAll<HTMLElement>('.title-rail-item') ?? [])
}

function centredLeft(item: HTMLElement, el: HTMLElement): number {
  return item.offsetLeft + item.offsetWidth / 2 - el.clientWidth / 2
}

function boundedLeft(left: number, index = neighbours.value.index): number {
  const el = strip.value
  const items = itemEls()
  const current = items[index]
  if (!el || !current) return left
  const min = centredLeft(items[index - 1] ?? current, el)
  const max = centredLeft(items[index + 1] ?? current, el)
  return Math.max(min, Math.min(max, left))
}

// Instant, no animation: puts the current item in view.
function centre(): void {
  const el = strip.value
  const cur = itemEls()[neighbours.value.index]
  if (timer) { clearTimeout(timer); timer = null }
  gestureSeen = false
  wheelFraction = null
  moving.value = false
  if (el && cur) el.scrollLeft = centredLeft(cur, el)
  position.value = neighbours.value.index
  emit('lean', 0)
}

/**
 * Slide the neighbour in, then switch to it: the keyboard path (arrow keys, the
 * previous/next shortcut) gets the same motion as a swipe. With reduced
 * motion the switch is immediate. Returns false when there is no neighbour.
 */
let sliding: ReturnType<typeof setTimeout> | null = null
function slide(direction: -1 | 1): boolean {
  const target = direction < 0 ? neighbours.value.previous : neighbours.value.next
  if (!target || sliding || props.busy) return false
  const el = strip.value
  const to = itemEls()[neighbours.value.index + direction]
  if (!el || !to || prefersReducedMotion()) {
    emit('select', target)
    return true
  }
  gestureSeen = false
  wheelFraction = null
  el.scrollTo({ left: centredLeft(to, el), behavior: 'smooth' })
  sliding = setTimeout(() => { sliding = null; emit('select', target) }, RAIL_SLIDE_MS)
  return true
}

defineExpose({ slide, openRecents })

function settle(): void {
  timer = null
  moving.value = false
  if (sliding || !gestureSeen || !strip.value) return
  gestureSeen = false
  const fraction = wheelFraction
  wheelFraction = null
  const i = fraction === null
    ? settledIndex(strip.value.scrollLeft + strip.value.clientWidth / 2, itemEls().map(e => e.offsetLeft + e.offsetWidth / 2))
    : neighbours.value.index + (fraction <= -0.5 ? -1 : fraction > 0.5 ? 1 : 0)
  const boundedIndex = Math.max(neighbours.value.index - 1, Math.min(neighbours.value.index + 1, i))
  const target = props.items[boundedIndex]
  if (target && target.id !== props.currentId) { emit('select', target.id); return }
  // Settled on the current item but off centre (a wheel nudge short of halfway): spring back.
  // Without scroll-snap nothing else re-centres it.
  const cur = itemEls()[neighbours.value.index]
  if (cur && Math.abs(strip.value.scrollLeft - (cur.offsetLeft + cur.offsetWidth / 2 - strip.value.clientWidth / 2)) > 1) restoreCurrentTitle()
}

function onScroll(): void {
  moving.value = true
  trackPosition()
  if (timer) clearTimeout(timer)
  timer = setTimeout(settle, RAIL_SETTLE_MS)
}

// Only a sideways wheel is a strip gesture; a vertical one is the page scrolling. The strip
// is not a native scroller, so a sideways wheel moves it here, then settles like a swipe.
function onWheel(e: WheelEvent): void {
  if (props.items.length < 2) return
  if (Math.abs(e.deltaX) <= Math.abs(e.deltaY) || !strip.value || sliding || props.busy || drag) return
  e.preventDefault()
  gestureSeen = true
  const el = strip.value
  const items = itemEls()
  const index = neighbours.value.index
  const current = items[index]
  if (current && wheelFraction !== null && el.clientWidth) {
    // Scroll events may describe an old offset in new geometry; accumulate
    // input from the last wheel position instead of rebasing on scrollLeft.
    wheelFraction = Math.max(items[index - 1] ? -1 : 0, Math.min(items[index + 1] ? 1 : 0, wheelFraction + e.deltaX / el.clientWidth))
    const from = centredLeft(current, el)
    const next = items[index + Math.sign(wheelFraction)]
    el.scrollLeft = next ? from + (centredLeft(next, el) - from) * Math.abs(wheelFraction) : from
  } else {
    el.scrollLeft = boundedLeft(el.scrollLeft + e.deltaX)
    if (current) {
      const from = centredLeft(current, el)
      const direction = Math.sign(el.scrollLeft - from)
      const next = items[index + direction]
      const distance = next ? Math.abs(centredLeft(next, el) - from) : 0
      wheelFraction = distance ? Math.max(-1, Math.min(1, (el.scrollLeft - from) / distance)) : 0
    }
  }
  onScroll()
}

watch(
  () => [props.currentId, props.items.length],
  () => { void nextTick(centre) },
  { flush: 'post' },
)

watch(() => props.busy, (busy, wasBusy) => {
  if (wasBusy && !busy) centre()
})

/**
 * Pointer gestures on the title. After 8px the drag locks to an axis:
 * - down: the pane follows the finger (`pull`), and on release it closes or springs back (`pullEnd`);
 * - sideways, for every pointer type: the strip follows the pointer, then settles on the
 *   neighbour or back. The strip is not a native scroller, so touch goes through here too.
 * An upward drag does nothing, so the page keeps its own scrolling.
 */
const PULL_LOCK_PX = 8
let drag: { id: number; x0: number; y0: number; t0: number; left0: number; axis: 'x' | 'y' | 'none' | null } | null = null
let didDrag = false
let dragListeners: AbortController | null = null

function clearDrag(): void {
  drag = null
  dragListeners?.abort()
  dragListeners = null
}

function preventDragClick(e: MouseEvent): void {
  if (e.detail > 0 && didDrag) e.stopImmediatePropagation()
}

function onPointerDown(e: PointerEvent): void {
  if (e.button !== 0 || sliding || props.busy || drag) return
  didDrag = false
  drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, t0: performance.now(), left0: strip.value?.scrollLeft ?? 0, axis: null }
  // The release can land outside the rail, or iOS can suspend the view
  // without sending pointerup. Only listen while this rail owns a drag.
  dragListeners = new AbortController()
  const { signal } = dragListeners
  // A new primary contact of the same type proves the old one ended,
  // even if WebKit delivered no terminal event at all.
  const pointerType = e.pointerType
  window.addEventListener('pointerdown', next => {
    if (next.isPrimary && next.pointerType === pointerType) cancelDrag()
  }, { capture: true, signal })
  window.addEventListener('pointerup', onPointerUp, { capture: true, signal })
  window.addEventListener('pointercancel', onPointerCancel, { capture: true, signal })
  window.addEventListener('blur', cancelDrag, { signal })
  window.addEventListener('pagehide', cancelDrag, { signal })
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) cancelDrag()
  }, { signal })
}
function onPointerMove(e: PointerEvent): void {
  if (!drag || e.pointerId !== drag.id) return
  const dx = e.clientX - drag.x0
  const dy = e.clientY - drag.y0
  if (!drag.axis) {
    if (Math.hypot(dx, dy) < PULL_LOCK_PX) return
    didDrag = true
    drag.axis = Math.abs(dy) > Math.abs(dx) ? (dy > 0 ? 'y' : 'none') : 'x'
    if (drag.axis === 'x' && gestureSeen) {
      // The pointer now owns the rail; a paused drag must not settle the wheel.
      gestureSeen = false
      wheelFraction = null
      if (timer) { clearTimeout(timer); timer = null }
    }
    if (drag.axis === 'x' || drag.axis === 'y') root.value?.setPointerCapture(drag.id)
  }
  if (drag.axis === 'y') {
    emit('pull', Math.max(0, dy))
  } else if (drag.axis === 'x' && strip.value) {
    strip.value.scrollLeft = boundedLeft(drag.left0 - dx)
    onScroll()
  }
}
function onPointerUp(e: PointerEvent): void {
  if (!drag || e.pointerId !== drag.id) return
  const d = drag
  clearDrag()
  const dx = e.clientX - d.x0
  const dy = e.clientY - d.y0
  const velocity = (d.axis === 'y' ? dy : Math.abs(dx)) / Math.max(1, performance.now() - d.t0)
  if (d.axis === 'y') emit('pullEnd', Math.max(0, dy), velocity)
  if (d.axis === 'x' && strip.value) {
    const width = strip.value.clientWidth || 1
    const passed = Math.abs(dx) > width * 0.25 || (velocity > 0.45 && Math.abs(dx) > 30)
    const direction = dx < 0 ? 1 : -1
    if (!passed || !slide(direction)) {
      restoreCurrentTitle()
    }
  }
}

function onPointerCancel(e: PointerEvent): void {
  if (drag && e.pointerId === drag.id) cancelDrag()
}

function cancelDrag(): void {
  if (!drag) return
  const d = drag
  clearDrag()
  gestureSeen = false
  wheelFraction = null
  if (timer) { clearTimeout(timer); timer = null }
  moving.value = false
  if (d.axis === 'y') emit('pullEnd', 0, 0)
  if (d.axis !== 'y') restoreCurrentTitle()
}

function restoreCurrentTitle(): void {
  if (!strip.value) return
  if (timer) { clearTimeout(timer); timer = null }
  gestureSeen = false
  wheelFraction = null
  moving.value = false
  const cur = itemEls()[neighbours.value.index]
  strip.value.scrollTo({ left: cur ? centredLeft(cur, strip.value) : 0, behavior: 'smooth' })
  position.value = neighbours.value.index
  emit('lean', 0)
}

onMounted(() => {
  measureTrack()
  centre()
  const header = root.value?.closest('.pane-header')
  if (header && typeof ResizeObserver === 'function') {
    headerObserver = new ResizeObserver(() => {
      measureTrack()
      const wasGesturing = gestureSeen
      // Padding is reactive; read item geometry only after Vue renders it.
      void nextTick(() => {
        if (!strip.value || (wasGesturing && !gestureSeen)) return
        if (!gestureSeen || wheelFraction === null) { centre(); return }
        const el = strip.value
        const items = itemEls()
        const index = neighbours.value.index
        const fraction = wheelFraction
        const current = items[index]
        const next = items[index + Math.sign(fraction)]
        if (current && next) {
          const from = centredLeft(current, el)
          el.scrollLeft = from + (centredLeft(next, el) - from) * Math.abs(fraction)
        }
      })
    })
    headerObserver.observe(header)
    if (root.value) headerObserver.observe(root.value)
    // The column moves when Chat details opens or closes, without resizing the header.
    const column = readingColumn()
    if (column) headerObserver.observe(column)
  }
})

onBeforeUnmount(() => {
  if (drag?.axis === 'y') cancelDrag()
  else clearDrag()
  headerObserver?.disconnect()
  headerObserver = null
  if (sliding) clearTimeout(sliding)
  sliding = null
  if (timer) clearTimeout(timer)
  timer = null
})
</script>

<style scoped src="./titleShimmer.css"></style>

<style scoped>
/* The current title is centred between close and the header actions. */
.title-rail {
  --title-rail-pad-left: var(--pad-l);
  --title-rail-pad-right: var(--pad-r);
  --title-rail-item-align: center;
  padding-left: var(--title-rail-pad-left);
  padding-right: var(--title-rail-pad-right);
  touch-action: pinch-zoom; position: relative; display: flex; flex-direction: column;
  justify-content: center; min-width: 0; flex: 1 1 auto;
}
/* Never make this strip user-scrollable (overflow auto or scroll): on iOS 26+ a native
   scroller near the top edge gets the system's soft scroll-edge blur over the title.
   Swipes are handled by the pointer and wheel handlers; scrollLeft still moves it. */
.title-rail-strip { position: relative; display: flex; overflow: hidden; touch-action: pinch-zoom; min-width: 0; }
.title-rail-item { flex: 0 0 100%; min-height: var(--touch); min-width: 0;
  padding: 0 8px; display: flex; flex-direction: column; align-items: var(--title-rail-item-align); justify-content: center; border: 0; background: none; color: var(--fg);
  font: inherit; text-align: center; cursor: default; }
.title-rail-item:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; border-radius: var(--radius-xs); }
.title-rail-line { flex: none; display: flex; align-items: center; justify-content: center; gap: 6px; max-width: 100%; min-width: 0; }
.title-rail-item--recent { cursor: pointer; }
.title-rail-item--recent .title-rail-line { position: relative; max-width: calc(100% - var(--space-5)); }
.title-rail-disclosure { position: absolute; inset-inline-start: calc(100% + var(--space-1)); color: var(--fg3); transform: rotate(90deg); }
.title-rail-item[aria-expanded="true"] .title-rail-disclosure { transform: rotate(-90deg); }
.title-rail-recents {
  z-index: 100;
  box-sizing: border-box;
  width: min(22.5rem, var(--reka-popper-available-width, calc(100vw - 16px)));
  max-width: calc(100vw - 16px);
  max-height: var(--reka-popper-available-height);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: var(--space-1);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-elev);
  box-shadow: 0 16px 36px -12px rgb(0 0 0 / 60%);
}
.title-rail-title { flex: 0 1 auto; min-width: 0; display: block; max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: var(--text-lg); font-weight: 600; line-height: 1.25; }
/* The shared header shimmer sizes itself with `flex-basis: 10rem` for a row; the rail's
   items are columns, where that basis is a height. Keep it a 10rem by 12px bar on the
   title line. */
.title-rail-item .chat-title-shimmer { flex: none; width: 10rem; max-width: 100%; height: 12px; margin-block: calc((var(--text-lg) * 1.25 - 12px) / 2); }
.title-rail-project { flex: none; display: block; max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font: var(--text-xs)/1.3 var(--font-mono); color: var(--ink-project, var(--fg3)); }
.title-rail-subline, .title-rail-count {
  display: flex;
  align-items: center;
  min-width: 0;
  max-width: 100%;
  gap: 6px;
}
.title-rail-subline .title-rail-project { flex: 0 1 auto; }
.title-rail-count {
  flex: none;
  gap: 3px;
  padding: 0 5px;
  height: 1.45em;
  border-radius: 5px;
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: color-mix(in srgb, var(--accent) 72%, var(--fg));
  font: 500 var(--text-xs)/1 var(--font-mono);
  font-variant-numeric: tabular-nums;
}
.title-rail-count .activity-glyph { transform: scale(.91); color: currentColor; }
.title-rail-item--activity { container-type: inline-size; }
@container (width < 155px) {
  .title-rail-subline { gap: 3px; }
  .title-rail-count { padding-inline: 2px; gap: 2px; }
}
@container (width < 100px) {
  .title-rail-subline .title-rail-project { display: none; }
  .title-rail-count { flex-shrink: 1; padding-inline: 1px; gap: 1px; }
  .title-rail-count .activity-glyph { flex-shrink: 1; min-width: 0; overflow: hidden; }
}
/* A phone header is one row: the menu, this title and the ⋯ control. The title
   steps down to body size there so more of it fits between the two buttons; it
   stays one line, with the project beneath it. Same breakpoint as PaneHeader's
   phone grid. */
@media (max-width: 768px) {
  .title-rail-item .title-rail-title { font-size: var(--text-base); }
  .title-rail-item .chat-title-shimmer { margin-block: calc((var(--text-base) * 1.25 - 12px) / 2); }
}
/* On the header's bottom edge: the measured drop sets `bottom`; this fallback is the
   61px desktop header with the rail centred in it. */
.title-rail-track { --gap: 3px; position: absolute; left: calc(var(--title-rail-pad-left) + (100% - var(--title-rail-pad-left) - var(--title-rail-pad-right)) / 2); bottom: calc((var(--touch) - 61px) / 2); transform: translateX(-50%);
  width: min(60%, calc(var(--n) * 31px)); height: 2px; display: flex; gap: var(--gap); pointer-events: none; }
.title-rail-seg { flex: 1 1 0; min-width: 4px; height: 2px; border-radius: 1px; background: var(--border-strong); }
.title-rail-seg-current { position: absolute; top: 0; left: 0; height: 2px; border-radius: 1px; background: var(--fg);
  width: calc((100% - (var(--n) - 1) * var(--gap)) / var(--n));
  transform: translateX(calc(var(--pos) * (100% + var(--gap)))); }
.title-rail-seg { position: relative; }
/* Marks sit just above their segment, inside the header's bottom padding, at most 4px tall, clear of the project line. */
.title-rail-seg--unread::after { content: ""; position: absolute; left: 50%; bottom: 3px; width: 3px; height: 3px; margin-left: -1.5px; border-radius: 50%; background: var(--fg2); }
.title-rail-seg--needs::after { content: ""; position: absolute; left: 50%; bottom: 3px; width: 0; height: 0; margin-left: -3px;
  border-left: 3px solid transparent; border-right: 3px solid transparent; border-bottom: 4px solid var(--accent); }
.title-rail-seg--working { background: linear-gradient(90deg, var(--border-strong) 0 35%, var(--fg2) 45% 55%, var(--border-strong) 65% 100%);
  background-size: 300% 100%; animation: title-rail-chase 1.4s linear infinite; }
@keyframes title-rail-chase { from { background-position: 100% 0; } to { background-position: 0 0; } }
.title-rail--settled .title-rail-seg-current { transition: transform 220ms var(--ease); }
@media (prefers-reduced-motion: reduce) {
  .title-rail--settled .title-rail-seg-current { transition: none; }
  /* Still, but still a different shape: a dashed segment. */
  .title-rail-seg--working { animation: none; background: repeating-linear-gradient(90deg, var(--fg3) 0 4px, transparent 4px 7px); }
}
</style>
