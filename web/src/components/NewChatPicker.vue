<template>
  <DialogRoot
    :open="picker !== null"
    modal
    @update:open="onOpenChange"
  >
    <DialogOverlay as-child>
      <div class="newchat-backdrop">
        <DialogContent
          class="newchat-card"
          aria-modal="true"
          @open-auto-focus="onOpenAutoFocus"
          @escape-key-down="onEscapeKeyDown"
        >
          <DialogTitle as="p" class="newchat-title">{{ t('New chat') }}</DialogTitle>
          <DialogDescription as="p" class="newchat-hint">
            {{ t('Pick a project in {workspace}.').replace('{workspace}', () => workspaceName) }}
            <kbd>1</kbd>–<kbd>9</kbd> {{ t('switch workspace.') }}
          </DialogDescription>
          <div
            class="newchat-options"
            role="listbox"
            :aria-label="t('Choose a project for the new chat')"
          >
            <button
              v-for="item in projectItems"
              :key="item.id"
              type="button"
              ref="itemButtons"
              class="newchat-option"
              :class="{ 'newchat-option--active': selected === item.id }"
              :data-workspace-color="item.color"
              role="option"
              :aria-selected="selected === item.id"
              @click="choose(item.id)"
              @pointermove="onOptionPointerMove($event, item.id)"
            >
              <span class="newchat-name">{{ item.label }}</span>
              <span v-if="item.badge" class="newchat-badge">{{ item.badge }}</span>
              <span v-if="selected === item.id" class="newchat-enter" aria-hidden="true">↵</span>
            </button>
          </div>
        </DialogContent>
      </div>
    </DialogOverlay>
  </DialogRoot>
</template>

<script setup lang="ts">
import { t } from '@/i18n'
import {
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogRoot,
  DialogTitle,
} from 'reka-ui'
import { useEventListener } from '@vueuse/core'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { pendingNewChat } from '../lib/newChat'
import { useProjectStore } from '../stores/projects'
import { workspaceLabel } from '../lib/workspaceLabel'
import { normalizeWorkspaceColor } from '../lib/workspaceColors'
import { isMemoryProject } from '../lib/memoryPass'

interface PickerItem {
  id: string
  label: string
  color: string
  badge: string
}

const picker = pendingNewChat
const store = useProjectStore()

// Which workspace's projects the picker is showing. Local to the picker, not
// `store.activeWorkspace`: browsing with 1-9 is a preview, and assigning the
// store directly made it a commitment. Escaping out left the app on the peeked
// workspace with `activeChatId` still pointing at a chat in the old one, none
// of it persisted - and on the create path it pre-satisfied the
// `project.workspace !== activeWorkspace` check inside `newChatInProject`, so
// the previous chat's WebSocket was never disconnected. `newChatInProject`
// performs the real switch when a project is actually chosen.
const previewWorkspace = ref<string>(store.activeWorkspace)

const projectItems = computed<PickerItem[]>(() => {
  return store.projects
    .filter(p => p.workspace === previewWorkspace.value)
    // The Memory project is app-owned and hidden from the sidebar, so it must
    // not reappear here: this picker is the chooser behind Home's composer chip,
    // both "+ new" affordances, Cmd+T and Option+N, and a chat started there
    // would sit in a project the user cannot then find or move out of. Mirrors
    // the `workspaceProjects` filter rather than reading it, because the picker
    // previews a workspace the app is not in.
    .filter(p => !isMemoryProject(p))
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
    .map(p => ({
      id: p.project_id,
      label: p.name,
      color: normalizeWorkspaceColor(store.workspaceOptions.find(ws => ws.name === p.workspace)?.color),
      badge: p.is_auto && p.name === 'General' ? 'General' : '',
    }))
})

const selected = ref<string>('')
const itemButtons = ref<HTMLButtonElement[]>([])

const workspaceName = computed(() => workspaceLabel(previewWorkspace.value))

function currentIndex(): number {
  return Math.max(0, projectItems.value.findIndex(o => o.id === selected.value))
}

function choose(id: string) {
  picker.value?.resolve(id)
}

function onOptionPointerMove(event: PointerEvent, id: string) {
  // A stationary pointer or a touch drag should not move keyboard selection.
  if (event.pointerType !== 'touch' && event.buttons === 0) selected.value = id
}

function cancel() {
  picker.value?.resolve(null)
}

function onOpenChange(open: boolean) {
  if (!open) cancel()
}

function focusItem(index: number) {
  nextTick(() => {
    itemButtons.value[index]?.focus()
  })
}

function onOpenAutoFocus(event: Event) {
  event.preventDefault()
  focusItem(currentIndex())
}

function onEscapeKeyDown(event: KeyboardEvent) {
  event.preventDefault()
  cancel()
}

// Every key the picker consumes is taken here and taken completely: the
// listener is registered in the CAPTURE phase and calls stopImmediatePropagation.
// ChatLayout's global shortcuts live on `window` too, and two listeners on the
// same target run in registration order, which stopPropagation cannot influence
// — so with a bubble-phase listener the global handler could win the race and
// 1-9 would switch the real workspace before the picker previewed it, or Escape
// would close the chat underneath instead of cancelling the dialog. Capture
// always precedes bubble regardless of who registered first.
function claim(event: KeyboardEvent) {
  event.preventDefault()
  event.stopImmediatePropagation()
}

function onKeydown(event: KeyboardEvent) {
  if (!picker.value) return
  if (event.key === 'Escape') {
    claim(event)
    cancel()
    return
  }
  if (event.key === 'Enter') {
    claim(event)
    choose(selected.value)
    return
  }
  if (event.key === 'Tab') {
    // Focus stays inside the dialog. Tab is deliberately left to native
    // traversal everywhere else in the app, but this is an aria-modal dialog:
    // letting focus walk out of it puts the keyboard on a page the user cannot
    // see, and the next Enter or Space then activates something behind the
    // overlay.
    claim(event)
    const list = projectItems.value
    if (!list.length) return
    const dir = event.shiftKey ? -1 : 1
    const next = (currentIndex() + dir + list.length) % list.length
    selected.value = list[next].id
    focusItem(next)
    return
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    claim(event)
    const list = projectItems.value
    if (!list.length) return
    const dir = event.key === 'ArrowDown' ? 1 : -1
    const next = (currentIndex() + dir + list.length) % list.length
    selected.value = list[next].id
    focusItem(next)
    return
  }
  if (/^[1-9]$/.test(event.key)) {
    const workspace = store.workspaceOptions[Number(event.key) - 1]
    if (workspace) {
      claim(event)
      previewWorkspace.value = workspace.name
      selected.value = projectItems.value[0]?.id ?? ''
      focusItem(0)
    }
  }
}

useEventListener(window, 'keydown', onKeydown, { capture: true })

watch(projectItems, () => {
  const current = projectItems.value.find(o => o.id === selected.value)
  if (!current) selected.value = projectItems.value[0]?.id ?? ''
})

watch(picker, async value => {
  if (!value) return
  // Every open starts from the caller's intended context, not from whatever
  // workspace/project the previous open happened to end on. A project-scoped
  // New still opens the shared picker, but that project is preselected.
  const requestedProject = value.options.projectId
  const requestedWorkspace = value.options.workspace
  previewWorkspace.value = requestedWorkspace || store.activeWorkspace
  selected.value = projectItems.value.some(item => item.id === requestedProject)
    ? requestedProject!
    : projectItems.value[0]?.id ?? ''
  await nextTick()
  // Focus the requested project, not always the first row: a project-scoped New
  // still opens the shared picker, but its own project is what Enter confirms.
  const selectedIndex = projectItems.value.findIndex(item => item.id === selected.value)
  itemButtons.value[selectedIndex >= 0 ? selectedIndex : 0]?.focus()
}, { immediate: true })

onBeforeUnmount(() => {
  picker.value?.resolve(null)
})
</script>

<style scoped>
.newchat-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: calc(var(--space-4) + var(--safe-top)) calc(var(--space-4) + var(--safe-right))
           calc(var(--space-4) + var(--safe-bottom)) calc(var(--space-4) + var(--safe-left));
  background: rgb(0 0 0 / 55%);
}
.newchat-card {
  width: 100%;
  max-width: 36rem;
  max-height: 100%;
  padding: var(--space-4);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--bg2);
  color: var(--fg);
  box-shadow: 0 1.5rem 3rem rgb(0 0 0 / 45%);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.newchat-title {
  margin: 0;
  font-weight: 600;
  font-size: var(--text-lg);
}
.newchat-hint {
  margin: 0 0 var(--space-1);
  color: var(--fg3);
  font-size: var(--text-sm);
}
.newchat-hint kbd {
  padding: 0 4px;
  border: 1px solid var(--border);
  border-radius: var(--radius-xs);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--fg2);
}
.newchat-options {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior-y: contain;
  scrollbar-gutter: stable;
  padding: var(--space-1);
  scroll-padding-block: var(--space-1);
  border-top: 1px solid var(--border);
}
.newchat-option {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--touch);
  flex: 0 0 auto;
  padding: var(--space-2) var(--space-3);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--fg);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background 120ms var(--ease), box-shadow 120ms var(--ease);
}
.newchat-option:hover {
  background: var(--bg3);
}
/* Same current-item treatment as the sidebar: accent-tinted fill and a slim
   accent edge, not a bordered box. */
.newchat-option--active,
.newchat-option--active:hover {
  background: color-mix(in srgb, var(--accent) 13%, transparent);
  box-shadow: inset 2px 0 0 var(--accent);
}
.newchat-name {
  min-width: 0;
  overflow-wrap: anywhere;
}
.newchat-badge {
  margin-left: auto;
  font-size: var(--text-sm);
  color: var(--fg3);
  flex: 0 0 auto;
}
.newchat-enter {
  margin-left: auto;
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  color: var(--fg3);
  flex: 0 0 auto;
}
.newchat-badge + .newchat-enter { margin-left: var(--space-2); }
</style>
