<template>
  <section class="home-intake" :class="{ 'home-intake--quick': quick }" aria-labelledby="home-intake-title">
    <!-- The composer is the page's subject, so it carries no visible headline;
         the heading stays for the document outline and screen readers. -->
    <h1 id="home-intake-title" class="sr-only">Start new work</h1>
    <div v-if="incoming" class="home-intake-share" role="status">
      <span>Shared from another app · {{ incoming.files.length ? `${incoming.files.length} file(s)` : 'text or link' }}</span>
      <button type="button" class="btn-small" @click="addSharedContent">Add to draft</button>
      <button type="button" class="btn-small" @click="discardSharedContent">Discard</button>
    </div>
    <p v-if="shareError" role="alert" class="hint">{{ shareError }}</p>

    <SlashCommandPicker
      v-if="slash.visible.value"
      class="home-intake-commands"
      :commands="slash.matches.value"
      :highlight="slash.highlight.value"
      @pick="slash.insert($event)"
      @highlight="slash.highlight.value = $event"
    />

    <p v-if="quick && quickError" role="alert" class="hint home-intake-quick-error">{{ quickError }}</p>
    <p v-if="quick && quickNotice" role="status" class="hint home-intake-quick-notice">{{ quickNotice }}</p>
    <ComposerSurface
      as="form"
      class="home-intake-form"
      aria-label="Start a new chat"
      @submit.prevent="onSubmit"
      @dragover.prevent="onDragOver"
      @dragleave="onDragLeave"
      @drop.prevent="onDrop"
    >
      <ComposerDropOverlay
        v-if="dragOver"
        ref="dropOverlay"
        :host="composer.dropHost"
        :hover="hoverZone"
      />
      <!-- Staged attachments. Nothing is uploaded until the chat exists:
           uploads belong to a chat, so they go out right after it is created
           and ride the first message. -->
      <ComposerUploadProgress v-if="uploads.length" :uploads="uploads" />
      <div v-if="staged.length" class="pending-attachments" role="group" aria-label="Attachments">
        <ComposerImageChip
          v-for="(item, index) in stagedImages"
          :key="item.id"
          class="home-intake-attachment"
          :source="item.file"
          :label="`Image ${index + 1}`"
          :title="item.name"
          :removing-disabled="starting"
          @remove="removeStaged(item.id)"
        />
        <ComposerAttachmentChip
          v-for="item in staged.filter(item => !item.image)"
          :key="item.id"
          class="home-intake-attachment"
          :name="item.name"
          :removing-disabled="starting"
          @remove="removeStaged(item.id)"
        />
      </div>
      <label class="sr-only" for="home-intake-prompt">Ask Ciao to do something</label>
      <textarea
        id="home-intake-prompt"
        ref="promptEl"
        v-model="prompt"
        class="chat-input"
        rows="1"
        autocomplete="off"
        placeholder="Describe a task or ask a question"
        :disabled="starting"
        @click="slash.refresh()"
        @input="slash.refresh()"
        @keydown="onPromptKeydown"
        @paste="composer.handlePaste"
      ></textarea>

      <div class="composer-bar" role="group" aria-label="Message composer">
        <button
          type="button"
          class="composer-chip home-intake-project"
          :disabled="!hasProjects"
          :aria-label="`Choose a project for the new chat — default ${defaultProjectLabel}${defaultProjectCode}`"
          aria-haspopup="dialog"
          @click="chooseProject"
        >
          <svg class="home-intake-chip-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3.5 7.5h6l2-2h9v13h-17z" />
          </svg>
          <span class="composer-chip-label">{{ defaultProjectLabel }}</span>
          <CodeMark :repo="defaultProject?.repo" />
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="m7 9 5 5 5-5" />
          </svg>
        </button>

        <!-- The model the next chat starts on. Unset means the workspace
             default, which the server resolves; a pick rides the create call. -->
        <div ref="modelRegion" class="composer-model">
          <button
            ref="modelTrigger"
            type="button"
            class="composer-chip home-intake-model-trigger"
            :class="{ 'composer-chip--named': !!modelView.modelLabel }"
            :title="modelLabel"
            :aria-label="`Model for the new chat — ${modelLabel}`"
            aria-haspopup="listbox"
            :aria-expanded="showModelPicker || modelPickerPending"
            @click="toggleModelPicker"
          >
            <span class="composer-model-dot" aria-hidden="true" />
            <span v-if="modelView.providerLabel" class="composer-chip-provider">{{ modelView.providerLabel }}</span>
            <template v-if="modelView.modelLabel">
              <span class="composer-chip-sep"> · </span>
              <span class="composer-chip-label">{{ modelView.modelLabel }}</span>
            </template>
            <span v-if="!modelView.providerLabel" class="composer-chip-label">Loading model…</span>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="m7 9 5 5 5-5" />
            </svg>
          </button>
          <ModelSelector
            v-if="showModelPicker"
            triggerless
            mobile-sheet
            :model-value="modelView.activeModel"
            :active-models="modelView.activeModel ? [modelView.activeModel] : []"
            :sections="modelSections"
            placeholder="Model"
            placement="top-start"
            v-on="{ select: modelSelectionHandler(tasks.modelTransition), close: modelCloseHandler(tasks.modelTransition) }"
          />
        </div>

        <input ref="fileInput" class="composer-attach-input" type="file" multiple hidden @change="composer.handleFileSelect" />
        <ComposerAttachButton
          v-if="!quick"
          :in-place-available="composer.dropHost === 'native'"
          :disabled="starting"
          @copy="fileInput?.click()"
          @in-place="composer.pickInPlace"
        />
        <span class="composer-spacer" aria-hidden="true" />
        <span v-if="prompt.trim()" class="composer-kbd" aria-hidden="true"><kbd>{{ sendChord }}</kbd> send</span>
        <!-- The accessible name is the title's wording: "Send" with a prompt,
             "New chat" without one (it opens an empty chat in the project the
             chip names). -->
        <button
          type="submit"
          class="send-btn"
          :disabled="starting || inPlacePending > 0 || !hasProjects || (quick && !prompt.trim())"
          :aria-label="starting ? 'Opening…' : quick || hasDraft ? 'Send' : 'New chat'"
          :aria-keyshortcuts="hasDraft ? sendKeyshortcuts : undefined"
          :aria-describedby="quick && staged.length && !prompt.trim() ? 'home-intake-quick-hint' : undefined"
          :title="quick && !prompt.trim() ? 'Type a message to send' : hasDraft ? `Send (${sendChord})` : 'New chat'"
        >
          <span v-if="starting" class="home-intake-spinner" aria-hidden="true" />
          <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="m5 12 14-7-4 14-3-6z" />
            <path d="M12 13 19 5" />
          </svg>
        </button>
      </div>
    </ComposerSurface>
    <p v-if="quick && staged.length && !prompt.trim()" id="home-intake-quick-hint" class="hint">Add a message to send the attachments.</p>
    <template v-if="modelRequested">
      <p v-if="store.workspaceRegistryStatus === 'error'" role="alert">Workspace list unavailable.
        <button type="button" class="btn-small" aria-label="Retry workspace list for new chat models" @click="store.fetchWorkspaces()">Retry</button>
      </p>
      <p v-else-if="!tasks.modelWorkspaceEligible" role="status" aria-label="New chat models" aria-live="polite">New chat models unavailable until this workspace is registered.</p>
      <p v-else-if="tasks.modelError" role="alert" aria-label="New chat models">New chat models unavailable: {{ tasks.modelError }}
        <template v-if="tasks.modelStale"> Previously loaded models may be out of date.</template>
        <button type="button" class="btn-small" aria-label="Retry new chat models" @click="tasks.fetchModels()">Retry</button>
      </p>
      <p v-else role="status" aria-label="New chat models" aria-live="polite" :class="{ 'sr-only': !tasks.modelLoading && !tasks.modelEmpty }">{{ tasks.modelLoading ? (tasks.modelStale ? 'Loading new chat models; previous models may be out of date.' : 'Loading new chat models…') : tasks.modelEmpty ? 'No models listed; availability is unknown.' : tasks.models ? 'New chat models loaded. Availability may be incomplete.' : 'New chat models not loaded.' }}</p>
    </template>
  </section>
</template>

<script lang="ts">
type StagedItem = { id: number; name: string } & (
  | { file: File; image: boolean; grantId?: never }
  | { grantId: string; file?: never; image: false }
)
interface HomeDraft {
  prompt: string
  staged: StagedItem[]
  attachmentSequence: number
  preferredProjectId: string
  selectedModel: NewChatRuntime | null
  starting: boolean
  /** Quick variant: the chat a failed send created, kept for a retry with the
   *  same project and model, with the staged items (by id) already uploaded into it. */
  quickRetry: {
    chatId: string
    projectId: string
    runtimeKey: string
    uploaded: Record<number, { imageRefs: string[]; files: AttachedFile[] }>
  } | null
}

// Home unmounts when a chat opens. Keep drafts for the lifetime of the
// app's store, scoped to the workspace, including files that are still local.
const homeDrafts = new WeakMap<ReturnType<typeof useProjectStore>, Map<string, HomeDraft>>()

function homeDraftFor(store: ReturnType<typeof useProjectStore>, workspace: string): HomeDraft {
  let drafts = homeDrafts.get(store)
  if (!drafts) {
    drafts = new Map()
    homeDrafts.set(store, drafts)
  }
  let draft = drafts.get(workspace)
  if (!draft) {
    draft = reactive({ prompt: '', staged: [], attachmentSequence: 0, preferredProjectId: '', selectedModel: null, starting: false, quickRetry: null })
    drafts.set(workspace, draft)
  }
  return draft
}
</script>

<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, toRefs, watch } from 'vue'
import { useProjectStore, type NewChatRuntime } from '../stores/projects'
import { useTaskStore } from '../stores/tasks'
import { homeNewChatProjectId, openNewChatPicker } from '../lib/newChat'
import { isApplePlatform } from '../lib/platform'
import { isMemoryProject } from '../lib/memoryPass'
import { inCodeMode, projectCodeTitle } from '../lib/repo'
import CodeMark from './CodeMark.vue'
import type { ModelSection } from '../lib/modelSections'
import { chosenRuntimeFor, newChatModelView } from '../lib/newChatModel'
import {
  importDesktopDrop,
  isImageUpload,
  postFormWithProgress,
  readDesktopPaths,
  uploadChatAttachments,
  type AttachedFile,
  type FormPoster,
  type UploadProgressHandler,
} from '../lib/chatAttachments'
import { QUICK_SIGN_IN_REQUIRED_EVENT } from '../lib/quickPanelBridge'
import { writeChatDraft } from '../lib/chatDrafts'
import { dragHasFiles, type NativeDropGrant } from '../lib/nativeDrop'
import { composerInsertion, resizeComposerInput, useComposerFileInputs, useComposerUploads } from '../composables/useComposerInputs'
import { useKeyboardSettings } from '../composables/useKeyboardSettings'
import { useSlashCommands } from '../composables/useSlashCommands'
import { readSharedContent, removeSharedContent, sharedPrompt, type SharedContent } from '../lib/sharedContent'
import SlashCommandPicker from './SlashCommandPicker.vue'
import ComposerAttachButton from './ComposerAttachButton.vue'
import ComposerSurface from './ComposerSurface.vue'

// Home opens with an empty composer. Fetch the attachment tray and drag UI
// the first time the user needs them, as chat's lazy panel does.
const ComposerAttachmentChip = defineAsyncComponent(() => import('./ComposerAttachmentChip.vue'))
const ModelSelector = defineAsyncComponent(() => import('./ModelSelector.vue'))
const ComposerDropOverlay = defineAsyncComponent(() => import('./ComposerDropOverlay.vue'))
const ComposerImageChip = defineAsyncComponent(() => import('./ComposerImageChip.vue'))
const ComposerUploadProgress = defineAsyncComponent(() => import('./ComposerUploadProgress.vue'))

// `quick` is the composer alone on /quick (Ciaobot for Mac's New Chat panel):
// Send needs text, the first message goes over HTTP so its acceptance is known,
// and nothing is staged in or written to the store's shared localStorage maps.
const props = withDefaults(defineProps<{ variant?: 'home' | 'quick' }>(), { variant: 'home' })
const emit = defineEmits<{ sending: []; sendFailed: []; created: [chatId: string] }>()
const quick = computed(() => props.variant === 'quick')
const quickError = ref('')
const quickNotice = ref('')

const store = useProjectStore()
const draft = shallowRef(homeDraftFor(store, store.activeWorkspace))
watch(() => store.activeWorkspace, workspace => {
  draft.value = homeDraftFor(store, workspace)
}, { flush: 'sync' })
const { prompt, staged, starting, preferredProjectId, selectedModel } = toRefs(
  reactive({
    get prompt() { return draft.value.prompt },
    set prompt(value) { draft.value.prompt = value },
    get staged() { return draft.value.staged },
    set staged(value) { draft.value.staged = value },
    get starting() { return draft.value.starting },
    get preferredProjectId() { return draft.value.preferredProjectId },
    set preferredProjectId(value) { draft.value.preferredProjectId = value },
    get selectedModel() { return draft.value.selectedModel },
    set selectedModel(value) { draft.value.selectedModel = value },
  }),
)
const composer = useComposerFileInputs({
  files: stageFiles,
  native: stageNative,
  beginInPlace,
  error: store.pushErrorToast,
})
const { dragOver, hoverZone, inPlacePending } = composer
const { uploads, trackUpload } = useComposerUploads()
const promptEl = ref<HTMLTextAreaElement>()
watch(prompt, () => resizeComposerInput(promptEl.value), { flush: 'post' })
const slash = useSlashCommands({ draft: prompt, input: promptEl })
watch(prompt, () => { quickError.value = '' })
const incoming = ref<SharedContent | null>(null)
const shareError = ref('')
let mounted = true
const hasProjects = computed(() => store.projects.some(
  project => project.workspace === store.activeWorkspace,
))

// The chip names the project this workspace's next chat will start in. An
// explicit pick wins; otherwise it reads the workspace's General project. It
// never creates anything on its own — a project only changes the context the
// next New or Enter uses.
const defaultProject = computed(() => {
  const workspace = store.activeWorkspace
  const chosen = preferredProjectId.value
    ? store.projects.find(project => project.project_id === preferredProjectId.value)
    : undefined
  if (chosen && chosen.workspace === workspace) return chosen
  return store.projects.find(project => (
    project.workspace === workspace && project.name === 'General' && !isMemoryProject(project)
  ))
    // Skips the hidden Memory project: a workspace whose only project is the
    // app-owned one would otherwise name it as where the next chat starts.
    ?? store.projects.find(project => project.workspace === workspace && !isMemoryProject(project))
})
watch(
  () => defaultProject.value?.project_id ?? '',
  id => { homeNewChatProjectId.value = id },
  { immediate: true },
)
onBeforeUnmount(() => { homeNewChatProjectId.value = '' })
const defaultProjectLabel = computed(() => defaultProject.value?.name || 'Choose a project')
// The chip's glyph is decorative; the repository joins the accessible name.
const defaultProjectCode = computed(() => {
  const repo = defaultProject.value?.repo
  return inCodeMode(repo) ? `, ${projectCodeTitle(repo)}` : ''
})

// The provider the workspace starts new chats on; empty means no filter.
const defaultProvider = computed(() => store.workspaceOptions.find(
  workspace => workspace.name === store.activeWorkspace,
)?.default_provider || '')

const tasks = useTaskStore()
const showModelPicker = ref(false)
const modelPickerPending = ref(false)
let modelPickerRequest = 0
const activeWorkspaceInfo = computed(() => store.workspaceOptions.find(
  workspace => workspace.name === store.activeWorkspace,
))
// The chip and the list name the model concretely: "Claude Code · Opus 4.5"
// for the workspace default as for a pick (lib/newChatModel.ts).
const modelView = computed(() => newChatModelView(tasks.models, activeWorkspaceInfo.value, selectedModel.value, store.workspaceProviderOptions))
const modelLabel = computed(() => (
  modelView.value.providerLabel
    ? [modelView.value.providerLabel, modelView.value.modelLabel].filter(Boolean).join(' · ')
    : 'Loading model…'
))
const modelSections = computed<ModelSection[]>(() => modelView.value.sections)

const modelTrigger = ref<HTMLButtonElement | null>(null)
const modelRegion = ref<HTMLElement | null>(null)
const modelRequested = ref(false)

// The triggerless selector does not own the chip, so return focus to it
// ourselves when the list closes (Escape, outside click, or a pick).
function closeModelPicker(): void {
  modelPickerRequest++
  modelPickerPending.value = false
  const focused = document.activeElement
  const restore = !!focused && !!modelRegion.value?.querySelector('.model-selector__popover')?.contains(focused)
  showModelPicker.value = false
  const transition = tasks.modelTransition
  void nextTick(() => {
    if (restore && transition === tasks.modelTransition && modelTrigger.value?.isConnected
      && (document.activeElement === document.body || document.activeElement === focused)) modelTrigger.value.focus()
  })
}

function toggleModelPicker(): void {
  modelRequested.value = true
  if (showModelPicker.value || modelPickerPending.value) {
    closeModelPicker()
    return
  }
  if (!tasks.models && !tasks.modelLoading) void tasks.fetchModels()
  modelPickerPending.value = true
  const request = ++modelPickerRequest
  void import('./ModelSelector.vue').then(() => {
    if (request !== modelPickerRequest) return
    modelPickerPending.value = false
    showModelPicker.value = true
  }).catch(() => {
    if (request !== modelPickerRequest) return
    modelPickerPending.value = false
    store.pushErrorToast('Could not load the model picker', 'Please try again.')
  })
}

watch(() => tasks.modelTransition, transition => {
  modelPickerRequest++
  modelPickerPending.value = false
  const focused = document.activeElement
  const restore = !!focused && !!modelRegion.value?.querySelector('.model-selector__popover')?.contains(focused)
  showModelPicker.value = false
  void nextTick(() => {
    if (restore && transition === tasks.modelTransition && modelTrigger.value?.isConnected
      && (document.activeElement === document.body || document.activeElement === focused)) modelTrigger.value.focus()
  })
  // The chip names the new workspace's default model, so its catalog is read
  // on every switch, opened or not; otherwise the chip would shrink to the
  // provider alone until the picker is next opened.
  if (tasks.modelWorkspaceEligible && !tasks.modelLoading && !tasks.models) void tasks.fetchModels()
}, { flush: 'sync' })

// Until the lazy selector mounts it cannot handle dismissal or guard its
// autofocus. Cancel the pending open instead of stealing focus later.
function dismissPendingModelPicker(event: Event): void {
  if (!modelPickerPending.value) return
  if (event instanceof KeyboardEvent) {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
  } else if (event.target instanceof Node && modelTrigger.value?.contains(event.target)) return
  closeModelPicker()
}
onMounted(() => {
  document.addEventListener('keydown', dismissPendingModelPicker, true)
  document.addEventListener('pointerdown', dismissPendingModelPicker, true)
  document.addEventListener('focusin', dismissPendingModelPicker, true)
})
onBeforeUnmount(() => {
  modelPickerRequest++
  document.removeEventListener('keydown', dismissPendingModelPicker, true)
  document.removeEventListener('pointerdown', dismissPendingModelPicker, true)
  document.removeEventListener('focusin', dismissPendingModelPicker, true)
})

function modelSelectionHandler(transition: number) {
  return (value: string | string[], section: string) => {
    if (transition === tasks.modelTransition && tasks.modelWorkspaceEligible) selectModel(value, section)
  }
}
function modelCloseHandler(transition: number) {
  return () => { if (transition === tasks.modelTransition) closeModelPicker() }
}

function selectModel(value: string | string[], sectionKey: string): void {
  const model = Array.isArray(value) ? value[0] : value
  closeModelPicker()
  selectedModel.value = chosenRuntimeFor(model || '', sectionKey, selectedModel.value, tasks.models, activeWorkspaceInfo.value)
}

// Same send chord as the chat composer: bare Enter is a newline everywhere.
const keyboard = useKeyboardSettings()
const touchKeyboard = () => typeof window !== 'undefined'
  && typeof window.matchMedia === 'function'
  && window.matchMedia('(pointer: coarse)').matches
const enterSends = () => keyboard.settings.value.keyboard_send_mode === 'enter' && !touchKeyboard()
const sendChord = computed(() => enterSends() ? '↩' : (isApplePlatform() ? '⌘↩' : 'Ctrl+↩'))
const sendKeyshortcuts = computed(() => enterSends() ? 'Enter' : (isApplePlatform() ? 'Meta+Enter' : 'Control+Enter'))

// Commands and skills follow the provider the next chat starts on and the
// workspace whose assets they come from.
watch(
  () => [selectedModel.value?.provider ?? defaultProvider.value, store.activeWorkspace] as const,
  ([provider, workspace]) => {
    slash.dismiss()
    void slash.load(provider, workspace)
  },
  { immediate: true },
)
// A rename or delete can invalidate the remembered project while the chip is
// still on screen; fall back to the workspace default rather than keep naming
// a project that no longer exists here.
watch(() => store.projects, () => {
  if (!preferredProjectId.value) return
  const chosen = store.projects.find(project => project.project_id === preferredProjectId.value)
  if (!chosen || chosen.workspace !== store.activeWorkspace) preferredProjectId.value = ''
}, { deep: true })

// ── Attachments ──────────────────────────────────────────────────────
const stagedImages = computed(() => staged.value.flatMap(item => item.image && item.file
  ? [{ id: item.id, name: item.name, file: item.file }]
  : []))
const hasDraft = computed(() => !!prompt.value.trim() || staged.value.length > 0)
const unregisterHomeDraftGuard = store.registerHomeDraftGuard(() => !!prompt.value || !!staged.value.length || !!incoming.value || inPlacePending.value > 0)
onBeforeUnmount(unregisterHomeDraftGuard)
const fileInput = ref<HTMLInputElement | null>(null)
const dropOverlay = ref<InstanceType<typeof ComposerDropOverlay>>()

function stageFiles(files: File[]): void {
  if (starting.value) return
  quickError.value = ''
  for (const file of files) {
    staged.value.push({ id: ++draft.value.attachmentSequence, name: file.name || 'pasted image', image: isImageUpload(file), file })
  }
}

function removeStaged(id: number): void {
  quickError.value = ''
  staged.value = staged.value.filter(item => item.id !== id)
}

function onDragOver(event: DragEvent): void {
  if (starting.value || !dragHasFiles(event.dataTransfer?.types)) return
  dragOver.value = true
  hoverZone.value = dropOverlay.value?.zoneAt(event) ?? null
}

function onDragLeave(event: DragEvent): void {
  const form = event.currentTarget as HTMLElement
  if (event.relatedTarget instanceof Node && form.contains(event.relatedTarget)) return
  composer.handleNativeFileDragLeave()
}

function onDrop(event: DragEvent): void {
  if (starting.value) {
    composer.handleNativeFileDragLeave()
    return
  }
  void composer.handleDrop(event, dropOverlay.value?.zoneAt(event))
}

// The desktop app delivers Finder drops as a short-lived grant (5 minutes)
// rather than a DOM drop; hold it and import it once the chat exists.
function stageNative(grant: NativeDropGrant): void {
  if (starting.value) return
  staged.value.push({
    id: ++draft.value.attachmentSequence,
    name: grant.names.join(', ') || 'Dropped files',
    image: false,
    grantId: grant.grantId,
  })
}
function beginInPlace(): (grant: NativeDropGrant) => Promise<void> {
  const target = draft.value
  const original = target.prompt
  const start = promptEl.value?.selectionStart
  const end = promptEl.value?.selectionEnd
  return async grant => {
    const result = await readDesktopPaths(grant.grantId, { chatId: '', projectId: '' })
    for (const failure of result.failures) store.pushErrorToast(`Could not use ${failure.filename}`, failure.error)
    if (!result.token) return
    if (!mounted) {
      store.pushErrorToast('Could not insert paths', 'The Home draft closed. Choose the files again.')
      return
    }
    const text = target.prompt
    const el = draft.value === target ? promptEl.value : undefined
    const insertion = composerInsertion(text, result.token,
      text === original ? start : el?.selectionStart, text === original ? end : el?.selectionEnd)
    target.prompt = insertion.text
    if (el) {
      await nextTick()
      if (draft.value === target && target.prompt === insertion.text) el.setSelectionRange(insertion.caret, insertion.caret)
    }
    if (result.notice) store.pushToast(result.notice)
  }
}
onMounted(() => {
  // The chip names the workspace default's concrete model, which only the
  // catalog knows, so read it now: the chip then reads the same open or
  // closed instead of growing on the first open.
  if (tasks.modelWorkspaceEligible && !tasks.models && !tasks.modelLoading) void tasks.fetchModels()
  resizeComposerInput(promptEl.value)
  window.addEventListener('ciao:native-file-drag-enter', composer.handleNativeFileDragEnter)
  window.addEventListener('ciao:native-file-drag-leave', composer.handleNativeFileDragLeave)
  window.addEventListener('ciao:native-file-drop', composer.handleNativeFileDrop)
  window.addEventListener('dragend', composer.handleNativeFileDragLeave)
  window.addEventListener('blur', composer.handleNativeFileDragLeave)
  const params = new URLSearchParams(window.location.search)
  const id = params.get('shared')
  if (id) {
    void readSharedContent(id).then(content => {
      if (content) incoming.value = content
      else shareError.value = 'The shared item could not be found. Share it again.'
    }).catch(() => { shareError.value = 'Could not open the shared item. Share it again.' })
  }
  if (params.get('new') === '1') void nextTick(() => document.getElementById('home-intake-prompt')?.focus())
  if (params.get('share-error')) shareError.value = params.get('share-error') === 'size'
    ? 'The shared file is too large (20 MB limit).'
    : 'Could not save the shared item. Share it again.'
})

function clearShareQuery(): void {
  const url = new URL(window.location.href)
  url.searchParams.delete('shared')
  url.searchParams.delete('share-error')
  window.history.replaceState(window.history.state, '', url)
}

async function addSharedContent(): Promise<void> {
  if (!incoming.value) return
  const content = incoming.value
  try {
    await removeSharedContent(content.id)
  } catch {
    shareError.value = 'Could not clear the shared item. Try again.'
    return
  }
  const addition = sharedPrompt(content)
  if (addition) prompt.value = [prompt.value, addition].filter(Boolean).join('\n\n')
  stageFiles(content.files)
  incoming.value = null
  clearShareQuery()
  await nextTick()
  document.getElementById('home-intake-prompt')?.focus()
}

async function discardSharedContent(): Promise<void> {
  if (!incoming.value) return
  try {
    await removeSharedContent(incoming.value.id)
  } catch {
    shareError.value = 'Could not discard the shared item. Try again.'
    return
  }
  incoming.value = null
  clearShareQuery()
}
onBeforeUnmount(() => {
  mounted = false
  window.removeEventListener('ciao:native-file-drag-enter', composer.handleNativeFileDragEnter)
  window.removeEventListener('ciao:native-file-drag-leave', composer.handleNativeFileDragLeave)
  window.removeEventListener('ciao:native-file-drop', composer.handleNativeFileDrop)
  window.removeEventListener('dragend', composer.handleNativeFileDragLeave)
  window.removeEventListener('blur', composer.handleNativeFileDragLeave)
})

/** Upload staged items into the new chat's pending attachments. */
async function attachStaged(chatId: string, projectId: string, items: StagedItem[]): Promise<boolean> {
  const images = items.flatMap(item => item.file && item.image ? [item.file] : [])
  const files = items.flatMap(item => item.file && !item.image ? [item.file] : [])
  const grants = items.flatMap(item => item.grantId ? [item] : [])
  let ok = true
  const trackFiles = <T,>(batch: File[], run: (onProgress: UploadProgressHandler) => Promise<T>) => {
    const label = batch.length === 1 ? batch[0].name : `${batch.length} files`
    return trackUpload(label, batch.reduce((total, file) => total + file.size, 0), run)
  }
  const report = (failures: { filename: string; error: string }[]) => {
    if (failures.length) ok = false
    // A file the engine refused by name (a size or format limit) is the file's
    // own problem, not an engine fault: a fix chat could only restate it.
    for (const failure of failures) store.pushErrorToast(`Could not attach ${failure.filename}`, failure.error, { noFix: true })
  }
  if (images.length) {
    try {
      // The store has already named each image the engine refused.
      const result = await trackFiles(images, onProgress => store.uploadImages(chatId, images, onProgress))
      if (result.failures.length) ok = false
      if (result.refs.length + result.files.length + result.failures.length !== images.length) {
        ok = false
        store.pushErrorToast('Could not attach images', 'Some images did not finish uploading. Attach them again in the chat.')
      }
    } catch (error) {
      ok = false
      store.pushErrorToast('Could not attach images', error instanceof Error ? error.message : String(error))
    }
  }
  if (files.length) {
    try {
      const result = await trackFiles(files, onProgress => uploadChatAttachments(chatId, files, onProgress))
      report(result.failures)
      store.addPendingFiles(chatId, result.files)
    } catch (error) {
      ok = false
      store.pushErrorToast('Could not attach files', error instanceof Error ? error.message : String(error))
    }
  }
  for (const grant of grants) {
    try {
      const result = await trackUpload(grant.name, 0,
        () => importDesktopDrop(grant.grantId, { chatId, projectId }))
      report(result.failures)
      for (const notice of result.notices) store.pushUploadNotice(notice)
      store.addPendingFiles(chatId, result.files)
      store.addPendingImageRefs(chatId, result.imageRefs)
    } catch (error) {
      ok = false
      store.pushErrorToast(`Could not attach ${grant.name}`, `${error instanceof Error ? error.message : String(error)} Drop the files again if this was more than five minutes ago.`)
    }
  }
  return ok
}

// ── Quick variant ────────────────────────────────────────────────────
function discardQuickRetry(): void {
  const retry = draft.value.quickRetry
  draft.value.quickRetry = null
  quickError.value = ''
  quickNotice.value = ''
  // The engine keeps empty chats; delete the abandoned one only if still empty.
  if (retry) void store.discardEmptyChat(retry.chatId)
}

/** Trigger (b): the bar closes (Escape) while the failure line is showing. */
function discardFailedSend(): void {
  if (quick.value && quickError.value) discardQuickRetry()
}

// Trigger (c): the person cleared the composer, so nothing is left to retry.
watch(() => !prompt.value.trim() && !staged.value.length, empty => {
  if (quick.value && empty && draft.value.quickRetry && !starting.value) discardQuickRetry()
})

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'The request failed.'
}

function chatGone(error: unknown): boolean {
  const { status, payload } = (error ?? {}) as { status?: number; payload?: { archived?: unknown } }
  return status === 404 || (status === 409 && payload?.archived === true)
}

type QuickRetry = NonNullable<HomeDraft['quickRetry']>
interface QuickUpload {
  ok: boolean
  error: string
  notices: string[]
  imageRefs: string[]
  files: AttachedFile[]
  chatGone: boolean
  signInRequired: boolean
}

/** Upload the staged items into the quick chat, one item per request, without
 *  staging anything in the store. Items already uploaded into this chat are
 *  reused. Never throws. */
async function uploadQuickStaged(retry: QuickRetry, projectId: string, items: StagedItem[]): Promise<QuickUpload> {
  const result: QuickUpload = { ok: true, error: '', notices: [], imageRefs: [], files: [], chatGone: false, signInRequired: false }
  // XHR uploads and desktop drops bypass api.ts's 401 handler: watch their status.
  const noteStatus = (status: number | undefined) => {
    if (status === 401) result.signInRequired = true
    if (status === 404) result.chatGone = true
  }
  const watchedPost: FormPoster = async (url, form, onProgress) => {
    const response = await postFormWithProgress(url, form, onProgress)
    noteStatus(response.status)
    return response
  }
  const watchedFetch: typeof fetch = async (input, init) => {
    const response = await fetch(input, init)
    noteStatus(response.status)
    return response
  }
  const failed = (name: string, reason: string) => {
    if (result.ok) result.error = `Could not attach ${name}. ${reason}`
    result.ok = false
  }
  for (const item of items) {
    if (retry.uploaded[item.id]) continue
    try {
      if (item.file && item.image) {
        const file = item.file
        const upload = await trackUpload(item.name, file.size, onProgress => store.uploadImagesUnstaged(retry.chatId, [file], onProgress))
        result.notices.push(...upload.notices.map(notice => `${notice.filename} attached as a file: ${notice.message}`))
        if (upload.failures.length) failed(upload.failures[0].filename, upload.failures[0].error)
        else if (upload.refs.length + upload.files.length !== 1) failed(item.name, 'The upload did not finish.')
        else retry.uploaded[item.id] = { imageRefs: upload.refs, files: upload.files }
      } else if (item.file) {
        const file = item.file
        const upload = await trackUpload(item.name, file.size, onProgress => uploadChatAttachments(retry.chatId, [file], onProgress, watchedPost))
        if (upload.failures.length) failed(upload.failures[0].filename, upload.failures[0].error)
        else retry.uploaded[item.id] = { imageRefs: [], files: upload.files }
      } else if (item.grantId) {
        const grantId = item.grantId
        const upload = await trackUpload(item.name, 0, () => importDesktopDrop(grantId, { chatId: retry.chatId, projectId }, watchedFetch))
        result.notices.push(...upload.notices.map(notice => `${notice.filename} attached as a file: ${notice.message}`))
        if (upload.failures.length) failed(upload.failures[0].filename, upload.failures[0].error)
        else retry.uploaded[item.id] = { imageRefs: upload.imageRefs, files: upload.files }
      }
    } catch (error) {
      noteStatus((error as { status?: number } | null)?.status)
      failed(item.name, errorText(error))
    }
  }
  if (result.signInRequired) result.error = 'Sign in to Ciaobot to send.'
  for (const item of items) {
    const uploaded = retry.uploaded[item.id]
    if (!uploaded) continue
    result.imageRefs.push(...uploaded.imageRefs)
    result.files.push(...uploaded.files)
  }
  return result
}

function onSubmit(): void {
  void startWork()
}

function onPromptKeydown(event: KeyboardEvent): void {
  if (event.isComposing || event.keyCode === 229) return
  if (showModelPicker.value) return
  if (slash.visible.value) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      slash.move(event.key === 'ArrowDown' ? 1 : -1)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      slash.dismiss()
      return
    }
    if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey)) {
      event.preventDefault()
      const cmd = slash.current()
      if (cmd) slash.insert(cmd)
      return
    }
  }
  if (event.key !== 'Enter') return
  const modifierSend = (event.metaKey || event.ctrlKey) && !event.altKey
  const enterSend = enterSends() && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey
  if (!modifierSend && !enterSend) return
  event.preventDefault()
  void startWork()
}

async function chooseProject(): Promise<void> {
  if (starting.value || inPlacePending.value || !hasProjects.value) return
  await startWork({
    workspace: store.activeWorkspace,
    projectId: defaultProject.value?.project_id,
    rememberOnly: true,
  })
}

async function startWork(options: { workspace?: string; projectId?: string; rememberOnly?: boolean } = {}): Promise<void> {
  if (starting.value || inPlacePending.value || !hasProjects.value) return
  const workspace = options.workspace || store.activeWorkspace
  const submitted = homeDraftFor(store, workspace)
  // The engine refuses an empty first prompt, so the quick bar needs text.
  if (quick.value && !options.rememberOnly && !submitted.prompt.trim()) return
  const text = submitted.prompt
  const message = options.rememberOnly ? '' : text.trim()
  const items = submitted.staged.slice()
  const runtime = submitted.selectedModel ?? undefined
  const stillHere = () => mounted && store.activeWorkspace === workspace
  let sendingEmitted = false
  submitted.starting = true
  try {
    // The chip already names where this chat goes, so sending uses it
    // directly; the picker only opens from the chip, or when the workspace
    // has no project the chip could name.
    const projectId = options.rememberOnly || !defaultProject.value
      ? await openNewChatPicker({
        workspace,
        projectId: options.projectId || defaultProject.value?.project_id,
      })
      : defaultProject.value.project_id
    if (!projectId || !stillHere()) return

    if (options.rememberOnly) {
      preferredProjectId.value = projectId
      return
    }

    if (quick.value) {
      const project = store.projects.find(p => p.project_id === projectId)
      if (project?.workspace !== workspace) return
      quickError.value = ''
      quickNotice.value = ''
      emit('sending')
      sendingEmitted = true
      const runtimeKey = JSON.stringify(runtime ?? null)
      const fail = (message: string) => { quickError.value = message; emit('sendFailed') }
      if (submitted.quickRetry && (submitted.quickRetry.projectId !== projectId || submitted.quickRetry.runtimeKey !== runtimeKey)) {
        discardQuickRetry() // trigger (a): a different project or model
        quickError.value = ''
      }
      // A second pass runs only when a reused retry chat turned out to be gone.
      for (let attempt = 0; attempt < 2; attempt++) {
        let retry = submitted.quickRetry
        const reused = !!retry
        if (!retry) {
          try {
            const chat = await store.createChat(projectId, undefined, undefined, runtime, { deferOpen: true })
            retry = submitted.quickRetry = { chatId: chat.chat_id, projectId, runtimeKey, uploaded: {} }
          } catch (error) { return fail(`Could not start the chat. ${errorText(error)}`) }
        }
        const upload = await uploadQuickStaged(retry, projectId, items)
        if (upload.notices.length) quickNotice.value = upload.notices.join(' ')
        if (upload.chatGone && reused && attempt === 0) { submitted.quickRetry = null; continue }
        if (upload.signInRequired) window.dispatchEvent(new Event(QUICK_SIGN_IN_REQUIRED_EVENT))
        if (!upload.ok) return fail(upload.error)
        try {
          await store.submitPrompt(retry.chatId, message, { imageRefs: upload.imageRefs, files: upload.files })
        } catch (error) {
          if (reused && attempt === 0 && chatGone(error)) { submitted.quickRetry = null; continue }
          return fail(`Message not sent. ${errorText(error)}`)
        }
        submitted.staged = submitted.staged.filter(item => !items.includes(item))
        submitted.quickRetry = null
        if (submitted.prompt === text) submitted.prompt = ''
        slash.dismiss()
        quickNotice.value = ''
        emit('created', retry.chatId)
        return
      }
      return fail('Message not sent. The chat is no longer available.')
    }

    if (items.length) {
      const project = store.projects.find(project => project.project_id === projectId)
      if (project?.workspace !== workspace) return
      // Finish uploads before the chat composer mounts. If an upload fails
      // or a path needs review, the new composer reads the unsent draft.
      const chat = await store.createChat(projectId, undefined, undefined, runtime, { deferOpen: true })
      if (!stillHere()) return
      const attached = await attachStaged(chat.chat_id, projectId, items)
      submitted.staged = submitted.staged.filter(item => !items.includes(item))
      if (!attached || !stillHere() || !store.sendMessage(chat.chat_id, message)) {
        writeChatDraft(chat.chat_id, message, undefined, { projectId, workspace })
        if (!attached) store.pushErrorToast('First message not sent', 'Review the attachments in the new chat and send when ready.', { noFix: true })
      }
      if (stillHere()) void store.switchChat(chat.chat_id, { skipHistory: true, shouldOpen: stillHere })
    } else {
      const chat = runtime
        ? await store.newChatInProject(projectId, undefined, runtime)
        : await store.newChatInProject(projectId)
      if (!chat) return
      if (message && !store.sendMessage(chat.chat_id, message)) return
    }

    if (submitted.prompt === text) submitted.prompt = ''
    if (stillHere()) slash.dismiss()
  } catch (error) {
    if (quick.value) {
      quickError.value = `Could not start the chat. ${errorText(error)}`
      if (sendingEmitted) emit('sendFailed')
    } else {
      store.pushErrorToast(
        'Could not start the work',
        error instanceof Error ? error.message : 'The request failed.',
      )
    }
  } finally {
    submitted.starting = false
  }
}

function focus(): void {
  promptEl.value?.focus()
}

defineExpose({
  focus,
  discardFailedSend,
  escapeTaken: computed(() => slash.visible.value || showModelPicker.value || modelPickerPending.value || starting.value),
  layerOpen: computed(() => showModelPicker.value || modelPickerPending.value),
  sending: computed(() => starting.value),
})
</script>

<style scoped>
.home-intake-share {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  margin-bottom: var(--space-3);
  padding: var(--space-3);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  background: var(--bg2);
}
.home-intake-share > span { flex: 1 1 180px; }
.home-intake-share button { min-height: var(--touch); }
@media (max-width: 600px) {
  .home-intake-share > span { flex-basis: 100%; }
}
.home-intake {
  width: min(100%, 920px);
  margin: 0 auto;
  text-align: left;
}
.home-intake--quick {
  width: 100%;
  margin: 0;
}

.home-intake-commands {
  margin-bottom: 6px;
}

/* The Home form's lid: the shared rule drops the bottom border so the chat
   picker sits flush on its composer, but here the list closes above the form. */
.home-intake-commands.commands-picker {
  border-bottom: 1px solid var(--border);
  border-radius: 10px;
}

.home-intake-form { position: relative; }
.home-intake-chip-icon {
  color: var(--accent);
}
.home-intake-project { flex: 0 1 auto; }
.home-intake-project:disabled { cursor: default; opacity: 0.6; }
.home-intake-project .composer-chip-label { min-width: min(5ch, 100%); }
.composer-model { display: flex; flex: 0 2 auto; }

/* On a phone the row has no room to spare: the glyph is decorative and the
   chip's accessible name carries the repository, so the name and the model
   label keep their width instead. */
@media (max-width: 520px) {
  .home-intake-project .code-mark {
    display: none;
  }
}

.home-intake-spinner {
  width: 14px;
  height: 14px;
  border: 2px solid color-mix(in srgb, var(--on-accent) 35%, transparent);
  border-top-color: var(--on-accent);
  border-radius: 50%;
  animation: home-intake-spin 0.8s linear infinite;
}

@keyframes home-intake-spin {
  to { transform: rotate(360deg); }
}

@media (prefers-reduced-motion: reduce) {
  .home-intake-spinner {
    animation-duration: 2.4s;
  }
}
</style>
