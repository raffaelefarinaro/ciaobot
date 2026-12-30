<script setup lang="ts">
import { t } from '../i18n'
import SkeletonLoader from './SkeletonLoader.vue'
import ArtifactLink from './ArtifactLink.vue'
// Renders a self-contained .html artifact: the sandboxed frame plus a
// Preview/Code toggle. Shared by PinnedFilePanel and FileViewerModal so the
// frame attributes and the toggle live in one place instead of being pasted
// into two very large components.
//
// The frame loads /api/workspace-html, which serves the file as text/html
// under an artifact CSP with a small comment bridge script injected. Two
// things must stay in sync with that endpoint:
//
//   1. The `sandbox` attribute below must match the CSP's `sandbox` directive.
//      The effective sandbox is the intersection of the two, so adding a
//      permission here alone silently does nothing.
//   2. `allow-same-origin` must NEVER be added. Without it the document sits
//      in an opaque origin and cannot touch the session cookie, localStorage,
//      or this page. With it, model-authored script would run with the user's
//      full session.
//
// Comments: the bridge script inside the frame reports text selections (and
// Alt+Click for whole elements) over postMessage — the only channel an
// opaque-origin frame has. The frame is a thin agent; the parents own the
// Comment button (the same one a Markdown selection gets, placed from the
// reported selection box), the composer and type-to-comment, so the
// artifact behaves like any other file. Keys typed into the frame never reach
// the page, so the bridge forwards them as `type` messages. Committed comments
// become the same pending file comments the markdown viewer produces, and this
// component re-sends durable highlights into the frame so they show.
// Frame messages are untrusted (artifact script could forge them). The host
// requires review before sending comments or following links (ArtifactLink).
// Nothing relayed from here may trigger a request by itself, so a
// forwarded keystroke carries capped text and never files (the composer would
// upload those as comment images with no user action).
//
// Source is a separate, lazy fetch owned by the parent: an artifact that is
// too large to read as text still renders fine, so a source failure must not
// replace the frame with an error string.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ArtifactAnswer from './ArtifactAnswer.vue'
import { useArtifactDispatch } from '../composables/useArtifactDispatch'
import { useArtifactState } from '../composables/useArtifactState'
import { workspaceDownloadHref } from '../lib/filePaths'
import { useProjectStore } from '../stores/projects'
import { artifactRequest, MAX_ARTIFACT_REQUEST, refreshedData } from '../lib/artifactActions'
import { managedArtifactId } from '../lib/artifacts'
import { isPlainLeftClick } from '../lib/appLinks'
import {
  isArtifactCommentEvent,
  MAX_ARTIFACT_TYPE_TEXT,
  parseArtifactRect,
  type ArtifactHighlight,
  type ArtifactRect,
  type ArtifactSelection,
} from '../lib/artifactBridge'

const props = defineProps<{
  chatId?: string
  filePath: string
  displayTitle?: string
  reloadToken: number | string
  view: 'preview' | 'code'
  source: string
  sourceLoading?: boolean
  sourceError?: string
  beforeNavigate?: () => Promise<boolean>
}>()

const emit = defineEmits<{
  (e: 'update:view', view: 'preview' | 'code'): void
  // Alt+Click element comment captured in the frame: the parent panel opens
  // its compose popover at (x, y) and saves through the shared comment path.
  (e: 'compose-comment', anchor: {
    selector: string
    quote: string
    startOffset: number
    endOffset: number
    elementTag?: string
    wholeElement?: boolean
    frameX: number
    frameY: number
  }): void
  // A text selection in the frame (new, or moved by a scroll): the parent
  // floats its Comment button at `rect`, in frame-viewport coordinates.
  (e: 'selection', selection: ArtifactSelection): void
  (e: 'draft-moved', rect: ArtifactRect): void
  // The reported selection collapsed, or the frame's document went away.
  (e: 'selection-cleared'): void
  // A printable key or paste inside the frame while a selection is reported:
  // open the composer on that selection, seeded with `text`.
  (e: 'type-comment', payload: { text: string }): void
  // Click on an existing highlight inside the frame.
  (e: 'open-comment', payload: { id: string; frameX: number; frameY: number }): void
  // The bridge in a freshly loaded frame has parsed the DOM and installed its
  // message listener. Parents MUST push their highlights from here: a push
  // sent any earlier (on mount, or right after a reloadToken bump) reaches a
  // frame that is still loading the previous document, and is simply lost.
  (e: 'bridge-ready'): void
}>()

const frameEl = ref<HTMLIFrameElement>()

const requestedSrc = computed(
  () => `/api/workspace-html?path=${encodeURIComponent(props.filePath)}&t=${props.reloadToken}`,
)
const frameSrc = ref(requestedSrc.value)
const projects = computed(() => props.chatId ? useProjectStore() : undefined)
const available = computed(() => {
  const store = projects.value
  if (!props.chatId || !store || store.activeChatId !== props.chatId) return false
  const chat = store.chatById(props.chatId)
  return !!chat && !chat.archived && chat.local !== false
})
const working = computed(() => available.value && !!projects.value?.isChatStreaming(props.chatId!))
const modePending = computed(() => !!projects.value?.pendingChatModeWrites[props.chatId!])
const draft = ref<string | null>(null)
const answerPanel = ref<InstanceType<typeof ArtifactAnswer>>()
const failed = ref(false)
const target = ref<'current' | 'new'>('current')
const editor = ref<HTMLTextAreaElement>()
const remember = ref(false)
const shortcut = ref('')
const scope = computed(() => available.value && props.view === 'preview'
  ? JSON.stringify([projects.value?.activeWorkspace, props.chatId, props.filePath]) : undefined)
useArtifactState(frameEl, () => scope.value)
const { dispatch, pending, destination, status } = useArtifactDispatch(
  () => scope.value ? props.chatId : undefined, progress, () => frameEl.value,
)
const statusText = computed(() => {
  switch (status.value) {
    case 'accepted': return t('Request sent')
    case 'queued': return t('Queued')
    case 'working': return t('Working')
    case 'waiting': return t('Waiting for you')
    case 'completed': return t('Completed')
    case 'error': return t('Failed')
    case 'unconfirmed': return t('Send unconfirmed. Check the chat before trying again.')
    default: return ''
  }
})
watch(scope, () => {
  draft.value = null
  shortcut.value = ''
  failed.value = false
}, { flush: 'sync' })
let subscription: { port: MessagePort; template: string } | undefined
let refresh: AbortController | undefined

function resetFrame() {
  refresh?.abort()
  subscription?.port.close()
  subscription = undefined
  draft.value = null
  shortcut.value = ''
  failed.value = false
}

// A data-only publish keeps controls, scroll position and local selections.
// A changed template, failed read or legacy page gets the ordinary reload.
watch([requestedSrc, () => props.view, () => props.chatId, () => props.filePath], async (
  [url, view, chat, path], [, oldView, oldChat, oldPath],
) => {
  refresh?.abort()
  if (view !== oldView || chat !== oldChat || path !== oldPath) draft.value = null
  else if (subscription) {
    const current = subscription
    const controller = refresh = new AbortController()
    try {
      const data = await refreshedData(url, current.template, controller.signal)
      if (controller.signal.aborted || current !== subscription) return
      if (data !== undefined) {
        current.port.postMessage({ type: 'ciao:update', data })
        return
      }
    } catch {
      if (controller.signal.aborted) return
    }
  }
  resetFrame()
  frameSrc.value = url
})

function progress(status: string) {
  postToFrame({ type: 'ciao:progress', status })
}
async function openDestination(event: MouseEvent) {
  const id = destination.value
  if (!id || !isPlainLeftClick(event)) return
  event.preventDefault()
  if (props.beforeNavigate && !(await props.beforeNavigate())) return
  const { router } = await import('../router')
  await router.push(`/chat/${encodeURIComponent(id)}`)
}
async function sendRequest(repeat = false) {
  const text = repeat ? shortcut.value : draft.value?.trim()
  const frame = frameEl.value
  const origin = scope.value
  if (!frame || !origin || pending.value || modePending.value || !text || text.length > MAX_ARTIFACT_REQUEST) return
  const to = repeat ? 'current' : target.value
  const ok = await dispatch(text, to)
  if (origin !== scope.value || frame !== frameEl.value) return
  failed.value = !ok
  if (ok && !repeat) {
    if (remember.value && to === 'current') shortcut.value = text
    draft.value = null
  }
}

function focusReview() {
  const el = editor.value
  if (!el) return
  el.focus({ preventScroll: true })
  // Start at the proposed message, not at the trailing selection JSON and
  // artifact ID the textarea happens to end with.
  el.setSelectionRange(0, 0)
  el.scrollTop = 0
}

function cancelRequest() {
  if (pending.value) return
  draft.value = null
  progress('cancelled')
  frameEl.value?.focus()
}

const sourceLines = computed(() => props.source.split('\n'))

// The sandbox hides the frame's HTTP status and disallows downloads. Check
// metadata in parallel so the parent can offer a trusted, user-initiated link.
const oversized = ref<{ size: string; href: string }>()
watch(() => props.view === 'preview' ? frameSrc.value : '', async (url, _, cleanup) => {
  oversized.value = undefined
  if (!url) return
  const controller = new AbortController()
  cleanup(() => controller.abort())
  try {
    const response = await fetch(url, { method: 'HEAD', signal: controller.signal, cache: 'no-store' })
    if (controller.signal.aborted || response.status !== 413) return
    const path = response.headers.get('X-Ciao-Display-Path')
    const bytes = Number(response.headers.get('X-Ciao-File-Size'))
    if (!path || !Number.isSafeInteger(bytes) || bytes <= 0) return
    oversized.value = {
      size: (Math.ceil(bytes / 1048576 * 10) / 10).toString(),
      href: workspaceDownloadHref(decodeURIComponent(path)),
    }
  } catch {
    // The frame still presents the server's fallback if metadata is unavailable.
  }
}, { immediate: true })

// A template ref is `undefined` before mount and after the frame unmounts in
// Code view, so this has to be a truthiness check: `!== null` would leave the
// guard as `e.source === undefined` and stop rejecting anything.
function isFrameSource(e: MessageEvent): boolean {
  const win = frameEl.value?.contentWindow
  return !!win && e.source === win
}

function onMessage(e: MessageEvent): void {
  if (!isFrameSource(e)) return
  if (e.data?.type !== 'ciao:artifact-comment' && e.origin !== 'null') return
  if (e.data?.type === 'ciao:subscribe' && managedArtifactId(props.filePath) &&
      !subscription && e.ports[0] && typeof e.data.template === 'string' && /^[a-f0-9]{64}$/.test(e.data.template)) {
    subscription = { port: e.ports[0], template: e.data.template }
    return
  }
  if (e.data?.type === 'ciao:send' || e.data?.type === 'ciao:context') {
    if (!scope.value || pending.value || reviewing.value) return progress('unavailable')
    const text = artifactRequest(e.data, props.filePath)
    if (!text) return progress('error')
    failed.value = false
    target.value = 'current'
    remember.value = false
    draft.value = text
    if (document.activeElement === frameEl.value) void nextTick(focusReview)
    progress('review')
    return
  }
  if (!isArtifactCommentEvent(e.data)) return
  const data = e.data
  if (data.action === 'ready') {
    // Unlock compose for this document before telling the parent, so the
    // Comment button works even if the parent has no highlights to push.
    enableComments()
    if (busy) postToFrame({ type: 'ciao:comments-busy', busy: true })
    emit('selection-cleared')
    emit('bridge-ready')
  } else if (data.action === 'selection') {
    const rect = parseArtifactRect(data.rect)
    if (!rect || typeof data.selector !== 'string' || typeof data.quote !== 'string') return
    if (typeof data.startOffset !== 'number' || typeof data.endOffset !== 'number') return
    emit('selection', {
      selector: data.selector,
      quote: data.quote,
      startOffset: data.startOffset,
      endOffset: data.endOffset,
      elementTag: typeof data.elementTag === 'string' ? data.elementTag : undefined,
      rect,
    })
  } else if (data.action === 'draft-moved') {
    const rect = parseArtifactRect(data.rect)
    if (rect) emit('draft-moved', rect)
  } else if (data.action === 'selection-cleared') {
    emit('selection-cleared')
  } else if (data.action === 'type') {
    const text = typeof data.text === 'string' ? data.text.slice(0, MAX_ARTIFACT_TYPE_TEXT) : ''
    if (!text) return
    emit('type-comment', { text })
  } else if (data.action === 'compose') {
    emit('compose-comment', {
      selector: data.selector,
      quote: data.quote,
      startOffset: data.startOffset,
      endOffset: data.endOffset,
      elementTag: data.elementTag,
      wholeElement: data.wholeElement,
      frameX: data.x,
      frameY: data.y,
    })
  } else if (data.action === 'open') {
    emit('open-comment', { id: data.id, frameX: data.x, frameY: data.y })
  }
}

function postToFrame(message: Record<string, unknown>): void {
  const win = frameEl.value?.contentWindow
  if (!win) return
  win.postMessage({ frame: 'ciao-artifact', ...message }, '*')
}

// Push the durable comment list into the frame so the bridge re-draws marks.
// Called on `bridge-ready` and whenever the parent's comment list changes.
function sendHighlights(highlights: ArtifactHighlight[]): void {
  postToFrame({ type: 'ciao:apply-comments', comments: highlights })
}

// The bridge keeps selection reports, typing and Alt+Click inert until a
// parent proves it is listening, so that an artifact served to something that
// cannot receive them does not swallow keystrokes for nothing.
//
// `ciao:apply-comments` also flips that flag, but relying on it would tie
// compose to the highlight push, which the parents skip outside Preview and
// for non-artifact files — and compose would be silently dead. Say it
// explicitly instead.
function enableComments(): void {
  postToFrame({ type: 'ciao:comments-enable' })
}

// Drop the frame's native selection once the parent has opened its composer
// on it, so the draft highlight shows and the frame stops reporting it.
function clearSelection(): void {
  postToFrame({ type: 'ciao:clear-selection' })
}

// A reported selection belongs to the document that reported it. Code view
// unmounts the frame and a reload replaces the document, and neither sends a
// `selection-cleared`, so say it here or the parent's button would linger.
watch(
  () => [props.view, props.reloadToken, props.filePath],
  () => emit('selection-cleared'),
)

onMounted(() => window.addEventListener('message', onMessage))
onBeforeUnmount(() => {
  resetFrame()
  window.removeEventListener('message', onMessage)
  emit('selection-cleared')
})

// While the parent has a composer open the bridge takes no keys or pastes:
// they belong to the composer (or to the artifact), not to a new comment.
let busy = false
function setBusy(value: boolean): void {
  busy = value
  postToFrame({ type: 'ciao:comments-busy', busy: value })
}

const reviewing = computed(() => draft.value !== null || !!answerPanel.value?.reviewing)
defineExpose({ sendHighlights, enableComments, clearSelection, setBusy, frameEl, reviewing })
</script>

<template>
  <div class="hav">
    <div class="hav-toolbar">
      <div class="hav-switch" role="group" :aria-label="t('Artifact view')">
        <button
          type="button"
          class="hav-tab"
          :aria-pressed="view === 'preview'"
          @click="emit('update:view', 'preview')"
        >{{ t('Preview') }}</button>
        <button
          type="button"
          class="hav-tab"
          :aria-pressed="view === 'code'"
          @click="emit('update:view', 'code')"
        >{{ t('Code') }}</button>
      </div>
      <slot name="actions" />
    </div>

    <ArtifactLink v-if="view === 'preview'" :key="frameSrc" :frame="frameEl" :before-navigate="beforeNavigate" />
    <div v-if="oversized" class="hav-limit" role="status">
      <span>{{ t('This page is {size} MB. The preview limit is 10 MB.').replace('{size}', oversized.size) }}</span>
      <a class="btn-primary" :href="oversized.href" download>{{ t('Download Anyway') }}</a>
    </div>
    <!-- `v-if` rather than `v-show`: leaving the frame mounted keeps the
         artifact's script running (timers, listeners) behind the Code view. -->
    <iframe
      v-else-if="view === 'preview'"
      :key="JSON.stringify([scope, filePath, chatId, frameSrc])"
      ref="frameEl"
      class="hav-frame"
      :src="frameSrc"
      :title="`${t('Artifact preview')}: ${displayTitle || filePath.split('/').pop()}`"
      sandbox="allow-scripts"
      referrerpolicy="no-referrer"
      loading="lazy"
    ></iframe>

    <template v-else>
      <SkeletonLoader v-if="sourceLoading" class="hav-code" variant="custom" :label="t('Loading source…').replace(/…$/, '')">
        <span v-for="(width, i) in [42, 70, 56, 32, 74, 48, 60, 20]" :key="i"
          class="sk-line" :style="{ width: `${width}%`, marginInlineStart: `${i % 4}em` }" />
      </SkeletonLoader>
      <div v-else-if="sourceError" class="hav-note hav-note-error">{{ sourceError }}</div>
      <pre v-else class="hav-code"><code><span
        v-for="(line, i) in sourceLines"
        :key="i"
        class="hav-code-line"
      >{{ line || ' ' }}</span></code></pre>
    </template>
    <ArtifactAnswer v-if="scope && chatId && draft === null" ref="answerPanel" :key="scope" :chat-id="chatId" :frame="frameEl" @progress="progress" />
    <div v-if="draft !== null" class="hav-request hav-review" role="region" :aria-label="t('Review message')" @keydown.esc.stop="cancelRequest">
      <label class="hav-review-field">
        <span class="hav-review-label">{{ t('Review message') }}</span>
        <textarea ref="editor" v-model="draft" :disabled="pending" rows="4" :maxlength="MAX_ARTIFACT_REQUEST" />
      </label>
      <div class="hav-options">
        <label class="hav-target">
          <span>{{ t('Send to') }}</span>
          <select v-model="target" class="routine-select" :aria-label="t('Send to')" :disabled="pending">
            <option value="current">{{ t('This chat') }}</option>
            <option value="new">{{ t('New chat') }}</option>
          </select>
        </label>
        <label v-if="target === 'current'" class="hav-remember">
          <input v-model="remember" type="checkbox" :disabled="pending" />
          <span>{{ t('Keep this request for reuse while open') }}</span>
        </label>
      </div>
      <div class="hav-actions">
        <div class="hav-message">
          <span v-if="modePending" role="status">{{ t('Wait for the permission mode to save') }}</span>
          <span v-else-if="failed" role="alert" class="hav-note-error">{{ status === 'unconfirmed' ? statusText : t('Send failed. Try again.') }}</span>
          <a v-if="failed && destination && destination !== chatId" :href="`/chat/${encodeURIComponent(destination)}`" @click="openDestination">{{ t('Open chat') }}</a>
        </div>
        <div class="hav-buttons">
          <button type="button" class="btn-small" :disabled="pending" @click="cancelRequest">{{ t('Cancel') }}</button>
          <button type="button" class="btn-primary" :disabled="!draft.trim() || modePending || pending" @click="sendRequest()">
            {{ pending ? t('Sending…') : working && target === 'current' ? t('Queue') : t('Send') }}
          </button>
        </div>
      </div>
    </div>
    <div v-else-if="scope && (statusText || shortcut || destination)" class="hav-request hav-status">
      <div v-if="shortcut" class="hav-saved">{{ shortcut }}</div>
      <div class="hav-actions">
        <div class="hav-message">
          <span role="status">{{ statusText }}</span>
          <a v-if="destination && destination !== chatId" :href="`/chat/${encodeURIComponent(destination)}`" @click="openDestination">{{ t('Open chat') }}</a>
        </div>
        <div v-if="shortcut" class="hav-buttons">
          <button class="btn-small" type="button" :disabled="pending" @click="shortcut = ''">{{ t('Dismiss') }}</button>
          <button class="btn-secondary" type="button" :disabled="pending || modePending || working" @click="sendRequest(true)">{{ t('Run again') }}</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.hav-request {
  flex: 0 1 auto;
  border-top: 1px solid var(--border);
  padding: var(--space-3) var(--space-2) var(--space-2);
  max-height: 45%;
  overflow: auto;
  font-size: var(--text-sm);
  color: var(--fg2);
}
.hav-review { display: flex; flex-direction: column; gap: var(--space-2); }
.hav-review-field { display: flex; flex-direction: column; gap: var(--space-1); min-width: 0; }
.hav-review-label { color: var(--fg); font-weight: 650; }
.hav-saved {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 5lh;
  margin-bottom: var(--space-2);
  overflow: auto;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg2);
  color: var(--fg);
}
.hav-options {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1) var(--space-3);
}
.hav-target {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex: 1 1 auto;
  min-width: 0;
  max-width: 100%;
}
.hav-target > span { white-space: nowrap; }
.hav-target select {
  flex: 1 1 auto;
  height: var(--touch);
  max-width: 100%;
  min-width: 0;
  min-height: var(--touch);
  font-size: max(16px, var(--text-sm));
}
.hav-remember {
  display: flex;
  gap: var(--space-2);
  align-items: center;
  flex: 1 1 180px;
  min-width: 0;
  min-height: var(--touch);
  line-height: 1.35;
  cursor: pointer;
}
.hav-remember input { flex: 0 0 auto; width: 18px; height: 18px; accent-color: var(--accent); }
.hav-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-2);
}
.hav-message {
  display: flex;
  flex: 1 1 180px;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-1);
  min-width: 0;
}
.hav-buttons {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-2);
  margin-inline-start: auto;
}
.hav-actions a { display: inline-flex; align-items: center; min-height: var(--touch); color: var(--accent); }
.hav-request textarea {
  display: block;
  width: 100%;
  box-sizing: border-box;
  min-height: 6.5em;
  max-height: 32vh;
  resize: vertical;
  font: inherit;
  font-size: max(16px, var(--text-base));
  line-height: 1.45;
  background: var(--bg2);
  color: var(--fg);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  padding: var(--space-2) var(--space-3);
}
.hav-request textarea:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
  border-color: var(--accent);
}
.hav-actions button { min-width: var(--touch); min-height: var(--touch); }
.hav {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  min-width: 0;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-4) var(--space-4);
}
.hav-toolbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-1) var(--space-2);
  flex: 0 0 auto;
}
.hav-switch {
  display: flex;
  max-width: 100%;
  background: var(--bg3);
  border-radius: var(--radius-sm);
}
.hav-tab {
  min-height: var(--touch);
  min-width: var(--touch);
  padding: var(--space-1) var(--space-3);
  border: 0;
  border-radius: inherit;
  background: transparent;
  color: var(--fg2);
  font: inherit;
  font-weight: 600;
  font-size: var(--text-sm);
  overflow-wrap: anywhere;
  cursor: pointer;
}
.hav-tab:hover { color: var(--fg); }
.hav-tab[aria-pressed="true"] {
  color: var(--on-accent);
  background: var(--accent);
}
.hav-tab:focus-visible {
  position: relative;
  outline: 2px solid var(--fg);
  outline-offset: 2px;
}
@media (max-width: 640px) {
  .hav { padding: var(--space-2) 0 0; }
  .hav-toolbar, .hav .hav-code { padding-inline: var(--space-4); }
  .hav-request { padding: var(--space-3); max-height: 50%; }
  .hav-request textarea { max-height: 28vh; }
  .hav-target, .hav-remember { flex-basis: 100%; }
  .hav-message, .hav-buttons { flex-basis: 100%; margin-inline-start: 0; }
  .hav-buttons button { flex: 1 1 0; }
}
/* White background because artifacts are ordinary web pages: a transparent
   frame over the dark PWA shell makes unstyled text unreadable. Artifacts that
   honour prefers-color-scheme paint over this anyway. */
.hav-frame {
  /* Take the leftover height of the host pane instead of forcing a 320px
     floor: inside FileViewerModal the frame is the only scroller (#2311).
     Keep enough height for the page to stay usable when a review or answer
     panel is also open below it. */
  flex: 1 1 0%;
  min-height: 120px;
  width: 100%;
  border: 1px solid var(--border, #2e3258);
  border-radius: var(--radius-sm, 6px);
  background: #fff;
  display: block;
}
.hav-code {
  margin: 0;
  flex: 1;
  min-height: 0;
  overflow: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  line-height: 1.5;
  white-space: pre;
  color: var(--fg, #e8e8f0);
}
.hav-code .sk-line { margin-block: var(--space-3); }
.hav-code code {
  display: block;
}
.hav-code-line {
  display: block;
  padding: 0 4px;
}
.hav-limit {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  padding: 32px 16px;
  color: var(--fg2);
  text-align: center;
  overflow: auto;
}
.hav-limit a {
  display: inline-flex;
  align-items: center;
  min-height: var(--touch);
  text-decoration: none;
}
.hav-note {
  color: var(--fg2);
  font-size: var(--text-sm, 12px);
  padding: 8px 4px;
}
.hav-note-error {
  color: var(--error-text);
}
</style>
