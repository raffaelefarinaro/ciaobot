<template>
  <!-- Inside a modal dialog the popover must stay in the dialog's DOM: reka
       disables pointer events outside the dialog and treats a click there as
       "close", so a body-teleported popover could be seen but not used. -->
  <Teleport to="body" :disabled="inline">
    <FocusScope
      v-if="anchor"
      as-child
      loop
      :trapped="false"
      @mount-auto-focus="onMountAutoFocus"
    >
      <div
        ref="box"
        class="compose"
        :data-workspace-color="workspaceColor"
        role="dialog"
        :aria-label="t('Add comment')"
        :style="{ top: placed.top + 'px', left: placed.left + 'px', maxHeight: `${viewportH - topPad}px` }"
        @mousedown.stop
        @keydown="onKeydown"
        @dragover="dragOver"
        @dragleave="dragLeave"
        @drop="drop"
        @paste="paste"
      >
      <div v-if="dragging" class="compose-drop">{{ t('Drop images here') }}</div>
      <div class="compose-content">
        <div v-if="mic?.preparing" class="dictation-preparing" role="status">{{ t('Preparing dictation…') }}</div>
        <div class="compose-field" :class="{ 'compose-field--voice': nativeVoice }">
          <textarea
            ref="inputEl"
            v-model="text"
            class="compose-input"
            :aria-label="t('Comment')"
            :placeholder="mic?.inlineRecording ? t('Dictating…') : t('Add a note for Ciao')"
            :rows="images.length && viewportH < 300 ? 1 : 3"
            @beforeinput="rememberSelection"
            @compositionstart="mic?.startComposition()"
            @compositionend.capture="mic?.finishComposition()"
          ></textarea>
        </div>
        <div v-if="images.length" class="compose-images">
          <span v-for="(img, i) in images" :key="img" class="compose-image">
            <img :src="`/api/images/${img}`" :alt="imageName(i)" :title="imageName(i)" class="compose-thumb" />
            <button
              class="compose-image-remove"
              @click="removeImage(i)"
              :aria-label="t('Remove {name}').replace('{name}', () => imageName(i))"
              :title="t('Remove')"
              type="button"
            >&times;</button>
          </span>
        </div>
        <div role="status">
          <div v-if="uploading">{{ t('Uploading…') }}</div>
          <div v-for="(failure, i) in failures" :key="i" class="compose-failure">
            {{ failure ? t('Upload failed: {name}').replace('{name}', () => failure.name) : t('Choose an image file.') }}
            <button v-if="failure" type="button" class="compose-btn" @click="retry(i)">{{ t('Retry') }}</button>
            <button type="button" class="compose-btn" @click="failures.splice(i, 1)">{{ t('Dismiss') }}</button>
          </div>
        </div>
      </div>
      <div class="compose-actions">
        <input ref="upload" type="file" accept="image/*" multiple hidden @change="onUpload" />
        <button type="button" class="compose-attach" :title="t('Upload images')" :aria-label="t('Upload images')"
          @mousedown.prevent @click="upload?.click()">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
        </button>
        <CommentVoice
          v-if="nativeVoice"
          ref="mic"
          :input="inputEl"
          :draft="modelValue"
          :has-draft="!!modelValue"
          :blocked="blocked"
          @update:draft="emit('update:modelValue', $event)"
          @submit="!blocked && emit('save')"
        />
        <div class="compose-submit">
          <button class="compose-btn" @click="cancel" type="button">{{ t('Cancel') }}</button>
          <button
            class="compose-btn primary"
            :disabled="blocked || mic?.preparing || (!mic?.inline && !text.trim())"
            @mousedown.prevent
            @click="save"
            type="button"
          >{{ t('Add comment') }}</button>
        </div>
      </div>
      </div>
    </FocusScope>
  </Teleport>
</template>

<script setup lang="ts">
import { t } from '../i18n'
// Shared floating compose popover for selection comments.
// Used by ChatPanel, FileViewerModal, and PinnedFilePanel so the UI stays
// identical. Anchor is viewport-fixed (Teleport to body). The selection quote
// is intentionally omitted — the highlight already shows what was selected.
//
// Callers pass the raw point they want the popover near; keeping it on screen is
// this component's job, because only it knows how tall the box actually is (the
// textarea and an image row make that vary). Callers used to each guess a
// reserve height and they disagreed, so a popover opened near the bottom edge
// could put its Save button past the fold, where `position: fixed` means no
// amount of scrolling reaches it.
import { FocusScope } from 'reka-ui'
import { useResizeObserver } from '@vueuse/core'
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { isImageUpload } from '../lib/chatAttachments'
import { clearNativeDropCapture, dragHasFiles } from '../lib/nativeDrop'
import { commentImageTags, editCommentImages, insertCommentImage } from '../lib/commentImageTags'
import { hasNativeVoice } from '../lib/voiceHandoff'

import { useViewportHeight } from '../composables/useViewportHeight'
import { clampAnchorLeft, clampAnchorTop } from '../lib/popoverAnchor'
import { activeWorkspaceAccent } from '../lib/workspaceColors'
import { useProjectStore } from '../stores/projects'

type ComposeAnchor = { top: number; left: number }

// Pre-measurement fallback: the width matches `.compose` in the CSS below, and
// the height covers a 3-row textarea plus the action row.
const COMPOSE_W = 360
const COMPOSE_H = 208

const props = withDefaults(defineProps<{
  anchor: ComposeAnchor | null
  modelValue: string
  images?: string[]
  imageNames?: string[]
  chatId?: string | null
  /** Render in place instead of teleporting to <body> (use inside dialogs). */
  inline?: boolean
}>(), {
  images: () => [],
  inline: false,
})

const emit = defineEmits<{
  'update:modelValue': [value: string]
  cancel: []
  save: []
  'update:images': [images: string[]]
  'update:imageNames': [names: string[]]
}>()

const images = computed(() => props.images ?? [])
const inputEl = ref<HTMLTextAreaElement>()
const upload = ref<HTMLInputElement>()
const box = ref<HTMLElement>()

// The accent preset lives on #ciao-app as an inherited custom property, so a
// popover teleported to <body> loses it and renders the default accent whatever
// workspace is open. Carry the workspace's identity on the box itself: the same
// global rules then apply here, in the teleported placement and in the inline
// one inside a dialog alike.
const projects = useProjectStore()
const workspaceColor = computed(() =>
  activeWorkspaceAccent(projects.workspaces, projects.activeWorkspace))

// Measured size, once rendered. Null until then, so the first paint uses the
// COMPOSE_H estimate rather than jumping.
const measuredH = ref<number | null>(null)
const measuredW = ref<number | null>(null)

// Reactive on purpose. Opening this popover focuses the textarea, so on a phone
// the keyboard comes up a moment later and shrinks the viewport under a box that
// has already been placed. Without re-clamping, a popover anchored low sits
// behind the keyboard with no way to reach it, since `position: fixed` means
// scrolling does nothing.
const viewportH = useViewportHeight()
const nativeVoice = hasNativeVoice()
const CommentVoice = defineAsyncComponent(() => import('./CommentVoice.vue'))
const mic = ref<InstanceType<typeof CommentVoice> | null>(null)
// The waveform sits in the popover padding, clear of the selected quote.
const topPad = 8

const placed = computed<ComposeAnchor>(() => {
  const a = props.anchor ?? { top: 0, left: 0 }
  return {
    top: clampAnchorTop(a.top, measuredH.value ?? COMPOSE_H, viewportH.value, topPad),
    left: clampAnchorLeft(a.left, measuredW.value ?? COMPOSE_W),
  }
})

function measure(): void {
  if (box.value?.offsetHeight) measuredH.value = box.value.offsetHeight
  if (box.value?.offsetWidth) measuredW.value = box.value.offsetWidth
}

// Attachments, wrapping voice controls and manual textarea resizing all
// change the room the popover needs above the keyboard.
watch(box, measure, { flush: 'post' })
useResizeObserver(box, measure)

const text = computed({
  // The mic's draft prop updates after this render. Reading it while typing
  // writes the old value back to the textarea and moves the caret to the end.
  get: () => mic.value?.inline ? mic.value.text : props.modelValue,
  set: updateText,
})

const names = computed(() => images.value.map((_, i) => props.imageNames?.[i] ?? ''))
const dragging = ref(false)
const uploading = ref(false)
const failures = ref<(File | null)[]>([])
const blocked = computed(() => uploading.value || failures.value.length > 0)
let generation = 0
let queue: File[] = []

function resetUploads() {
  generation++
  queue = []
  uploading.value = dragging.value = false
  failures.value = []
}
watch([() => !!props.anchor, () => props.chatId], resetUploads)
onBeforeUnmount(resetUploads)

function imageName(index: number) {
  return names.value[index] || images.value[index]!
}
function writeText(value: string) {
  if (mic.value?.inline) mic.value.text = value
  else emit('update:modelValue', value)
}
function applyEdit(edit: { text: string; caret: number }, refs: string[], labels: string[]) {
  emit('update:images', refs)
  emit('update:imageNames', labels)
  writeText(edit.text)
  const input = inputEl.value
  if (!input) return
  // A partial deletion can normalize back to the same parent value.
  input.value = edit.text
  input.setSelectionRange(edit.caret, edit.caret)
}
let selectionStart: number | undefined
function rememberSelection() {
  selectionStart = inputEl.value?.selectionStart
}
function updateText(value: string) {
  const edit = editCommentImages(text.value, value, names.value, inputEl.value?.selectionStart ?? value.length, selectionStart)
  selectionStart = undefined
  if (edit) removeIndices(edit, edit.indices)
  else writeText(value)
}
function removeIndices(edit: { text: string; caret: number }, indices: number[]) {
  const keep = (_: string, i: number) => !indices.includes(i)
  applyEdit(edit, images.value.filter(keep), names.value.filter(keep))
}
function removeImage(index: number) {
  const tag = commentImageTags(text.value, names.value).find(item => item.index === index)
  removeIndices({
    text: tag ? text.value.slice(0, tag.start) + text.value.slice(tag.end) : text.value,
    caret: tag?.start ?? inputEl.value?.selectionStart ?? text.value.length,
  }, [index])
  inputEl.value?.focus()
}

function save() {
  if (blocked.value) return
  if (mic.value?.inline) mic.value.sendDictation()
  else if (text.value.trim()) emit('save')
}

function cancel() {
  resetUploads()
  mic.value?.discard()
  emit('cancel')
}

function onUpload(e: Event): void {
  const picker = e.target as HTMLInputElement
  void attach(Array.from(picker.files ?? []))
  picker.value = ''
}
function dragOver(e: DragEvent) {
  if (!dragHasFiles(e.dataTransfer?.types)) return
  e.preventDefault()
  e.stopPropagation()
  dragging.value = true
}
function dragLeave(e: DragEvent) {
  if (!box.value?.contains(e.relatedTarget as Node | null)) dragging.value = false
}
function drop(e: DragEvent) {
  dragging.value = false
  if (!e.dataTransfer?.files.length) return
  e.preventDefault()
  e.stopPropagation()
  clearNativeDropCapture()
  void attach(Array.from(e.dataTransfer.files))
}
function paste(e: ClipboardEvent) {
  if (!e.clipboardData?.files.length) return
  e.preventDefault()
  e.stopPropagation()
  void attach(Array.from(e.clipboardData.files))
}
function retry(index: number) {
  const [file] = failures.value.splice(index, 1)
  if (file) void attach([file])
}

async function attach(files: File[]) {
  queue.push(...files)
  if (uploading.value) return
  const active = generation
  uploading.value = true
  // The upload API returns only successful refs. One file per request keeps
  // duplicate names and partial failures associated with the right thumbnail.
  while (queue.length) {
    const file = queue.shift()!
    if (!isImageUpload(file)) {
      if (!failures.value.includes(null)) failures.value.push(null)
      continue
    }
    const refs = props.chatId
      ? await projects.uploadImageRefs(props.chatId, [file]).catch(() => [])
      : []
    if (active !== generation) return
    const ref = refs[0]
    if (!ref) {
      failures.value.push(file)
      continue
    }
    const caret = inputEl.value?.selectionStart ?? text.value.length
    const edit = insertCommentImage(text.value, names.value, caret, file.name)
    const updated = images.value.slice()
    const labels = names.value.slice()
    updated.splice(edit.index, 0, ref)
    labels.splice(edit.index, 0, edit.label)
    applyEdit(edit, updated, labels)
    await nextTick()
    if (active !== generation) return
  }
  uploading.value = false
  inputEl.value?.focus()
}

function onMountAutoFocus(event: Event): void {
  event.preventDefault()
  focus()
}

function onKeydown(e: KeyboardEvent): void {
  if (e.isComposing) return
  if (nativeVoice && e.code === 'KeyV' && e.ctrlKey && e.altKey && !e.shiftKey && !e.metaKey) {
    e.preventDefault()
    e.stopPropagation()
    if (!e.repeat) mic.value?.toggleDictation()
    return
  }
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    cancel()
    return
  }
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault()
    e.stopPropagation()
    save()
    return
  }
}

function focus(): void {
  nextTick(() => {
    const el = inputEl.value
    if (!el) return
    el.focus()
    // Type-to-comment seeds the box with the first keystroke or a paste, and a
    // freshly focused textarea would otherwise put the caret before it.
    const end = el.value.length
    el.setSelectionRange(end, end)
  })
}

watch(
  () => props.anchor,
  (a) => {
    if (a) focus()
  },
  { immediate: true },
)

defineExpose({ focus, attach })
</script>

<style scoped>
.compose {
  position: fixed;
  display: grid;
  grid-template-rows: minmax(0, 1fr) auto;
  grid-template-columns: minmax(0, 1fr);
  z-index: 41;
  width: 360px;
  max-width: calc(100vw - 16px);
  box-sizing: border-box;
  padding: 10px 12px;
  border: 1px solid var(--border-strong);
  border-radius: 10px;
  background: var(--bg2);
  box-shadow: 0 14px 36px rgb(0 0 0 / 28%);
}
.compose-content {
  overflow: auto;
  overscroll-behavior: contain;
  margin: -3px;
  padding: 3px;
}
.compose-field { position: relative; }
.compose-drop {
  position: absolute;
  inset: 0;
  z-index: 1;
  pointer-events: none;
  display: grid;
  place-items: center;
  border: 2px dashed var(--accent);
  border-radius: inherit;
  background: var(--bg2);
  font-weight: 600;
}
.compose-failure {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
  overflow-wrap: anywhere;
}
.compose-field--voice { padding-top: 24px; }
.compose-input[rows="1"] { min-height: var(--touch); }
.compose-input {
  display: block;
  width: 100%;
  resize: vertical;
  min-height: 64px;
  box-sizing: border-box;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg);
  color: var(--fg);
  font-family: inherit;
  font-size: var(--text-base);
  line-height: 1.45;
}
.compose-input:focus {
  outline: none;
  border-color: var(--accent);
}
.compose-images {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 8px 4px 4px;
}
.compose-image {
  position: relative;
  display: inline-flex;
}
.compose-thumb {
  height: 40px;
  width: 40px;
  object-fit: cover;
  border-radius: 4px;
  border: 1px solid var(--border);
  background: var(--bg);
}
.compose-image-remove {
  position: absolute;
  top: -4px;
  right: -4px;
  width: 16px;
  height: 16px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: var(--fg);
  color: var(--bg);
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
}
.compose-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-start;
  align-items: center;
  gap: 6px;
  margin-top: 8px;
}
.compose-attach, .compose-actions :deep(.dictate) {
  flex: none;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: 6px;
  color: var(--fg2);
}
.compose-attach:hover, .compose-actions :deep(.dictate:hover) {
  background: var(--bg3);
  color: var(--fg);
}
.compose-actions :deep(.dictate.recording) { color: var(--error-text); }
.compose-btn {
  flex: none;
  white-space: nowrap;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 32px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-elev);
  color: var(--fg);
  cursor: pointer;
  font: inherit;
  font-size: var(--text-sm);
  font-weight: 600;
}
.compose-btn:hover {
  border-color: var(--border-strong);
}
.compose-btn.primary {
  border-color: transparent;
  background: var(--accent);
  color: var(--on-accent);
}
.compose-btn.primary:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.compose-submit {
  display: flex;
  gap: inherit;
  margin-inline-start: auto;
}
.compose-attach { padding: 0; border: 0; background: transparent; }
@media (pointer: coarse) {
  .compose-btn { min-height: var(--touch); }
  .compose-input { font-size: max(16px, var(--text-base)); }
}

@media (max-width: 640px) {
  .compose {
    left: 8px !important;
    right: 8px;
    width: auto;
    max-width: none;
  }
}
@media (pointer: coarse) {
  .compose-attach, .compose-actions :deep(.dictate) {
    min-width: var(--touch);
    min-height: var(--touch);
    width: var(--touch);
    height: var(--touch);
  }
  .compose-actions:has(.dictate) { gap: 4px; }
  .compose-actions:has(.dictate) .compose-btn { padding-inline: 6px; }

  .compose-image-remove {
    width: var(--touch);
    height: var(--touch);
    background: transparent;
    border-radius: 0;
    font-size: 0;
  }
  .compose-image-remove::after {
    content: '×';
    position: absolute;
    top: 0;
    right: 0;
    border-radius: 50%;
    background: var(--fg);
    font-size: var(--text-base);
    width: 18px;
    line-height: 18px;
  }
}
</style>
