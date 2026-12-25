<script setup lang="ts">
/**
 * Where an item opened from a link is drawn. Mounted once in ChatLayout, beside
 * the file viewer, and shows whichever target the store holds.
 *
 * A task link opens the board's own editor over the view it was clicked on, in
 * `TaskWorkspaceSurface`'s overlay mode: no address change, no board chrome, and
 * the surface stays mounted across its internal closes (the delegation preview)
 * so the host only unmounts on the surface's final `close`.
 *
 * The host owns the four exits — the surface's own close, Back, a route change
 * and a workspace switch — and every one of them awaits `requestClose()`. A refusal
 * (a blank title, a refused or incomplete save, a busy nested sheet) cancels
 * the action and leaves the route, the workspace and the draft as they were.
 * A kind added to `PeekTarget` gets its own branch here.
 */
import { computed, defineAsyncComponent, inject, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { routerKey } from 'vue-router'
import TaskWorkspaceSurface from './TaskWorkspaceSurface.vue'
import { t } from '../i18n'
import { useOverlayBackEntry } from '../composables/useOverlayBackEntry'
import { useItemPeekStore } from '../stores/itemPeek'
import { useProjectStore } from '../stores/projects'
import { useModalFocus } from '../composables/useModalFocus'
import { pendingConfirm } from '../lib/confirm'
import { pendingPrompt } from '../lib/prompt'
const SchedulePanel = defineAsyncComponent(() => import('./SchedulePanel.vue'))

const peek = useItemPeekStore()
const projectStore = useProjectStore()
const router = inject(routerKey, null)

/** The mounted surface, `null` between targets. */
const surface = ref<{ requestClose: () => Promise<boolean>; hasOpenEditor?: () => boolean } | null>(null)
const visible = computed(() => peek.target?.kind === 'task')
const targetId = computed(() => (peek.target?.kind === 'task' ? peek.target.id : ''))
const scheduleTarget = computed(() => peek.target?.kind === 'schedule' || peek.target?.kind === 'schedule-draft' ? peek.target : null)
const portalTarget = document.getElementById('ciao-app') || document.body
const dialog = ref<HTMLElement | null>(null)
useModalFocus(dialog, computed(() => !!scheduleTarget.value && !pendingConfirm.value && !pendingPrompt.value), {
  restoreFocus: false,
  synchronous: true,
  canEscape: () => !pendingConfirm.value && !pendingPrompt.value
    && !document.querySelector('[data-dismissable-layer]')
    && !surface.value?.hasOpenEditor?.(),
  onEscape: () => { void requestSurfaceClose() },
})

/** Ask the surface to finish; with no surface there is nothing to refuse. */
async function requestSurfaceClose(): Promise<boolean> {
  const current = surface.value
  if (!current) return true
  return current.requestClose()
}

// ── Focus ─────────────────────────────────────────────────────────────────
//
// The surface's dialog restores focus to its own opener, but this host may
// unmount it on the same tick as `close`, before that watcher runs. So the
// element that had focus when the target opened is remembered here, and given
// it back once the overlay is gone.

let opener: HTMLElement | null = null

/** The overlay took the focus the user left on the page, and has now given it up. */
function focusWasLost(): boolean {
  const focused = document.activeElement
  if (!focused || focused === document.body) return true
  // The element still holds focus only in the tick its own sheet was removed.
  return !focused.isConnected
}

function restoreOpener(): void {
  const target = opener
  opener = null
  if (!target?.isConnected) return
  // A dialog opened while the overlay was up owns focus now: do not pull the
  // user out of it on the way out of ours.
  const focused = document.activeElement
  if (focused instanceof HTMLElement && focused.closest('[role="dialog"]')) return
  if (!focusWasLost() && focused !== target) return
  target.focus({ preventScroll: true })
}

watch(() => peek.isOpen, (open) => {
  // Recorded once per open, and only a real element: with focus already on the
  // body there is nothing to give back. A replacement target keeps the opener
  // the user actually came from, and {@link restoreOpener} consumes it.
  if (!open) return
  const focused = document.activeElement
  opener = focused instanceof HTMLElement && focused !== document.body ? focused : null
}, { immediate: true })

/** The surface finished on its own terms: the target is done, and the host unmounts it. */
function onClosed(): void {
  if (replacing) return
  peek.close()
  void nextTick(restoreOpener)
}
let replacing = false
peek.setCloseGuard(async () => {
  replacing = true
  try { return await requestSurfaceClose() } finally { replacing = false }
})

// Back closes the overlay through the same awaited close as x. Called BEFORE
// the guard below: the history guard installs first, so its `navigating` flag
// is set before this host's guard can close the surface, and a peek closed by
// a route change never pops history under the push in flight.
useOverlayBackEntry(() => peek.isOpen, async () => {
  const closed = await requestSurfaceClose()
  // With no surface mounted there was nothing to refuse; end the target too.
  if (closed && peek.isOpen) onClosed()
  return closed
})

// ── Route guard ───────────────────────────────────────────────────────────
//
// A route change would take the screen away from under an overlay that opened
// over it. Registered for the host's lifetime (not per target) so the guard is
// in place before any navigation begins, and removed with the host.

const unregisterRoute = router?.beforeEach(async () => requestSurfaceClose()) ?? null

// ── Workspace guard ───────────────────────────────────────────────────────
//
// The settings editor owns the store's single guard slot, so this registers in
// the registry that runs after it. Registered while a target is open: with no
// overlay there is no draft to protect.

let unregisterWorkspace: (() => void) | null = null

function registerWorkspaceGuard(): void {
  if (unregisterWorkspace) return
  unregisterWorkspace = projectStore.registerWorkspaceSwitchGuard(async () => requestSurfaceClose())
}

function unregisterWorkspaceGuard(): void {
  unregisterWorkspace?.()
  unregisterWorkspace = null
}

watch(() => peek.isOpen, (open) => {
  if (open) registerWorkspaceGuard()
  else unregisterWorkspaceGuard()
}, { immediate: true })

onBeforeUnmount(() => {
  peek.setCloseGuard(null)
  unregisterRoute?.()
  unregisterWorkspaceGuard()
})
</script>

<template>
  <TaskWorkspaceSurface
    v-if="visible"
    ref="surface"
    mode="overlay"
    :task-id="targetId"
    :delete-review="peek.target?.deleteReview"
    @close="onClosed"
  />
  <Teleport :to="portalTarget">
    <div v-if="scheduleTarget" class="peek-backdrop">
      <div ref="dialog" class="peek-dialog" role="dialog" aria-modal="true" :aria-label="t('Automation')" tabindex="-1">
        <SchedulePanel
          :key="`${scheduleTarget.kind}:${scheduleTarget.workspace}:${scheduleTarget.id}`"
          ref="surface"
          :peek-target="scheduleTarget"
          @close="onClosed"
        />
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.peek-backdrop { position: fixed; inset: 0; z-index: 100; display: flex; justify-content: center; align-items: center; background: rgb(0 0 0 / 55%); }
.peek-dialog { container: chat-pane / inline-size; width: min(1100px, 100%); height: min(900px, 92dvh); background: var(--bg); border: 1px solid var(--border); border-radius: var(--radius-lg); overflow: hidden; }
@media (max-width: 600px) {
  .peek-dialog { width: 100%; height: 100dvh; border: 0; border-radius: 0; }
}
</style>
