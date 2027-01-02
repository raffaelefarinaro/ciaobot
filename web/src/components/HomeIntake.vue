<template>
  <section class="home-intake" :class="{ 'home-intake--quick': quick, 'home-intake--voice': nativeVoice }" aria-labelledby="home-intake-title">
    <!-- The composer is the page's subject, so it carries no visible headline;
         the heading stays for the document outline and screen readers. -->
    <h1 id="home-intake-title" class="sr-only">{{ t('Start new work') }}</h1>
    <div v-if="incoming" class="home-intake-share" role="status">
      <span>{{ t('Shared from another app') }} · {{ incoming.files.length ? `${incoming.files.length} ${t('file(s)')}` : t('text or link') }}</span>
      <button type="button" class="btn-small" @click="addSharedContent">{{ t('Add to draft') }}</button>
      <button type="button" class="btn-small" @click="discardSharedContent">{{ t('Discard') }}</button>
    </div>
    <p v-if="shareError" role="alert" class="hint">{{ shareError }}</p>

    <SlashCommandPicker
      v-if="slash.visible.value"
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
      :aria-label="t('Start a new chat')"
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
      <!-- Uploads belong to the draft until Send hands their references to the chat. -->
      <ImageReferenceReview v-if="draft.reviewImages" :disabled="starting || draft.progress.uploads.length > 0" @confirm="draft.slots = []; draft.reviewImages = false" />
      <div v-if="staged.length" class="pending-attachments" role="group" :aria-label="t('Attachments')">
        <template v-for="{ item, labels } in imageGroups" :key="item.id">
          <div v-if="item.grantId" class="finder-drop" role="group" :aria-label="t('Dropped files')">
            <ComposerImageChip
              v-for="label in labels" :key="label"
              class="home-intake-attachment"
              :source="null" :label="label" :upload="uploadFor(item.id)"
            />
            <ComposerAttachmentChip
              v-if="item.name" class="home-intake-attachment"
              :name="item.name" :upload="uploadFor(item.id)" grouped
            />
            <button
              type="button" class="remove-drop" :disabled="starting"
              :aria-label="`${t('Remove Finder drop')}: ${[...labels, item.name].filter(Boolean).join(', ')}`"
              @click="removeStaged(item.id)"
            >{{ t('Remove Finder drop') }}</button>
          </div>
          <ComposerImageChip
            v-else
            class="home-intake-attachment"
            :source="item.file ?? item.preview ?? null"
            :download-name="item.name"
            :uploaded="!!draft.quickRetry?.uploaded[item.id]"
            :upload="uploadFor(item.id)"
            :label="labels[0]"
            :removing-disabled="starting"
            @remove="removeStaged(item.id)"
          />
        </template>
        <ComposerAttachmentChip
          v-for="item in staged.filter(item => !item.image && !item.grantId)"
          :key="item.id"
          class="home-intake-attachment"
          :name="item.name"
          :uploaded="!!draft.quickRetry?.uploaded[item.id]"
          :upload="uploadFor(item.id)"
          :removing-disabled="starting"
          @remove="removeStaged(item.id)"
        />
      </div>
      <div v-if="voiceControls?.preparing" class="dictation-preparing" role="status">{{ t('Preparing dictation…') }}</div>
      <DictationWave v-else-if="voiceControls?.inlineSignal" :levels="voiceControls.levels"
        :since="voiceControls.recordingSince" :processing="voiceControls.finishing" />
      <label class="sr-only" for="home-intake-prompt">{{ t('Ask Ciao to do something') }}</label>
      <textarea
        id="home-intake-prompt"
        ref="promptEl"
        v-model="inputText"
        v-draft-mentions="draftMentions"
        class="chat-input"
        rows="1"
        autocomplete="off"
        :placeholder="voiceControls?.inlineRecording ? t('Dictating…') : t('Describe a task or ask a question')"
        :disabled="starting"
        @compositionstart="voiceControls?.startComposition()"
        @compositionend.capture="voiceControls?.finishComposition()"
        @click="slash.refresh()"
        @input="slash.refresh()"
        @keydown="onPromptKeydown"
        @paste="composer.handlePaste"
      ></textarea>

      <div ref="barEl" class="composer-bar" role="group" :aria-label="t('Message composer')">
        <button
          type="button"
          class="composer-chip home-intake-project"
          :disabled="!hasProjects"
          :aria-label="`${t('Choose a project for the new chat — default')} ${defaultProjectLabel}${defaultProjectCode}`"
          :title="defaultProjectLabel"
          aria-haspopup="dialog"
          @click="chooseProject"
        >
          <svg class="home-intake-chip-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3.5 7.5h6l2-2h9v13h-17z" />
          </svg>
          <span class="composer-chip-label">{{ defaultProjectLabel }}</span>
          <CodeMark :repo="defaultProject?.repo" />
          <svg class="composer-chip-arrow" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="m7 9 5 5 5-5" />
          </svg>
        </button>

        <!-- The model the next chat starts on. Unset means the workspace
             default, which the server resolves; a pick rides the create call. -->
        <ComposerModelPicker
          :disabled="starting"
          v-model:open="showModelPicker"
          logo-while-loading
          :provider="providerForModelSection(modelView.activeSection)"
          :provider-label="modelView.providerLabel"
          :model-label="modelView.modelLabel"
          :aria-label="`${t('Model for the new chat')} — ${modelLabel}`"
          :model-value="modelView.activeModel"
          :active-models="modelView.activeModel ? [modelView.activeModel] : []"
          :sections="modelSections"
          :reset-key="tasks.modelTransition"
          :refreshing="modelsRefreshing"
          @select="selectModel"
          @refresh="refreshModels"
          @load-error="modelPickerLoadError"
        />

        <input ref="fileInput" class="composer-attach-input" type="file" multiple hidden @change="composer.handleFileSelect" />
        <ComposerAttachButton
          :in-place-available="composer.dropHost === 'native'"
          :disabled="starting"
          @copy="fileInput?.click()"
          @in-place="composer.pickInPlace"
        />
        <span class="composer-spacer" aria-hidden="true" />
        <span v-if="inputText.trim()" class="composer-kbd" aria-hidden="true"><kbd>{{ sendChord }}</kbd> {{ t('send') }}</span>
        <!-- Ciaobot for Mac and iPhone: the chat composer's Dictate, and on an
             empty composer Start voice mode in place of Send. -->
        <HomeIntakeVoice
          v-if="nativeVoice"
          ref="voiceControls"
          v-model:draft="prompt"
          :input="promptEl"
          :variant="variant"
          :blocked="voiceBlocked"
          :has-draft="hasDraft || starting"
          @submit="startWork()"
          @start="startVoiceMode"
        />
        <!-- The accessible name is the title's wording: "Send" with a prompt,
             "New chat" without one (it opens an empty chat in the project the
             chip names). -->
        <button
          v-if="!nativeVoice || voiceControls?.inline || hasDraft || starting"
          type="submit"
          class="send-btn"
          :disabled="starting || draft.reviewImages || inPlacePending > 0 || !hasProjects || voiceControls?.preparing || (quick && !hasPrompt)"
          :aria-label="starting ? t('Opening…') : quick || hasDraft ? t('Send') : t('New chat')"
          :aria-keyshortcuts="hasDraft ? sendKeyshortcuts : undefined"
          :aria-describedby="quick && staged.length && !hasPrompt ? 'home-intake-quick-hint' : undefined"
          :title="quick && !hasPrompt ? t('Type a message to send') : hasDraft ? `${t('Send')} (${sendChord})` : t('New chat')"
        >
          <span v-if="starting" class="home-intake-spinner" aria-hidden="true" />
          <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="m5 12 14-7-4 14-3-6z" />
            <path d="M12 13 19 5" />
          </svg>
        </button>
      </div>
    </ComposerSurface>
    <p v-if="quick && staged.length && !hasPrompt" id="home-intake-quick-hint" class="hint">{{ t('Add a message to send the attachments.') }}</p>
    <template v-if="modelRequested">
      <p v-if="store.workspaceRegistryStatus === 'error'" role="alert">{{ t('Workspace list unavailable.') }}
        <button type="button" class="btn-small" :aria-label="t('Retry workspace list for new chat models')" @click="store.fetchWorkspaces()">{{ t('Retry') }}</button>
      </p>
      <p v-else-if="!tasks.modelWorkspaceEligible" role="status" :aria-label="t('New chat models')" aria-live="polite">{{ t('New chat models unavailable until this workspace is registered.') }}</p>
      <p v-else-if="tasks.modelError" role="alert" :aria-label="t('New chat models')">{{ t('New chat models unavailable:') }} {{ tasks.modelError }}
        <template v-if="tasks.modelStale"> {{ t('Previously loaded models may be out of date.') }}</template>
        <button type="button" class="btn-small" :aria-label="t('Retry new chat models')" @click="tasks.fetchModels()">{{ t('Retry') }}</button>
      </p>
      <p v-else role="status" :aria-label="t('New chat models')" aria-live="polite" :class="{ 'sr-only': !tasks.modelLoading && !tasks.modelEmpty }">{{ tasks.modelLoading ? (tasks.modelStale ? t('Loading new chat models; previous models may be out of date.') : t('Loading new chat models…')) : tasks.modelEmpty ? t('No models listed; availability is unknown.') : tasks.models ? t('New chat models loaded. Availability may be incomplete.') : t('New chat models not loaded.') }}</p>
    </template>
  </section>
</template>

<script lang="ts">
import type { QuickRetry } from '../lib/quickSend'

type StagedItem = { id: number; name: string; preview?: string; grantImages?: number[] } & (
  | { file: File; image: boolean; grantId?: never }
  | { grantId: string; file?: never; image: false }
  | { grantId?: never; file?: never; image: boolean }
)
interface HomeDraft {
  slots: ImageReservations
  reviewImages?: boolean
  editor?: HTMLTextAreaElement
  prompt: string
  staged: StagedItem[]
  attachmentSequence: number
  preferredProjectId: string
  selectedModel: NewChatRuntime | null
  starting: boolean
  preparing?: Promise<void>
  creating?: { projectId: string; known: Set<string> }
  progress: ReturnType<typeof draftProgress>
  quickRetry: QuickRetry | null
}

function draftProgress() {
  return reactive(useComposerUploads())
}

// Home unmounts when a chat opens. Keep drafts for the lifetime of the
// app's store, scoped to the workspace, including files that are still local.
const homeDrafts = new WeakMap<ReturnType<typeof useProjectStore>, Map<string, HomeDraft>>()

function homeDraftFor(store: ReturnType<typeof useProjectStore>, workspace: string): HomeDraft {
  let drafts = homeDrafts.get(store)
  if (!drafts) {
    drafts = new Map()
    homeDrafts.set(store, drafts)
    const retained = drafts
    retainedHomeDrafts.set(store, () => [...retained.values()].some(d =>
      !!(d.prompt || d.staged.length || d.starting || d.creating || d.reviewImages)))
  }
  let draft = drafts.get(workspace)
  if (!draft) {
    draft = reactive({ prompt: '', slots: [], staged: [], attachmentSequence: 0, preferredProjectId: '', selectedModel: null, starting: false, quickRetry: null, progress: draftProgress() })
    drafts.set(workspace, draft)
    store.trackHomeUpload(draft)
  }
  return draft
}
</script>

<script setup lang="ts">
import { t } from '@/i18n'
import { captureSendLift, rememberHomeLift } from '../lib/sendLift'
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, toRefs, watch } from 'vue'
import { useProjectStore, type NewChatRuntime } from '../stores/projects'
import { vDraftMentions } from '../lib/draftMentions'
import { addToken, findTokens, maskCode, type TokenIndex } from '../lib/inlineTokens'
import { useTaskStore } from '../stores/tasks'
import { homeNewChatProjectId, openNewChatPicker } from '../lib/newChat'
import { isApplePlatform } from '../lib/platform'
import { isMemoryProject } from '../lib/memoryPass'
import { inCodeMode, projectCodeTitle } from '../lib/repo'
import CodeMark from './CodeMark.vue'
import ComposerModelPicker from './ComposerModelPicker.vue'
import { providerForModelSection, type ModelSection } from '../lib/modelSections'
import { chosenRuntimeFor, newChatModelView } from '../lib/newChatModel'
import { isImageUpload, readDesktopPaths, splitDropNames, trimPrompt } from '../lib/chatAttachments'
import { writeChatDraft } from '../lib/chatDrafts'
import { dragHasFiles, type NativeDropGrant } from '../lib/nativeDrop'
import { reconcileImageRefs, composerInsertion, draftImages, reserveImageRefs, resizeComposerInput, retainedHomeDrafts, useComposerFileInputs, useComposerUploads, type ImageReservations } from '../composables/useComposerInputs'
import { useKeyboardSettings } from '../composables/useKeyboardSettings'
import { useHomeChipFit } from '../composables/useHomeChipFit'
import { useSlashCommands } from '../composables/useSlashCommands'
import { readSharedContent, removeSharedContent, sharedPrompt, type SharedContent } from '../lib/sharedContent'
import ComposerAttachButton from './ComposerAttachButton.vue'
import ComposerSurface from './ComposerSurface.vue'
import { armVoiceMode, hasNativeVoice } from '../lib/voiceHandoff'

// An empty composer needs neither the slash picker nor the attachment UI.
const SlashCommandPicker = defineAsyncComponent(() => import('./SlashCommandPicker.vue'))
const ComposerAttachmentChip = defineAsyncComponent(() => import('./ComposerAttachmentChip.vue'))
const ComposerDropOverlay = defineAsyncComponent(() => import('./ComposerDropOverlay.vue'))
const ComposerImageChip = defineAsyncComponent(() => import('./ComposerImageChip.vue'))
const ImageReferenceReview = defineAsyncComponent(() => import('./ImageReferenceReview.vue'))
// Dictate and Start voice mode exist only with the native voice bridge
// (Ciaobot for Mac and iPhone), so only there is their code fetched.
const HomeIntakeVoice = defineAsyncComponent(() => import('./HomeIntakeVoice.vue'))
const DictationWave = defineAsyncComponent(() => import('./DictationWave.vue'))
const nativeVoice = hasNativeVoice()

// `quick` is the composer alone on /quick (Ciaobot for Mac's New Chat panel):
// Send needs text, the first message goes over HTTP so its acceptance is known,
// and nothing is staged in or written to the store's shared localStorage maps.
const props = withDefaults(defineProps<{ variant?: 'home' | 'quick' }>(), { variant: 'home' })
const emit = defineEmits<{ sending: []; sendFailed: []; created: [chatId: string, voice?: boolean] }>()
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
function uploadFor(id: number) {
  return draft.value.progress.uploads.find(upload => upload.itemId === id)
}
const promptEl = ref<HTMLTextAreaElement>()
watch([draft, promptEl], ([target, editor], _, cleanup) => {
  target.editor = editor
  cleanup(() => { if (target.editor === editor) target.editor = undefined })
}, { flush: 'sync' })
// Native dictation types into the textarea; only its final result becomes the draft.
const voiceControls = ref<InstanceType<typeof HomeIntakeVoice> | null>(null)
const inputText = computed<string>({
  // Outside capture read the local draft immediately. The child receives
  // its draft prop one render later, which can reset an IME caret on cancel.
  get: () => voiceControls.value?.inline ? voiceControls.value.text : prompt.value,
  set(text) {
    if (voiceControls.value) voiceControls.value.text = text
    else prompt.value = text
  },
})
watch(inputText, () => resizeComposerInput(promptEl.value), { flush: 'post' })
const slash = useSlashCommands({ draft: inputText, input: promptEl })
const commandTokens = computed(() => {
  const index: TokenIndex = new Map()
  for (const command of slash.commands.value) addToken(index, `/${command.name}`)
  return index
})
const draftMentions = computed(() => ({
  text: inputText.value,
  items: [...findTokens(maskCode(inputText.value), commandTokens.value)]
    .filter(({ token }) => token.startsWith('/'))
    .map(({ start, token }) => ({ start, end: start + token.length, label: token })),
}))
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
const defaultProjectLabel = computed(() => defaultProject.value?.name || t('Choose a project'))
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
const modelsRefreshing = ref(false)
const modelRequested = ref(false)
const activeWorkspaceInfo = computed(() => store.workspaceOptions.find(
  workspace => workspace.name === store.activeWorkspace,
))
// The chip and the list name the model concretely: "Claude Code · Opus 4.5"
// for the workspace default as for a pick (lib/newChatModel.ts).
const modelView = computed(() => newChatModelView(tasks.models, activeWorkspaceInfo.value, selectedModel.value, store.workspaceProviderOptions))
const modelLabel = computed(() => (
  modelView.value.providerLabel
    ? [modelView.value.providerLabel, modelView.value.modelLabel].filter(Boolean).join(' · ')
    : t('Loading model…')
))
const modelSections = computed<ModelSection[]>(() => modelView.value.sections)
const barEl = ref<HTMLElement>()
useHomeChipFit(barEl, defaultProjectLabel, computed(() => modelView.value.modelLabel), computed(() => modelView.value.providerLabel))

watch(showModelPicker, open => {
  if (!open) return
  modelRequested.value = true
  if (!tasks.models && !tasks.modelLoading) void tasks.fetchModels()
}, { flush: 'sync' })

watch(() => tasks.modelTransition, () => {
  // The chip names the new workspace's default model, so its catalog is read
  // on every switch, opened or not; otherwise the chip would shrink to the
  // provider alone until the picker is next opened.
  if (tasks.modelWorkspaceEligible && !tasks.modelLoading && !tasks.models) void tasks.fetchModels()
}, { flush: 'sync' })

async function refreshModels(): Promise<void> {
  if (modelsRefreshing.value) return
  modelsRefreshing.value = true
  try {
    await tasks.fetchModels(store.activeWorkspace, { refresh: true })
  } finally {
    modelsRefreshing.value = false
  }
}

function modelPickerLoadError(): void {
  store.pushErrorToast(t('Could not load the model picker'), t('Please try again.'))
}

function selectModel(value: string | string[], sectionKey: string): void {
  if (starting.value || !tasks.modelWorkspaceEligible || !canRetarget()) return
  const model = Array.isArray(value) ? value[0] : value
  selectedModel.value = chosenRuntimeFor(model || '', sectionKey, selectedModel.value, tasks.models, activeWorkspaceInfo.value)
  prepareAttachments()
}

// Same send chord as the chat composer: Dictate always keeps Enter for newlines.
const keyboard = useKeyboardSettings()
const touchKeyboard = () => typeof window !== 'undefined'
  && typeof window.matchMedia === 'function'
  && window.matchMedia('(pointer: coarse)').matches
const enterSends = () => !voiceControls.value?.inline && keyboard.settings.value.keyboard_send_mode === 'enter' && !touchKeyboard()
const sendChord = computed(() => enterSends() ? '↩' : (isApplePlatform() ? '⌘↩' : 'Ctrl+↩'))
const sendKeyshortcuts = computed(() => enterSends() ? 'Enter' : (isApplePlatform() ? 'Meta+Enter' : 'Control+Enter'))

// Commands and skills follow the provider the next chat starts on and the
// workspace whose assets they come from.
watch(
  [
    () => selectedModel.value?.provider ?? defaultProvider.value,
    () => store.activeWorkspace,
    () => defaultProject.value?.project_id,
    () => defaultProject.value?.repo?.path,
    () => defaultProject.value?.repo?.missing,
  ],
  ([provider, workspace, projectId, path]) => {
    slash.dismiss()
    void slash.load(provider, workspace, projectId && path ? { project_id: projectId } : undefined)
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
const stagedImages = computed(() => draftImages(staged.value))
const imageGroups = computed(() => {
  let index = 0
  return staged.value.filter(item => item.image || item.grantId).map(item => ({
    item,
    labels: draftImages([item]).map(() => `Image ${++index}`),
  }))
})

function canRetarget(): boolean {
  if (staged.value.every(item => item.file)) return true
  const message = t('Remove Finder drops before changing project or model, then drop them again.')
  if (quick.value) quickError.value = message
  else store.pushErrorToast(t('Attachments belong to this chat'), message, { noFix: true })
  return false
}
const hasPrompt = computed(() => !!prompt.value.trim() || !!voiceControls.value?.inline)
const hasDraft = computed(() => hasPrompt.value || staged.value.length > 0)
const voiceBlocked = computed(() => starting.value || inPlacePending.value > 0 || !hasProjects.value)
const unregisterHomeDraftGuard = store.registerHomeDraftGuard(() => !!prompt.value || !!staged.value.length || !!incoming.value || inPlacePending.value > 0 || !!voiceControls.value?.open)
onBeforeUnmount(unregisterHomeDraftGuard)
const fileInput = ref<HTMLInputElement | null>(null)
const dropOverlay = ref<InstanceType<typeof ComposerDropOverlay>>()

function stageFiles(files: File[]): void {
  if (starting.value) return
  quickError.value = ''
  const first = stagedImages.value.length
  for (const file of files) {
    staged.value.push({ id: ++draft.value.attachmentSequence, name: file.name || t('pasted image'), image: isImageUpload(file), file })
  }
  prompt.value = reserveImageRefs(draft.value.slots, prompt.value, first + 1, stagedImages.value.length - first, promptEl.value)
  if (files.length) prepareAttachments()
}

function removeStaged(id: number): void {
  quickError.value = ''
  const missing = stagedImages.value.flatMap((item, i) => item.id === id ? [i] : [])
  if (!draft.value.reviewImages) {
    const updated = reconcileImageRefs(draft.value.slots, prompt.value, 1, missing, stagedImages.value.length, promptEl.value)
    if (updated === null) draft.value.reviewImages = true
    else prompt.value = updated
  }
  staged.value = staged.value.filter(item => item.id !== id)
  if (draft.value.quickRetry) delete draft.value.quickRetry.uploaded[id]
  if (!staged.value.length) discardQuickRetry()
}

function onDragOver(event: DragEvent): void {
  if (starting.value || !dragHasFiles(event.dataTransfer?.types)) return
  composer.handleNativeFileDragEnter()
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
// rather than a DOM drop; redeem it while the person is composing.
function stageNative(grant: NativeDropGrant): void {
  if (starting.value) return
  const { imageIndices, documents } = splitDropNames(grant.names)
  prompt.value = reserveImageRefs(draft.value.slots, prompt.value, stagedImages.value.length + 1, imageIndices.length, promptEl.value)
  staged.value.push({
    id: ++draft.value.attachmentSequence,
    name: grant.names.length ? documents.join(', ') : t('Dropped files'),
    grantImages: imageIndices,
    image: false,
    grantId: grant.grantId,
  })
  prepareAttachments()
}
function beginInPlace(): (grant: NativeDropGrant) => Promise<void> {
  const target = draft.value
  const original = target.prompt
  const start = promptEl.value?.selectionStart
  const end = promptEl.value?.selectionEnd
  return async grant => {
    const result = await readDesktopPaths(grant.grantId, { chatId: '', projectId: '' })
    for (const failure of result.failures) store.pushErrorToast(t('Could not use {filename}').replace('{filename}', () => failure.filename), failure.error)
    if (!result.token) return
    if (!mounted) {
      store.pushErrorToast(t('Could not insert paths'), t('The Home draft closed. Choose the files again.'))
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
const dropListeners = [
  ['ciao:native-file-drag-enter', composer.handleNativeFileDragEnter],
  ['ciao:native-file-drop', composer.handleNativeFileDrop],
  ['ciao:native-file-drag-leave', composer.handleNativeFileDragLeave],
  ['dragend', composer.handleNativeFileDragLeave],
  ['blur', composer.handleNativeFileDragLeave],
] as const
onMounted(() => {
  // The chip names the workspace default's concrete model, which only the
  // catalog knows, so read it now: the chip then reads the same open or
  // closed instead of growing on the first open.
  if (tasks.modelWorkspaceEligible && !tasks.models && !tasks.modelLoading) void tasks.fetchModels()
  resizeComposerInput(promptEl.value)
  for (const [event, handler] of dropListeners) window.addEventListener(event, handler)
  const params = new URLSearchParams(window.location.search)
  const id = params.get('shared')
  if (id) {
    void readSharedContent(id).then(content => {
      if (content) incoming.value = content
      else shareError.value = t('The shared item could not be found. Share it again.')
    }).catch(() => { shareError.value = t('Could not open the shared item. Share it again.') })
  }
  if (params.get('new') === '1') void nextTick(() => document.getElementById('home-intake-prompt')?.focus())
  if (params.get('share-error')) shareError.value = params.get('share-error') === 'size'
    ? t('The shared file is too large (20 MB limit).')
    : t('Could not save the shared item. Share it again.')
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
    shareError.value = t('Could not clear the shared item. Try again.')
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
    shareError.value = t('Could not discard the shared item. Try again.')
    return
  }
  incoming.value = null
  clearShareQuery()
}
onBeforeUnmount(() => {
  mounted = false
  for (const [event, handler] of dropListeners) window.removeEventListener(event, handler)
})

/** Serialize additions per workspace draft. Send joins the same promise,
 * even after a Home remount. Keep refs outside the chat tray until Send. */
function prepareAttachments(projectId = defaultProject.value?.project_id): void {
  if (!projectId || !staged.value.length) return
  const target = draft.value
  const runtime = target.selectedModel ?? undefined
  const runtimeKey = JSON.stringify(runtime ?? null)
  const previous = target.preparing
  target.preparing = (async () => {
    await previous
    if (!target.staged.length) return
    let retry = target.quickRetry
    if (retry && (retry.projectId !== projectId || retry.runtimeKey !== runtimeKey)) {
      void store.discardEmptyChat(retry.chatId)
      target.quickRetry = retry = null
    }
    if (!retry) {
      target.creating = { projectId, known: new Set(store.chats.map(c => c.chat_id)) }
      try {
        const chat = await store.createChat(projectId, undefined, undefined, runtime, { deferOpen: true })
        if (!target.staged.length) {
          void store.discardEmptyChat(chat.chat_id)
          return
        }
        target.quickRetry = { chatId: chat.chat_id, projectId, runtimeKey, uploaded: {} }
        retry = target.quickRetry
      } finally {
        target.creating = undefined
      }
    }
    const { prepareDraftItems } = await import('../lib/quickSend')
    if (target.quickRetry !== retry) return
    const result = await prepareDraftItems({ store, projectId, trackUpload: target.progress.trackUpload }, target, retry)
    if (target !== draft.value || target.quickRetry !== retry) return
    if (quick.value) {
      if (result.notices.length) quickNotice.value = result.notices.join(' ')
      if (!result.ok) quickError.value = result.error
    } else {
      for (const notice of result.notices) store.pushToast({ chat_id: '', title: notice, body: '' })
      if (!result.ok) store.pushErrorToast(t('Attachment failed'), result.error, { noFix: true })
    }
  })().catch(error => {
    if (target !== draft.value) return
    if (quick.value) quickError.value = errorText(error)
    else store.pushErrorToast(t('Could not prepare attachments'), errorText(error))
  })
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
  if (empty) {
    draft.value.slots = []
    draft.value.reviewImages = false
  }
  if (quick.value && empty && draft.value.quickRetry && !starting.value) discardQuickRetry()
})

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : t('The request failed.')
}

function onSubmit(): void {
  if (voiceControls.value?.inline) {
    voiceControls.value.sendDictation()
    return
  }
  void startWork()
}

function onPromptKeydown(event: KeyboardEvent): void {
  if (event.isComposing || event.keyCode === 229) return
  if (voiceControls.value?.inline && event.key === 'Enter' && !event.metaKey && !event.ctrlKey) return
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
  onSubmit()
}

async function chooseProject(): Promise<void> {
  if (starting.value || inPlacePending.value || !hasProjects.value || !canRetarget()) return
  await startWork({
    workspace: store.activeWorkspace,
    projectId: defaultProject.value?.project_id,
    rememberOnly: true,
  })
}

/** Create the chat as Send does on an empty composer, then open it in voice mode. */
async function startVoiceMode(): Promise<void> {
  if (hasDraft.value || voiceControls.value?.open) return
  await startWork({ voice: true })
}

async function startWork(options: { workspace?: string; projectId?: string; rememberOnly?: boolean; voice?: boolean } = {}): Promise<void> {
  if (starting.value || inPlacePending.value || !hasProjects.value) return
  const workspace = options.workspace || store.activeWorkspace
  const submitted = homeDraftFor(store, workspace)
  if (submitted.reviewImages) return
  // The engine refuses an empty first prompt, so the quick bar needs text,
  // except to start voice mode, which sends nothing.
  if (quick.value && !options.rememberOnly && !options.voice && !submitted.prompt.trim()) return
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
      prepareAttachments(projectId)
      return
    }

    if (submitted.staged.length) {
      await submitted.preparing
      if (!stillHere()) return
      const cache = submitted.quickRetry
      if (!cache || cache.projectId !== projectId || cache.runtimeKey !== JSON.stringify(runtime ?? null)) {
        prepareAttachments(projectId)
        await submitted.preparing
        if (!stillHere()) return
      }
    }
    if (submitted.reviewImages) return
    const items = submitted.staged.slice()
    const text = submitted.prompt
    const message = trimPrompt(text)
    // A draft may have arrived while the project picker was open.
    if (options.voice && (message || items.length)) return
    if (quick.value) {
      // The user sent a nonempty draft above. A HEIC fallback while waiting
      // can replace the only token with a file attachment.
      if (!message && !items.length && !options.voice) return
      const project = store.projects.find(p => p.project_id === projectId)
      if (project?.workspace !== workspace) return
      quickError.value = ''
      emit('sending')
      sendingEmitted = true
      if (options.voice) {
        // Nothing to send or upload: the main window opens the chat in voice mode.
        const chat = await store.createChat(projectId, undefined, undefined, runtime, { deferOpen: true })
        slash.dismiss()
        emit('created', chat.chat_id, true)
        return
      }
      const { quickSend } = await import('../lib/quickSend')
      await quickSend({
        store,
        draft: submitted,
        projectId,
        runtime,
        trackUpload: submitted.progress.trackUpload,
        setNotice: notice => { quickNotice.value = notice },
        fail: failure => { quickError.value = failure; emit('sendFailed') },
        discardRetry: discardQuickRetry,
        created: chatId => {
          slash.dismiss()
          quickNotice.value = ''
          emit('created', chatId)
        },
      })
      return
    }

    const lift = !options.voice && promptEl.value && promptEl.value.value === text
      ? captureSendLift(promptEl.value) : undefined
    if (items.length) {
      const project = store.projects.find(project => project.project_id === projectId)
      if (project?.workspace !== workspace) return
      const cache = submitted.quickRetry
      if (!cache || cache.projectId !== projectId || cache.runtimeKey !== JSON.stringify(runtime ?? null)) return
      const chatId = cache.chatId
      const uploads = items.flatMap(item => cache.uploaded[item.id] ?? [])
      const attached = uploads.length === items.length
      store.addPendingImageRefs(chatId, uploads.flatMap(upload => upload.imageRefs))
      store.addPendingFiles(chatId, uploads.flatMap(upload => upload.files))
      submitted.quickRetry = null
      submitted.staged = submitted.staged.filter(item => !items.includes(item))
      if (!attached || !stillHere() || !sendFirst(chatId, message, lift)) {
        // The recovery tray contains only successes. Remove missing numbers
        // from the end so the remaining references still name the right image.
        const images = draftImages(items)
        const missing = images.flatMap((item, i) => cache.uploaded[item.id] ? [] : [i])
        const recovery = reconcileImageRefs(submitted.slots, text, 1, missing, images.length)
        writeChatDraft(chatId, recovery === null ? text : trimPrompt(recovery), undefined, { projectId, workspace, reviewImages: recovery === null })
        if (!attached) store.pushErrorToast(t('First message not sent'), t('Review the attachments in the new chat and send when ready.'), { noFix: true })
      }
      if (stillHere()) void store.switchChat(chatId, { skipHistory: true, shouldOpen: stillHere })
    } else {
      const chat = runtime
        ? await store.newChatInProject(projectId, undefined, runtime)
        : await store.newChatInProject(projectId)
      if (!chat) return
      if (options.voice) armVoiceMode(chat.chat_id)
      if (message && !sendFirst(chat.chat_id, message, lift, 'typed')) return
    }

    if (submitted.prompt === text) submitted.prompt = ''
    if (stillHere()) slash.dismiss()
  } catch (error) {
    if (quick.value) {
      quickError.value = `${t('Could not start the chat.')} ${errorText(error)}`
      if (sendingEmitted) emit('sendFailed')
    } else {
      store.pushErrorToast(
        t('Could not start the work'),
        error instanceof Error ? error.message : t('The request failed.'),
      )
    }
  } finally {
    submitted.starting = false
  }
}

/** Send the first message with any spelling corrections dictation heard in it. */
function sendFirst(chatId: string, message: string, lift: ReturnType<typeof captureSendLift>, source?: 'typed'): boolean {
  const corrections = voiceControls.value?.corrections() ?? []
  const previous = lift && store.messagesFor(chatId).at(-1)
  const sent = source || corrections.length
    ? store.sendMessage(chatId, message, undefined, undefined, corrections.length ? corrections : undefined, false, source)
    : store.sendMessage(chatId, message)
  if (sent) voiceControls.value?.clearCorrections()
  if (sent && lift) {
    const added = store.messagesFor(chatId).at(-1)
    if (added && added !== previous && added.role === 'user') {
      rememberHomeLift(added, lift, () => store.activeChatId === chatId)
    }
  }
  return sent
}

function focus(): void {
  promptEl.value?.focus()
}

defineExpose({
  voiceActions: computed(() => voiceControls.value?.voiceActions),
  focus,
  discardFailedSend,
  escapeTaken: computed(() => slash.visible.value || showModelPicker.value || starting.value),
  layerOpen: computed(() => showModelPicker.value),
  sending: computed(() => starting.value),
})
</script>

<style scoped>
.finder-drop {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  max-width: 100%;
  box-sizing: border-box;
  gap: var(--space-2);
  padding: var(--space-1) var(--space-2);
  border: 1px solid var(--border);
  border-radius: var(--radius);
}
.remove-drop {
  min-height: var(--touch);
  padding: 0 var(--space-2);
  border: 0;
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--accent2);
  font-size: var(--text-xs);
  cursor: pointer;
}
.remove-drop:hover { background: var(--bg3); }
/* Fit translated hints at large type without changing draft autosizing. */
#home-intake-prompt:placeholder-shown { field-sizing: content; }
@supports not (field-sizing: content) {
  @media (max-width: 400px) {
    #home-intake-prompt:placeholder-shown { min-height: calc(2lh + 24px); }
  }
}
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

.home-intake-form { position: relative; }
.home-intake-chip-icon {
  color: var(--accent);
}
.home-intake-project { flex: 0 1 auto; }
.home-intake-project:disabled { cursor: default; opacity: 0.6; }
.composer-model { display: flex; flex: 0 2 auto; }

/* On a phone the project's name gets the row's spare width and the model's is
   whole or replaced by its logo; `useHomeChipFit` measures which step fits. The
   repository glyph is decorative and stays in the chip's accessible name. */
@media (max-width: 520px) {
  .home-intake-project .code-mark { display: none; }
  .home-intake-form .composer-bar :deep(.composer-chip-label) { max-width: none; }
  .composer-bar[data-chip-measure] .home-intake-project,
  .composer-bar[data-chip-measure] :deep(.composer-model) { flex: none; max-width: none; }
  .composer-bar[data-chip-fit~="logo"] :deep(.composer-chip-arrow),
  .composer-bar[data-chip-fit~="logo"] :deep(.composer-model .composer-chip-label),
  .composer-bar[data-chip-fit~="logo"] :deep(.composer-model .composer-chip-provider) { display: none; }
  .composer-bar[data-chip-fit~="logo"] :deep(.composer-provider-mark) { display: block; }
  .composer-bar[data-chip-fit~="logo"] :deep(.composer-model) { flex: none; }
  .composer-bar[data-chip-fit~="logo"] :deep(.composer-model .composer-chip) {
    justify-content: center;
    width: var(--touch);
    padding: 0;
  }
  .composer-bar[data-chip-fit~="logo"] .home-intake-project { padding-inline: 10px; }
  .composer-bar[data-chip-fit~="name"] .home-intake-chip-icon { display: none; }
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
