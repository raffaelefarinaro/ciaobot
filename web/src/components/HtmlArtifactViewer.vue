<script setup lang="ts">
import { t } from '../i18n'
import SkeletonLoader from './SkeletonLoader.vue'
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
// Frame messages are untrusted (artifact script could forge them); the worst
// case must stay a note in the user's own composer, which they review before
// send. Nothing relayed from here may trigger a request by itself, so a
// forwarded keystroke carries capped text and never files (the composer would
// upload those as comment images with no user action).
//
// Source is a separate, lazy fetch owned by the parent: an artifact that is
// too large to read as text still renders fine, so a source failure must not
// replace the frame with an error string.
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { workspaceDownloadHref } from '../lib/filePaths'
import {
  isArtifactCommentEvent,
  MAX_ARTIFACT_TYPE_TEXT,
  parseArtifactRect,
  type ArtifactHighlight,
  type ArtifactRect,
  type ArtifactSelection,
} from '../lib/artifactBridge'

const props = defineProps<{
  filePath: string
  displayTitle?: string
  reloadToken: number | string
  view: 'preview' | 'code'
  source: string
  sourceLoading?: boolean
  sourceError?: string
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

const frameSrc = computed(
  () => `/api/workspace-html?path=${encodeURIComponent(props.filePath)}&t=${props.reloadToken}`,
)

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

defineExpose({ sendHighlights, enableComments, clearSelection, setBusy, frameEl })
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

    <div v-if="oversized" class="hav-limit" role="status">
      <span>{{ t('This page is {size} MB. The preview limit is 10 MB.').replace('{size}', oversized.size) }}</span>
      <a class="btn-primary" :href="oversized.href" download>{{ t('Download Anyway') }}</a>
    </div>
    <!-- `v-if` rather than `v-show`: leaving the frame mounted keeps the
         artifact's script running (timers, listeners) behind the Code view. -->
    <iframe
      v-else-if="view === 'preview'"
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
  </div>
</template>

<style scoped>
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
}
/* White background because artifacts are ordinary web pages: a transparent
   frame over the dark PWA shell makes unstyled text unreadable. Artifacts that
   honour prefers-color-scheme paint over this anyway. */
.hav-frame {
  /* Take the leftover height of the host pane instead of forcing a 320px
     floor: inside FileViewerModal the frame is the only scroller (#2311). */
  flex: 1 1 0%;
  min-height: 0;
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
