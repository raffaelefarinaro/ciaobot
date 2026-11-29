<template>
  <section class="home-intake" aria-labelledby="home-intake-title">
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

    <form
      class="home-intake-form"
      :class="{ 'home-intake-form--drag': dragOver }"
      aria-label="Start a new chat"
      @submit.prevent="onSubmit"
      @dragover.prevent="dragOver = true"
      @dragleave.self="dragOver = false"
      @drop.prevent="onDrop"
    >
      <!-- Staged attachments. Nothing is uploaded until the chat exists:
           uploads belong to a chat, so they go out right after it is created
           and ride the first message. -->
      <ul v-if="staged.length" class="home-intake-attachments" aria-label="Attachments">
        <li v-for="item in staged" :key="item.id" class="home-intake-attachment">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path v-if="item.image" d="M4 5h16v14H4zM4 15l4-4 4 4 3-3 5 5" />
            <path v-else d="M6 3h9l3 3v15H6z" />
          </svg>
          <span class="home-intake-attachment-name" :title="item.name">{{ item.name }}</span>
          <button type="button" class="home-intake-attachment-remove" :aria-label="`Remove ${item.name}`" @click="removeStaged(item.id)">×</button>
        </li>
      </ul>
      <label class="sr-only" for="home-intake-prompt">Ask Ciao to do something</label>
      <textarea
        id="home-intake-prompt"
        ref="promptEl"
        v-model="prompt"
        rows="3"
        autocomplete="off"
        placeholder="Describe a task or ask a question"
        :disabled="starting"
        @click="slash.refresh()"
        @input="slash.refresh()"
        @keydown="onPromptKeydown"
        @paste="onPaste"
      ></textarea>

      <div class="home-intake-bottom">
        <button
          type="button"
          class="home-intake-chip home-intake-project"
          :disabled="!hasProjects"
          :aria-label="`Choose a project for the new chat — default ${defaultProjectLabel}${defaultProjectCode}`"
          aria-haspopup="dialog"
          @click="chooseProject"
        >
          <svg class="home-intake-chip-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3.5 7.5h6l2-2h9v13h-17z" />
          </svg>
          <span class="home-intake-chip-label">{{ defaultProjectLabel }}</span>
          <CodeMark :repo="defaultProject?.repo" />
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="m7 9 5 5 5-5" />
          </svg>
        </button>

        <!-- The model the next chat starts on. Unset means the workspace
             default, which the server resolves; a pick rides the create call. -->
        <div ref="modelRegion" class="home-intake-model">
          <button
            ref="modelTrigger"
            type="button"
            class="home-intake-chip home-intake-model-trigger"
            :class="{ 'home-intake-model-trigger--named': !!modelView.modelLabel }"
            :title="modelLabel"
            :aria-label="`Model for the new chat — ${modelLabel}`"
            aria-haspopup="listbox"
            :aria-expanded="showModelPicker"
            @click="toggleModelPicker"
          >
            <span class="home-intake-model-dot" aria-hidden="true" />
            <!-- The provider never ellipsises; only the model part does. -->
            <span v-if="modelView.providerLabel" class="home-intake-chip-provider">{{ modelView.providerLabel }}</span>
            <template v-if="modelView.modelLabel">
              <span class="home-intake-chip-sep"> · </span>
              <span class="home-intake-chip-label">{{ modelView.modelLabel }}</span>
            </template>
            <span v-if="!modelView.providerLabel" class="home-intake-chip-label">Loading model…</span>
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
            placement="bottom-start"
            v-on="{ select: modelSelectionHandler(tasks.modelTransition), close: modelCloseHandler(tasks.modelTransition) }"
          />
        </div>

        <input ref="fileInput" type="file" multiple hidden @change="onFileInput" />
        <button type="button" class="home-intake-icon-btn" title="Attach files" aria-label="Attach files" @click="fileInput?.click()">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 12 5-5a3 3 0 0 1 4 4l-7 7a5 5 0 0 1-7-7l7-7" /></svg>
        </button>
        <span class="home-intake-spacer" />
        <span v-if="prompt.trim()" class="home-intake-kbd" aria-hidden="true"><kbd>{{ sendChord }}</kbd> send</span>
        <!-- The accessible name is the title's wording: "Send" with a prompt,
             "New chat" without one (it opens an empty chat in the project the
             chip names). -->
        <button
          type="submit"
          class="home-intake-new"
          :disabled="starting || !hasProjects"
          :aria-label="starting ? 'Opening…' : prompt.trim() ? 'Send' : 'New chat'"
          :aria-keyshortcuts="prompt.trim() ? sendKeyshortcuts : undefined"
          :title="prompt.trim() ? `Send (${sendChord})` : 'New chat'"
        >
          <span v-if="starting" class="home-intake-spinner" aria-hidden="true" />
          <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="m5 12 14-7-4 14-3-6z" />
            <path d="M12 13 19 5" />
          </svg>
        </button>
      </div>
    </form>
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

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useProjectStore, type NewChatRuntime } from '../stores/projects'
import { useTaskStore } from '../stores/tasks'
import { homeNewChatProjectId, openNewChatPicker } from '../lib/newChat'
import { isApplePlatform } from '../lib/platform'
import { isMemoryProject } from '../lib/memoryPass'
import { inCodeMode, projectCodeTitle } from '../lib/repo'
import CodeMark from './CodeMark.vue'
import type { ModelSection } from '../lib/modelSections'
import { chosenRuntimeFor, newChatModelView } from '../lib/newChatModel'
import ModelSelector from './ModelSelector.vue'
import { importDesktopDrop, isImageUpload, uploadChatAttachments } from '../lib/chatAttachments'
import { useKeyboardSettings } from '../composables/useKeyboardSettings'
import { useSlashCommands } from '../composables/useSlashCommands'
import { readSharedContent, removeSharedContent, sharedPrompt, type SharedContent } from '../lib/sharedContent'
import SlashCommandPicker from './SlashCommandPicker.vue'


const store = useProjectStore()
const prompt = ref('')
const promptEl = ref<HTMLTextAreaElement | undefined>()
const slash = useSlashCommands({ draft: prompt, input: promptEl })
const incoming = ref<SharedContent | null>(null)
const shareError = ref('')
const starting = ref(false)
const preferredProjectId = ref('')
const draftsByWorkspace = new Map<string, string>()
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
const selectedModel = ref<NewChatRuntime | null>(null)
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
  if (!showModelPicker.value && !tasks.models && !tasks.modelLoading) void tasks.fetchModels()
  showModelPicker.value = !showModelPicker.value
}

watch(() => tasks.modelTransition, transition => {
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

// A workspace switch changes the project set underneath this form. Preserve
// each scope's unsent prompt instead of carrying Personal text into Work (or
// silently replacing the other workspace's draft with it).
watch(
  () => store.activeWorkspace,
  (next, previous) => {
    if (previous) draftsByWorkspace.set(previous, prompt.value)
    prompt.value = draftsByWorkspace.get(next) ?? ''
    preferredProjectId.value = ''
    // Another workspace has another default provider; an override picked for
    // this one must not silently carry across.
    selectedModel.value = null
  },
  { immediate: true, flush: 'sync' },
)
watch(prompt, value => draftsByWorkspace.set(store.activeWorkspace, value))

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
type StagedItem = { id: number; name: string; image: boolean; file?: File; grantId?: string }
const staged = ref<StagedItem[]>([])
const unregisterHomeDraftGuard = store.registerHomeDraftGuard(() => !!prompt.value || !!staged.value.length || !!incoming.value)
onBeforeUnmount(unregisterHomeDraftGuard)
const fileInput = ref<HTMLInputElement | null>(null)
const dragOver = ref(false)
let stagedSeq = 0

function stageFiles(files: File[]): void {
  for (const file of files) {
    staged.value.push({ id: ++stagedSeq, name: file.name || 'pasted image', image: isImageUpload(file), file })
  }
}

function removeStaged(id: number): void {
  staged.value = staged.value.filter(item => item.id !== id)
}

function onDrop(e: DragEvent): void {
  dragOver.value = false
  const files: File[] = []
  let folder = false
  for (const item of Array.from(e.dataTransfer?.items || [])) {
    if (item.kind !== 'file') continue
    const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory?: boolean } | null }).webkitGetAsEntry?.()
    if (entry?.isDirectory) { folder = true; continue }
    const file = item.getAsFile()
    if (file) files.push(file)
  }
  if (!files.length && e.dataTransfer?.files?.length) files.push(...Array.from(e.dataTransfer.files))
  if (folder) store.pushErrorToast('Could not attach folder', 'Drop individual files instead.')
  stageFiles(files)
}

function onPaste(e: ClipboardEvent): void {
  const images = Array.from(e.clipboardData?.items || [])
    .filter(item => item.type.startsWith('image/'))
    .map(item => item.getAsFile())
    .filter((file): file is File => Boolean(file))
  if (!images.length) return
  e.preventDefault()
  stageFiles(images)
}

function onFileInput(e: Event): void {
  const input = e.target as HTMLInputElement
  stageFiles(Array.from(input.files || []))
  input.value = ''
}

// The desktop app delivers Finder drops as a short-lived grant (5 minutes)
// rather than a DOM drop; hold it and import it once the chat exists.
function onNativeDragEnter(): void { dragOver.value = true }
function onNativeDragLeave(): void { dragOver.value = false }
function onNativeDrop(event: Event): void {
  dragOver.value = false
  const detail = (event as CustomEvent<{ grantId?: string; names?: string[]; error?: string }>).detail || {}
  if (detail.error || !detail.grantId) {
    store.pushErrorToast('Could not attach file', detail.error || 'The native file-drop grant was missing.')
    return
  }
  staged.value.push({
    id: ++stagedSeq,
    name: (detail.names || []).join(', ') || 'Dropped files',
    image: false,
    grantId: detail.grantId,
  })
}
onMounted(() => {
  // The chip names the workspace default's concrete model, which only the
  // catalog knows, so read it now: the chip then reads the same open or
  // closed instead of growing on the first open.
  if (tasks.modelWorkspaceEligible && !tasks.models && !tasks.modelLoading) void tasks.fetchModels()
  window.addEventListener('ciao:native-file-drag-enter', onNativeDragEnter)
  window.addEventListener('ciao:native-file-drag-leave', onNativeDragLeave)
  window.addEventListener('ciao:native-file-drop', onNativeDrop)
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
  window.removeEventListener('ciao:native-file-drag-enter', onNativeDragEnter)
  window.removeEventListener('ciao:native-file-drag-leave', onNativeDragLeave)
  window.removeEventListener('ciao:native-file-drop', onNativeDrop)
})

/** Upload staged items into the new chat's pending attachments. */
async function attachStaged(chatId: string, projectId: string, items: StagedItem[]): Promise<void> {
  const images = items.filter(item => item.file && item.image).map(item => item.file as File)
  const files = items.filter(item => item.file && !item.image).map(item => item.file as File)
  const grants = items.filter(item => item.grantId)
  const report = (failures: { filename: string; error: string }[]) => {
    for (const failure of failures) store.pushErrorToast(`Could not attach ${failure.filename}`, failure.error)
  }
  if (images.length) {
    try {
      await store.uploadImages(chatId, images)
    } catch (error) {
      store.pushErrorToast('Could not attach images', error instanceof Error ? error.message : String(error))
    }
  }
  if (files.length) {
    try {
      const result = await uploadChatAttachments(chatId, files)
      report(result.failures)
      store.addPendingFiles(chatId, result.files)
    } catch (error) {
      store.pushErrorToast('Could not attach files', error instanceof Error ? error.message : String(error))
    }
  }
  for (const grant of grants) {
    try {
      const result = await importDesktopDrop(grant.grantId as string, { chatId, projectId })
      report(result.failures)
      for (const notice of result.notices) store.pushUploadNotice(notice)
      store.addPendingFiles(chatId, result.files)
      store.addPendingImageRefs(chatId, result.imageRefs)
    } catch (error) {
      store.pushErrorToast(`Could not attach ${grant.name}`, `${error instanceof Error ? error.message : String(error)} Drop the files again if this was more than five minutes ago.`)
    }
  }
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
  if (starting.value || !hasProjects.value) return
  await startWork({
    workspace: store.activeWorkspace,
    projectId: defaultProject.value?.project_id,
    rememberOnly: true,
  })
}

async function startWork(options: { workspace?: string; projectId?: string; rememberOnly?: boolean } = {}): Promise<void> {
  if (starting.value || !hasProjects.value) return
  const message = options.rememberOnly ? '' : prompt.value.trim()
  const workspace = options.workspace || store.activeWorkspace
  starting.value = true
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
    if (!projectId) return

    if (options.rememberOnly) {
      preferredProjectId.value = projectId
      return
    }

    const items = staged.value.slice()
    if (message || items.length) {
      const runtime = selectedModel.value ?? undefined
      // The prompt is sent, not seeded as the new chat's draft: a seeded
      // draft would sit in the composer after the message already went out.
      const chat = runtime
        ? await store.newChatInProject(projectId, undefined, runtime)
        : await store.newChatInProject(projectId)
      if (!chat) return
      // Attachments belong to a chat, so they upload now that it exists and
      // go out with the first message: images and files are staged on the chat
      // and go out with the first message.
      if (items.length) await attachStaged(chat.chat_id, projectId, items)
      await store.sendMessage(chat.chat_id, message)
      staged.value = staged.value.filter(item => !items.includes(item))
    } else if (selectedModel.value) {
      await store.newChatInProject(projectId, undefined, selectedModel.value)
    } else {
      await store.newChatInProject(projectId)
    }

    draftsByWorkspace.delete(workspace)
    if (store.activeWorkspace === workspace) {
      prompt.value = ''
      slash.dismiss()
    }
  } catch (error) {
    store.pushErrorToast(
      'Could not start the work',
      error instanceof Error ? error.message : 'The request failed.',
    )
  } finally {
    starting.value = false
  }
}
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

.home-intake-commands {
  margin-bottom: 6px;
}

/* The Home form's lid: the shared rule drops the bottom border so the chat
   picker sits flush on its composer, but here the list closes above the form. */
.home-intake-commands.commands-picker {
  border-bottom: 1px solid var(--border);
  border-radius: 10px;
}

/* The command surface: the prompt, then one bar holding its context
   (project, model) and the single forward action. */
.home-intake-form {
  display: flex;
  flex-direction: column;
  padding: 7px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-composer);
  background: var(--bg2);
  box-shadow: 0 18px 50px rgb(0 0 0 / 14%);
  transition: border-color 160ms var(--ease), box-shadow 160ms var(--ease);
}

.home-intake-form:focus-within {
  border-color: color-mix(in srgb, var(--accent) 55%, var(--border-strong));
  box-shadow: 0 18px 50px rgb(0 0 0 / 14%), 0 0 0 3px color-mix(in srgb, var(--accent) 14%, transparent);
}

.home-intake-form > textarea {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  min-height: 108px;
  padding: 12px 12px 8px;
  border: 0;
  resize: none;
  background: transparent;
  color: var(--fg);
  font: inherit;
  font-size: calc(17px * var(--font-scale));
  line-height: 1.5;
}

.home-intake-form > textarea::placeholder {
  color: var(--fg3);
}

.home-intake-form > textarea:focus {
  box-shadow: none;
  outline: none;
}

.home-intake-bottom {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 6px 2px 0 4px;
  border-top: 1px solid var(--border);
}

.home-intake-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  min-height: 32px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-elev);
  color: var(--fg2);
  font: inherit;
  font-size: var(--text-sm);
  cursor: pointer;
  transition: border-color 120ms var(--ease), color 120ms var(--ease);
}

.home-intake-chip:hover:not(:disabled),
.home-intake-chip[aria-expanded="true"] {
  border-color: var(--border-strong);
  color: var(--fg);
}

.home-intake-chip:disabled {
  cursor: default;
  opacity: 0.6;
}

.home-intake-chip svg {
  flex: none;
}

.home-intake-chip-icon {
  color: var(--accent);
}

/* Long names ellipse inside the chip instead of widening the bar. */
.home-intake-chip-label {
  min-width: 0;
  max-width: 24ch;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.home-intake-chip-provider,
.home-intake-chip-sep {
  flex: none;
  white-space: nowrap;
}

/* A phone shows the model alone; the provider stays in the chip's accessible
   name and tooltip. With no model named yet the provider still shows. */
@media (max-width: 520px) {
  .home-intake-model-trigger--named .home-intake-chip-provider,
  .home-intake-model-trigger--named .home-intake-chip-sep {
    display: none;
  }

  /* The model part never shrinks to nothing (a minimum only here, where the
     row is tight: on a wide screen it would pad short names). */
  .home-intake-model-trigger .home-intake-chip-label {
    min-width: min(8ch, 100%);
  }
}

/* The separator carries its own spaces (so the chip's text reads
   "Claude Code · Opus"); the negative margin cancels the flex gap. */
.home-intake-chip-sep {
  margin: 0 -6px;
  white-space: pre;
}

.home-intake-project {
  flex: 0 1 auto;
}

/* On a phone the row has no room to spare: the glyph is decorative and the
   chip's accessible name carries the repository, so the name and the model
   label keep their width instead. */
@media (max-width: 520px) {
  .home-intake-project .code-mark {
    display: none;
  }
}

/* The project's name keeps a few characters too ("Gene…", not "G…"). */
.home-intake-project .home-intake-chip-label {
  min-width: min(5ch, 100%);
}

.home-intake-model {
  position: relative;
  display: flex;
  flex: 0 2 auto;
  min-width: 0;
}

.home-intake-model-trigger {
  max-width: 100%;
}

.home-intake-model-dot {
  width: 7px;
  height: 7px;
  flex: 0 0 7px;
  border-radius: 50%;
  background: var(--accent2);
}

.home-intake-form--drag {
  border-color: var(--accent);
  box-shadow: 0 18px 50px rgb(0 0 0 / 14%), 0 0 0 3px color-mix(in srgb, var(--accent) 22%, transparent);
}

.home-intake-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 0;
  padding: 4px 4px 0;
  list-style: none;
}

.home-intake-attachment {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  min-height: 30px;
  padding: 0 4px 0 9px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-elev);
  color: var(--fg2);
  font-size: var(--text-sm);
}

.home-intake-attachment svg { flex: none; color: var(--accent); }

.home-intake-attachment-name {
  min-width: 0;
  max-width: 28ch;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.home-intake-attachment-remove {
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: 5px;
  background: none;
  color: var(--fg3);
  cursor: pointer;
  font-size: 15px;
}
.home-intake-attachment-remove:hover { background: var(--bg3); color: var(--fg); }

.home-intake-icon-btn {
  display: grid;
  place-items: center;
  flex: none;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: none;
  color: var(--fg2);
  cursor: pointer;
}
.home-intake-icon-btn:hover { background: var(--bg3); color: var(--fg); }
.home-intake-icon-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

.home-intake-spacer {
  flex: 1;
}

.home-intake-kbd {
  margin-right: 4px;
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--fg3);
  font-size: var(--text-sm);
}
/* A real keycap: readable glyphs at body size, bordered, so the chord is
   legible next to the send button rather than a faint mono smudge. */
.home-intake-kbd kbd {
  display: inline-grid;
  place-items: center;
  min-width: 22px;
  height: 22px;
  padding: 0 6px;
  box-sizing: border-box;
  border: 1px solid var(--border-strong);
  border-bottom-width: 2px;
  border-radius: 5px;
  background: var(--bg-elev);
  color: var(--fg2);
  font-family: var(--font);
  font-size: var(--text-sm);
  font-weight: 600;
  line-height: 1;
}

.home-intake-new {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 36px;
  height: 36px;
  padding: 0;
  border: 0;
  border-radius: 9px;
  background: var(--accent);
  color: var(--on-accent);
  cursor: pointer;
  transition: background 120ms var(--ease), transform 60ms var(--ease);
}

.home-intake-new:hover:not(:disabled) {
  background: var(--accent-strong);
}

.home-intake-new:active:not(:disabled) {
  transform: scale(0.96);
}

.home-intake-new:disabled {
  cursor: default;
  opacity: 0.55;
}

.home-intake-new:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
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

/* Touch layouts: the chips and the send button are real controls, so they
   meet the 44px minimum even though they read as quiet labels. */
@media (pointer: coarse), (max-width: 700px) {
  .home-intake-chip {
    min-height: var(--touch);
  }

  .home-intake-icon-btn,
  .home-intake-attachment-remove {
    width: var(--touch);
    height: var(--touch);
  }

  .home-intake-new {
    width: var(--touch);
    height: var(--touch);
  }
}

@media (max-width: 700px) {
  .home-intake-form > textarea {
    min-height: 92px;
    /* 16px floor: iOS zooms the page into any smaller focused field. */
    font-size: max(16px, calc(16px * var(--font-scale)));
  }

  .home-intake-kbd {
    display: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .home-intake-form,
  .home-intake-chip,
  .home-intake-new {
    transition: none;
  }

  .home-intake-spinner {
    animation-duration: 2.4s;
  }
}
/* Touch phones: the form is rounder (--radius-composer), so the controls on
   its bottom edge become pills and circles to stay concentric with it. */
@media (max-width: 768px) and (pointer: coarse) {
  .home-intake-chip,
  .home-intake-icon-btn,
  .home-intake-new { border-radius: 999px; }
}
</style>
