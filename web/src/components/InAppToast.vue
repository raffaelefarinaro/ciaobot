<template>
  <TransitionGroup
    :key="store.activeWorkspace"
    tag="div"
    name="toast"
    class="toast-stack"
    :class="{ 'toast-stack--under-modal': modalOpen }"
    @before-leave="freezeToast"
  >
    <div
      v-for="toast in visibleToasts"
      :key="toast.id"
      class="toast"
      :data-chat-id="toast.chat_id"
      :data-notification-kind="toast.notificationKind"
      :data-notification-event-id="toast.notificationEventId"
      :class="{
        'toast-error': toast.variant === 'error',
        'toast--inline': toast.variant !== 'error' && (toast.onAction || toast.linkUrl),
        'toast-swiping': swipeId === toast.id,
      }"
      :style="swipeId === toast.id ? swipeStyle : undefined"
      :role="toast.variant === 'error' ? 'alert' : 'status'"
      @click="onClick(toast)"
      @pointerdown="onPointerDown(toast, $event)"
      @pointermove="onPointerMove($event)"
      @pointerup="onPointerUp(toast)"
      @pointercancel="onPointerUp(toast)"
    >
      <div class="toast-title">{{ toast.title }}</div>
      <div class="toast-body">{{ toast.body }}</div>
      <button
        v-if="toast.variant === 'error' && !toast.noFix"
        class="toast-fix"
        @click.stop="onFix(toast)"
      >{{ toast.restoreDraft ? t('Restore draft') : (toast.fixRoute ? (toast.fixLabel || t('Fix in Settings')) : t('Fix this error')) }}</button>
      <button
        v-else-if="toast.onAction"
        class="toast-link toast-action"
        type="button"
        @click.stop="onAction(toast)"
      >{{ toast.actionLabel || t('Open') }}</button>
      <a
        v-else-if="toast.linkUrl"
        class="toast-link"
        :href="toast.linkUrl"
        target="_blank"
        rel="noopener noreferrer"
        @click.stop
      >{{ toast.linkLabel || t('Open') }}</a>
      <button
        class="toast-close"
        @click.stop="onDismiss(toast)"
        :aria-label="t('Dismiss')"
      >&times;</button>
    </div>
  </TransitionGroup>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useProjectStore } from '../stores/projects'
import { t } from '../i18n'
import { errorToast } from './errorToast'
import { clearChatDraft } from '../lib/chatDrafts'
import { useModalOpen } from '../composables/useModalOpen'
import type { InAppToast } from '../lib/types'
import { nativeHaptic } from '../lib/pwaPlatform'

const store = useProjectStore()
const router = useRouter()
const modalOpen = useModalOpen()
// Take the outgoing row out of flex flow at its current size, so Vue can
// measure the remaining rows' destinations without wrapping the last toast.
function freezeToast(el: Element) {
  if (!(el instanceof HTMLElement)) return
  el.inert = true
  el.style.width = `${el.offsetWidth}px`
  el.style.top = `${el.offsetTop}px`
  el.style.right = '0'
}
const visibleToasts = computed(() => store.toasts.filter((toast) => {
  if (toast.undo && toast.undo.workspace !== store.activeWorkspace) return false
  if (toast.restoreDraft?.workspace && toast.restoreDraft.workspace !== store.activeWorkspace) return false
  if (!toast.chat_id) return true
  const project = toast.project_id
    ? store.projects.find(p => p.project_id === toast.project_id)
    : store.projectFor(toast.chat_id)
  return !!project && project.workspace === store.activeWorkspace
}))

// In the iOS app a toast arriving on screen taps the hand: an error one with
// the error haptic, any other with a light tap. Toasts held back for another
// workspace stay silent until they show.
const announced = new Set<number>()
watch(visibleToasts, (shown) => {
  for (const toast of shown) {
    if (announced.has(toast.id)) continue
    announced.add(toast.id)
    if (document.visibilityState === 'visible') nativeHaptic(toast.variant === 'error' ? 'error' : 'tap')
  }
}, { immediate: true })

// ── Swipe-to-dismiss ────────────────────────────────────────────────────────
// Horizontal drag past a threshold dismisses the toast. Tracked per-toast so
// only the one under the finger moves. A movement threshold before we treat a
// gesture as a swipe keeps plain taps (which open the linked chat) working.
const SWIPE_DISMISS_PX = 80
const swipeId = ref<number | null>(null)
const swipeStartX = ref(0)
const swipeDX = ref(0)
const swiping = ref(false)

const swipeStyle = computed(() => ({
  transform: `translateX(${swipeDX.value}px)`,
  opacity: String(Math.max(0, 1 - Math.abs(swipeDX.value) / (SWIPE_DISMISS_PX * 2))),
}))

function onPointerDown(toast: InAppToast, e: PointerEvent) {
  if (e.pointerType === 'mouse' && e.button !== 0) return
  // Capturing the pointer on the toast div also redirects the compatibility
  // `click` event to it, so a press starting on a button or the link action
  // (Fix/Close / "What's new") would never reach that element's own handler.
  // Skip swipe tracking entirely when the gesture starts on either and let the
  // click behave normally.
  if ((e.target as HTMLElement | null)?.closest('button, a.toast-link')) return
  swipeId.value = toast.id
  swipeStartX.value = e.clientX
  swipeDX.value = 0
  swiping.value = false
  ;(e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId)
}

function onPointerMove(e: PointerEvent) {
  if (swipeId.value === null) return
  swipeDX.value = e.clientX - swipeStartX.value
  if (Math.abs(swipeDX.value) > 6) swiping.value = true
}

function onPointerUp(toast: InAppToast) {
  if (swipeId.value === null) return
  const dismissed = Math.abs(swipeDX.value) >= SWIPE_DISMISS_PX
  swipeId.value = null
  swipeDX.value = 0
  if (dismissed) onDismiss(toast)
}

// A deliberate "no thanks" on a recovered-draft toast gives up the draft for
// good — otherwise it would keep reappearing on every future reload.
function onDismiss(toast: InAppToast) {
  if (toast.restoreDraft) clearChatDraft(toast.restoreDraft.originalChatId)
  store.dismissToast(toast.id)
}

async function onClick(toast: InAppToast) {
  // Ignore the click that fires at the end of a swipe gesture.
  if (swiping.value) {
    swiping.value = false
    return
  }
  // Global error toasts aren't tied to a chat — clicking the body is a no-op
  // (use the Fix / dismiss buttons instead).
  if (!toast.chat_id) return
  // A workspace switch may have started between rendering and the click.
  const project = store.projectFor(toast.chat_id)
  if (project && project.workspace !== store.activeWorkspace) {
    if ((await store.switchWorkspace(project.workspace)) === false) return
  }
  await store.switchChat(toast.chat_id)
  store.dismissToast(toast.id)
}

function onAction(toast: InAppToast) {
  toast.onAction?.()
  store.dismissToast(toast.id)
}

async function onFix(toast: InAppToast) {
  if (toast.restoreDraft) {
    // Don't dismiss until the restore actually succeeds: the original draft
    // key is only cleared on success (inside store.restoreDraft), so leaving
    // the toast up on failure means the text is still recoverable, not lost.
    try {
      await store.restoreDraft(toast.restoreDraft)
      store.dismissToast(toast.id)
    } catch {
      errorToast(store, t => [t('Could not restore draft'), t('Reload the page and try again.')])
    }
    return
  }
  store.dismissToast(toast.id)
  // Errors whose fix lives in Settings route there instead of seeding a fix
  // chat that can only restate the error.
  if (toast.fixRoute) {
    await router.push(toast.fixRoute)
    return
  }
  try {
    await store.fixError({ errorText: toast.errorText || toast.body, title: 'Fix error', source: toast.errorSource })
  } catch (e) {
    errorToast(store, t => [t('Could not open fix chat'), `${(e as Error)?.message || e}`])
  }
}
</script>

<style scoped>
.toast-stack {
  position: fixed;
  top: calc(12px + var(--safe-top));
  right: calc(12px + var(--safe-right));
  z-index: 200;
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-width: min(360px, calc(100vw - 24px));
  pointer-events: none;
}
.toast-stack:has(.toast:nth-child(3)) {
  max-height: calc(100dvh - var(--safe-top) - var(--safe-bottom) - 24px);
  overflow-y: auto;
}

.toast-stack--under-modal { z-index: 99; }

.toast {
  flex: none;
  background: var(--bg-elev);
  color: var(--fg);
  border: 1px solid var(--border-strong);
  border-left: 3px solid var(--accent);
  border-radius: var(--radius);
  padding: 10px 32px 10px 12px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
  cursor: pointer;
  position: relative;
  pointer-events: auto;
  /* Horizontal swipe-to-dismiss; keep vertical scroll gestures to the page. */
  touch-action: pan-y;
}

@media (prefers-reduced-motion: no-preference) {
  .toast { transition: transform 200ms var(--ease), opacity 200ms var(--ease); }
  .toast-enter-active { animation: toast-in 180ms var(--ease); }
  .toast-leave-active {
    position: absolute;
    pointer-events: none;
    transition: none;
    animation: toast-out 135ms ease-in forwards;
  }
  .toast-move { transition: transform 180ms var(--ease); }
}

/* While the finger is down the transform tracks the pointer directly. */
.toast-swiping {
  transition: none;
  cursor: grabbing;
  user-select: none;
}

.toast:hover { background: var(--bg3); }

/* Error variant recolors the existing accent edge to a danger tone and drops
   the pointer cursor since the body isn't clickable. */
.toast-error {
  border-left-color: var(--error);
  cursor: default;
  padding-bottom: 12px;
}

.toast-fix {
  min-height: var(--touch);
  margin-top: 8px;
  padding: 4px 12px;
  background: transparent;
  color: var(--error-text);
  border: 1px solid var(--error);
  border-radius: var(--radius-sm);
  font-family: var(--font);
  font-size: var(--text-sm);
  cursor: pointer;
}
.toast-fix:hover { background: var(--error); color: var(--bg); }

/* Info-toast action or link ("Undo", "What's new"): one filled button beside
   the text, so the toast stays one row tall and the target is easy to hit. */
.toast-link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 72px;
  min-height: var(--touch);
  padding: 4px 16px;
  background: var(--accent);
  color: var(--on-accent);
  border: none;
  border-radius: var(--radius-sm);
  font-family: var(--font);
  font-size: var(--text-base);
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
  box-sizing: border-box;
}
.toast-link:active { background: var(--accent-strong); }
@media (hover: hover) { .toast-link:hover { background: var(--accent-strong); } }

.toast--inline {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto var(--touch);
  align-items: center;
  column-gap: 8px;
  padding: 6px 4px 6px 12px;
}
.toast--inline .toast-title { grid-area: 1 / 1; align-self: end; }
.toast--inline .toast-body { grid-area: 2 / 1; align-self: start; }
.toast--inline .toast-link { grid-area: 1 / 2 / span 2; }
.toast--inline .toast-close { position: static; grid-area: 1 / 3 / span 2; }

.toast-title {
  font-size: var(--text-base);
  font-weight: 600;
  margin-bottom: 2px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.toast-body {
  font-size: var(--text-sm);
  color: var(--fg2);
  line-height: 1.35;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.toast-close {
  position: absolute;
  top: 0;
  right: 0;
  background: transparent;
  border: none;
  color: var(--fg2);
  font-size: 22px;
  line-height: 1;
  width: var(--touch);
  height: var(--touch);
  cursor: pointer;
  border-radius: var(--radius-sm);
}
.toast-close:hover { color: var(--fg); background: var(--bg2); }

@keyframes toast-in {
  from { opacity: 0; translate: 0 -8px; }
}
@keyframes toast-out {
  to { opacity: 0; translate: 0 -6px; }
}

@media (max-width: 600px) {
  /* Below the 61px pane header: its controls stay usable, and a repeated tap
     on Archive cannot land on Undo. */
  .toast-stack {
    top: calc(61px + var(--space-2) + var(--safe-top));
    left: calc(12px + var(--safe-left));
    right: calc(12px + var(--safe-right));
    max-width: none;
  }
  .toast-stack:has(.toast:nth-child(3)) {
    max-height: calc(100dvh - 61px - var(--safe-top) - var(--safe-bottom) - 24px);
  }
}
</style>
