<template>
  <div class="queued-content">
    <div v-if="hasChips" class="queued-attachments">
      <ComposerImageChip
        v-for="(img, i) in images || []"
        :key="`img-${img}-${i}`"
        :source="imageSource(img)"
        :download-name="img.startsWith('data:') ? 'image' : img"
        :label="`Image ${i + 1}`"
        :chat-id="chatId"
        readonly
      />
      <span
        v-for="(comment, i) in parsed.comments"
        :key="`comment-${i}`"
        class="comment-chip"
        :title="commentTitle(comment)"
      >
        <AppIcon class="comment-chip-icon" :name="comment.kind === 'chat' ? 'comment' : 'doc'" :size="14" />
        <span class="comment-chip-body comment-chip-body--static">
          <template v-if="comment.kind === 'chat'">
            <span class="comment-chip-quote">"{{ truncate(comment.selection, 40) }}"</span>
            <span v-if="comment.comment" class="comment-chip-note">{{ truncate(comment.comment, 40) }}</span>
          </template>
          <template v-else>
            <span class="comment-chip-file">{{ comment.source }}</span>
            <span v-if="comment.comment" class="comment-chip-note">{{ truncate(comment.comment, 40) }}</span>
          </template>
        </span>
      </span>
      <ComposerAttachmentChip
        v-for="(file, i) in parsed.attachments"
        :key="`file-${file.name}-${i}`"
        :name="file.name"
        :in-place="!!file.path"
        readonly
      />
    </div>
    <span
      v-if="parsed.text"
      ref="textEl"
      class="queued-text"
      :class="clamped && (expanded ? 'queued-text--full' : long === false ? 'queued-text--whole' : 'queued-text--clamped')"
      @focusin="long && (expanded = true)"
    ><slot name="text" :text="parsed.text">{{ parsed.text }}</slot></span>
    <div v-if="clamped" class="queued-attachments">
      <slot />
      <button
        v-if="long"
        type="button"
        class="queued-expand"
        :aria-expanded="expanded"
        @click="expanded = !expanded"
      >{{ expanded ? t('Show less') : t('Show more') }}</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref } from 'vue'
import { t } from '../i18n'
import AppIcon from './AppIcon.vue'
import ComposerAttachmentChip from './ComposerAttachmentChip.vue'
import ComposerImageChip from './ComposerImageChip.vue'
import { parseQueuedMessage, type QueuedComment } from '../lib/queuedMessage'
import './composerAttachments.css'

const props = defineProps<{
  text: string
  images?: string[]
  chatId?: string
  clamped?: boolean
}>()

const parsed = computed(() => parseQueuedMessage(props.text || ''))
const hasChips = computed(() => Boolean(props.images?.length) || parsed.value.comments.length > 0 || parsed.value.attachments.length > 0)

// Text of up to three lines is shown whole: a button that reveals one more line
// is not worth its click. Longer text is cut to two lines with a disclosure. The
// width can change under it (window, panes, text size), so measure on resize as
// well, and drop "Show less" once an opened text fits. A queued row's text never
// changes in place, so its element outlives neither the row nor this observer.
const WHOLE_LINES = 3
const textEl = ref<HTMLElement>()
const expanded = ref(false)
const long = ref<boolean>()
let resize: ResizeObserver | undefined
let changes: MutationObserver | undefined
let frame = 0
onBeforeUnmount(() => {
  resize?.disconnect()
  changes?.disconnect()
  if (frame) cancelAnimationFrame(frame)
})
onMounted(() => {
  const el = textEl.value
  if (!props.clamped || !el || !window.ResizeObserver) return
  const measure = () => {
    const lineHeight = parseFloat(getComputedStyle(el).lineHeight)
    const isLong = Math.round(el.scrollHeight / lineHeight) > WHOLE_LINES
    // Opened text keeps its line breaks, so it is never shorter than the preview.
    if (expanded.value && isLong) return
    long.value = isLong
    expanded.value = false
  }
  measure()
  // On the next frame: the answer can resize the element this observer watches.
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; measure() })
  }
  resize = new ResizeObserver(schedule)
  resize.observe(el)
  // Resolving a title can change scrollHeight without resizing a clamped box.
  changes = new MutationObserver(schedule)
  changes.observe(el, { childList: true, characterData: true, subtree: true })
})

function imageSource(img: string): string {
  return img.startsWith('data:') ? img : `/api/images/${img}`
}

function truncate(value: string, limit: number): string {
  if (!value) return ''
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value
}

function commentTitle(comment: QueuedComment): string {
  return comment.kind === 'chat'
    ? [comment.selection, comment.comment].filter(Boolean).join('\n\n')
    : [comment.source, comment.selection, comment.comment].filter(Boolean).join('\n\n')
}
</script>

<style scoped>
.queued-content {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.queued-attachments {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
}
.queued-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--fg);
  /* Explicit, because the script counts lines with it and `normal` has no number. */
  line-height: 1.2;
}
.queued-text :deep(code) { font: inherit; }
.queued-text--clamped {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
  overflow-wrap: anywhere;
  white-space: normal;
}
.queued-text--whole {
  overflow-wrap: anywhere;
  white-space: normal;
}
.queued-text--full {
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
/* A full touch target that borrows its height from the row's own padding. */
.queued-expand {
  min-height: var(--touch);
  margin-block: calc((1.5em - var(--touch)) / 2);
  padding: 0 var(--space-2);
  border: 0;
  background: none;
  color: var(--fg2);
  font-size: var(--text-sm);
  text-decoration: underline;
  cursor: pointer;
}
.queued-expand:focus-visible { outline: 2px solid var(--accent); outline-offset: -8px; }
</style>
