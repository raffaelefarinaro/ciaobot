// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import HomeIntake from '../HomeIntake.vue'
import { applyKeyboardSettings } from '../../composables/useKeyboardSettings'
import { useProjectStore } from '../../stores/projects'
import { useTaskStore } from '../../stores/tasks'
import type { ChatInfo } from '../../lib/types'
import { api } from '../../lib/api'
import { readChatDraft } from '../../lib/chatDrafts'
import type { ImageUploadResult } from '../../lib/chatAttachments'
import ComposerAttachButton from '../ComposerAttachButton.vue'

const PDF_REF = 'drop_' + 'a'.repeat(32)
function imageResult(over: Partial<ImageUploadResult> = {}): ImageUploadResult {
  return { refs: [], files: [], notices: [], failures: [], ...over }
}

const openPicker = vi.hoisted(() => vi.fn())
const shared = vi.hoisted(() => ({ read: vi.fn(), remove: vi.fn() }))
const readPaths = vi.hoisted(() => vi.fn())
const importDrop = vi.hoisted(() => vi.fn())

vi.mock('../../lib/chatAttachments', async importOriginal => ({
  ...await importOriginal<typeof import('../../lib/chatAttachments')>(),
  readDesktopPaths: readPaths,
  importDesktopDrop: importDrop,
}))

vi.mock('../../lib/newChat', async () => ({
  homeNewChatProjectId: (await import('vue')).ref(''),
  openNewChatPicker: openPicker,
}))
vi.mock('../../lib/sharedContent', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/sharedContent')>(),
  readSharedContent: shared.read,
  removeSharedContent: shared.remove,
}))

describe('HomeIntake', () => {
  afterEach(() => { delete (window as unknown as { webkit?: unknown }).webkit })
  beforeEach(() => {
    applyKeyboardSettings({ keyboard_shortcuts: {}, keyboard_send_mode: 'modifier' })
    setActivePinia(createPinia())
    openPicker.mockReset()
    shared.read.mockReset()
    shared.remove.mockReset().mockResolvedValue(undefined)
    readPaths.mockReset()
    vi.restoreAllMocks()
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:home-preview')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    window.history.replaceState({}, '', '/')
  })

  it('restores each workspace’s unsent prompt and staged files after navigating away from Home', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    const mountHome = () => mount(HomeIntake, { global: { stubs: { ComposerAttachButton: true } } })
    const home = mountHome()
    await home.get('#home-intake-prompt').setValue('Keep this draft')
    const attachment = home.get<HTMLInputElement>('input[type=file]')
    Object.defineProperty(attachment.element, 'files', { value: [new File(['notes'], 'notes.txt')] })
    await attachment.trigger('change')
    await vi.waitFor(() => expect(home.text()).toContain('notes.txt'))
    home.unmount()

    const reopened = mountHome()
    expect(reopened.get<HTMLTextAreaElement>('#home-intake-prompt').element.value).toBe('Keep this draft')
    await flushPromises()
    expect(reopened.text()).toContain('notes.txt')
    store.activeWorkspace = 'work'
    await nextTick()
    expect(reopened.get<HTMLTextAreaElement>('#home-intake-prompt').element.value).toBe('')
    expect(reopened.text()).not.toContain('notes.txt')
    reopened.unmount()
  })

  it('inserts in-place paths at the caret before sending and protects a pending grant', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    store.projects = [{ project_id: 'general', name: 'General', workspace: 'personal', order: 0 }] as typeof store.projects
    let resolveGrant!: (value: unknown) => void
    Object.assign(window, { webkit: { messageHandlers: { ciaobotNativeDrop: {
      postMessage: () => new Promise(resolve => { resolveGrant = resolve }),
    } } } })
    readPaths.mockResolvedValue({ token: '"/tmp/a.txt"', failures: [], notice: undefined })
    const create = vi.spyOn(store, 'newChatInProject').mockResolvedValue({ chat_id: 'home' } as ChatInfo)
    const send = vi.spyOn(store, 'sendMessage').mockReturnValue(true)
    const wrapper = mount(HomeIntake, { global: { stubs: { ComposerAttachButton: true } } })
    const input = wrapper.get<HTMLTextAreaElement>('#home-intake-prompt')
    await input.setValue('Read now')
    input.element.setSelectionRange(5, 5)
    wrapper.getComponent(ComposerAttachButton).vm.$emit('in-place')
    await nextTick()
    expect(store.hasHomeDraft()).toBe(true)
    await wrapper.get('form').trigger('submit')
    expect(create).not.toHaveBeenCalled()
    resolveGrant({ grantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', names: ['a.txt'] })
    await flushPromises()
    expect(input.element.value).toContain('"/tmp/a.txt"')
    expect(input.element.value.indexOf('"/tmp/a.txt"')).toBeLessThan(input.element.value.indexOf('now'))
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(send).toHaveBeenCalledWith('home', expect.stringContaining('"/tmp/a.txt"'), undefined, undefined, undefined, false, 'typed')
    wrapper.unmount()
  })

  it('keeps edits made while the paths are being resolved', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    store.projects = [{ project_id: 'general', name: 'General', workspace: 'personal', order: 0 }] as typeof store.projects
    let resolvePaths!: (value: unknown) => void
    Object.assign(window, { webkit: { messageHandlers: { ciaobotNativeDrop: {
      postMessage: async () => ({ grantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', names: ['a.txt'] }),
    } } } })
    readPaths.mockImplementation(() => new Promise(resolve => { resolvePaths = resolve }))
    const wrapper = mount(HomeIntake, { global: { stubs: { ComposerAttachButton: true } } })
    const input = wrapper.get<HTMLTextAreaElement>('#home-intake-prompt')
    await input.setValue('Before')
    wrapper.getComponent(ComposerAttachButton).vm.$emit('in-place')
    await flushPromises()
    await input.setValue('Changed')
    resolvePaths({ token: '"/tmp/a.txt"', failures: [], notice: undefined })
    await flushPromises()
    expect(input.element.value).toBe('Changed "/tmp/a.txt" ')
    wrapper.unmount()
  })

  it('protects the mounted Home prompt and staged files from search-draft navigation', async () => {
    const store = useProjectStore()
    const wrapper = mount(HomeIntake)
    expect(store.hasHomeDraft()).toBe(false)
    await wrapper.get('#home-intake-prompt').setValue('Keep this')
    expect(store.hasHomeDraft()).toBe(true)
    await wrapper.get('#home-intake-prompt').setValue('')
    const input = wrapper.get<HTMLInputElement>('input[type=file]')
    Object.defineProperty(input.element, 'files', { configurable: true, value: [new File(['x'], 'notes.txt')] })
    await input.trigger('change')
    expect(store.hasHomeDraft()).toBe(true)
    wrapper.unmount()
    expect(store.hasHomeDraft()).toBe(false)
  })

  it('stages an OS-shared file and text only after the user accepts, without sending', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    store.projects = [{ project_id: 'general', name: 'General', workspace: 'personal', order: 0 }] as typeof store.projects
    window.history.replaceState({}, '', '/?shared=share-1')
    const file = new File(['notes'], 'notes.txt', { type: 'text/plain' })
    shared.read.mockResolvedValue({ id: 'share-1', title: 'Notes', text: 'Read this', url: 'https://example.org', files: [file] })
    const send = vi.spyOn(store, 'sendMessage')
    const wrapper = mount(HomeIntake)
    await flushPromises()
    expect(wrapper.get('.home-intake-share').text()).toContain('1 file')
    expect(send).not.toHaveBeenCalled()
    expect(wrapper.get<HTMLTextAreaElement>('#home-intake-prompt').element.value).toBe('')

    await wrapper.get('.home-intake-share button').trigger('click')
    await flushPromises()
    expect(wrapper.get<HTMLTextAreaElement>('#home-intake-prompt').element.value).toBe('Notes\n\nRead this\n\nhttps://example.org')
    await vi.waitFor(() => expect(wrapper.get('.file-chip-name').text()).toBe('notes.txt'))
    expect(shared.remove).toHaveBeenCalledWith('share-1')
    expect(window.location.search).toBe('')
    expect(send).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('marks the project chip with the code glyph only for a linked repository, named in its label', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    store.projects = [{
      project_id: 'general', name: 'General', workspace: 'personal', order: 0,
      repo: { path: '/r/app', branch: 'main', dirty: false, missing: false },
    }] as typeof store.projects
    const wrapper = mount(HomeIntake)
    await flushPromises()
    const chip = wrapper.get('.home-intake-project')
    expect(chip.get('.code-mark').text()).toBe('›_')
    expect(chip.get('.code-mark').attributes('aria-hidden')).toBe('true')
    expect(chip.attributes('aria-label')).toBe(
      'Choose a project for the new chat — default General, Linked to a repository: app',
    )

    store.projects[0].repo = null
    await flushPromises()
    expect(wrapper.find('.home-intake-project .code-mark').exists()).toBe(false)
    expect(wrapper.get('.home-intake-project').attributes('aria-label'))
      .toBe('Choose a project for the new chat — default General')
    wrapper.unmount()
  })

  it('discards an OS-shared item without changing an existing draft', async () => {
    window.history.replaceState({}, '', '/?shared=share-2')
    shared.read.mockResolvedValue({ id: 'share-2', title: '', text: 'Secret', url: '', files: [] })
    const wrapper = mount(HomeIntake)
    await flushPromises()
    await wrapper.get<HTMLTextAreaElement>('#home-intake-prompt').setValue('Existing work')
    await wrapper.findAll('.home-intake-share button')[1].trigger('click')
    await flushPromises()
    expect(wrapper.get<HTMLTextAreaElement>('#home-intake-prompt').element.value).toBe('Existing work')
    expect(shared.remove).toHaveBeenCalledWith('share-2')
    expect(wrapper.find('.home-intake-share').exists()).toBe(false)
    wrapper.unmount()
  })

  it('sends straight into the chip project without asking again', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'general', name: 'General', workspace: 'personal', order: 0 },
      { project_id: 'launch', name: 'Launch', workspace: 'personal', order: 1 },
    ] as unknown as typeof store.projects
    store.activeWorkspace = 'personal'

    const chat = { chat_id: 'new-chat' } as ChatInfo
    const create = vi.spyOn(store, 'newChatInProject').mockResolvedValue(chat)
    const send = vi.spyOn(store, 'sendMessage').mockReturnValue(true)

    const wrapper = mount(HomeIntake)
    const input = wrapper.get<HTMLInputElement>('#home-intake-prompt')
    await input.setValue('Turn the research notes into a decision brief')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(openPicker).not.toHaveBeenCalled()
    // Default title leaves the sent prompt eligible for auto-titling.
    expect(create).toHaveBeenCalledWith('general')
    expect(send).toHaveBeenCalledWith('new-chat', 'Turn the research notes into a decision brief', undefined, undefined, undefined, false, 'typed')
    expect(wrapper.get<HTMLTextAreaElement>('#home-intake-prompt').element.value).toBe('')
    wrapper.unmount()
  })

  it('keeps the project chip in sync with the workspace default', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'personal-general', name: 'General', workspace: 'personal', order: 0 },
      { project_id: 'work-launch', name: 'Launch', workspace: 'work', order: 0 },
    ] as unknown as typeof store.projects
    store.activeWorkspace = 'personal'

    const wrapper = mount(HomeIntake)
    expect(wrapper.get('.home-intake-project').text()).toContain('General')

    store.activeWorkspace = 'work'
    await nextTick()
    expect(wrapper.get('.home-intake-project').text()).toContain('Launch')
    wrapper.unmount()
  })

  it('never falls back to the hidden Memory project for the chip', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'launch', name: 'Launch', workspace: 'personal', order: 0 },
      { project_id: 'mem-personal', name: 'Memory', workspace: 'personal', kind: 'memory', order: 1 },
      { project_id: 'mem-work', name: 'Memory', workspace: 'work', kind: 'memory', order: 0 },
    ] as unknown as typeof store.projects
    store.activeWorkspace = 'personal'

    const wrapper = mount(HomeIntake)
    // No General in this workspace, so the fallback has to choose. It picks the
    // first ordinary project, not the app-owned one the sidebar hides.
    expect(wrapper.get('.home-intake-project').text()).toContain('Launch')

    // A workspace whose only project is the Memory one has no visible target,
    // so the chip admits it has none instead of naming a hidden project.
    store.activeWorkspace = 'work'
    await nextTick()
    expect(wrapper.get('.home-intake-project').text()).toContain('Choose a project')
    expect(wrapper.get('.home-intake-project').text()).not.toContain('Memory')
    wrapper.unmount()
  })

  it('remembers a picked project without creating a chat or clearing the draft', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'general', name: 'General', workspace: 'personal', order: 0 },
      { project_id: 'launch', name: 'Launch', workspace: 'personal', order: 1 },
    ] as unknown as typeof store.projects
    store.activeWorkspace = 'personal'
    openPicker.mockResolvedValue('launch')
    const create = vi.spyOn(store, 'newChatInProject').mockResolvedValue({ chat_id: 'x' } as ChatInfo)

    const wrapper = mount(HomeIntake)
    await wrapper.get<HTMLTextAreaElement>('#home-intake-prompt').setValue('Keep this draft')
    await wrapper.get('.home-intake-project').trigger('click')
    await flushPromises()

    expect(store.newChatInProject).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
    expect(wrapper.get('.home-intake-project').text()).toContain('Launch')
    expect(wrapper.get<HTMLTextAreaElement>('#home-intake-prompt').element.value).toBe('Keep this draft')
    wrapper.unmount()
  })

  it('uses the remembered project for the next request', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'general', name: 'General', workspace: 'personal', order: 0 },
      { project_id: 'launch', name: 'Launch', workspace: 'personal', order: 1 },
    ] as unknown as typeof store.projects
    store.activeWorkspace = 'personal'
    openPicker.mockResolvedValue('launch')
    const create = vi.spyOn(store, 'newChatInProject').mockResolvedValue({ chat_id: 'x' } as ChatInfo)
    vi.spyOn(store, 'sendMessage').mockReturnValue(true)

    const wrapper = mount(HomeIntake)
    await wrapper.get('.home-intake-project').trigger('click')
    await flushPromises()
    await wrapper.get<HTMLTextAreaElement>('#home-intake-prompt').setValue('Ship it')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(openPicker).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenCalledWith('launch')
    wrapper.unmount()
  })

  it('keeps drafts scoped to their workspace and never chooses a project inline', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'personal-launch', name: 'Launch', workspace: 'personal', order: 0 },
      { project_id: 'work-general', name: 'General', workspace: 'work', order: 0 },
    ] as unknown as typeof store.projects
    store.activeWorkspace = 'personal'
    vi.spyOn(store, 'newChatInProject').mockResolvedValue({ chat_id: 'work-chat' } as ChatInfo)
    vi.spyOn(store, 'sendMessage').mockReturnValue(true)

    const wrapper = mount(HomeIntake)
    const input = wrapper.get<HTMLTextAreaElement>('#home-intake-prompt')
    await input.setValue('Personal launch brief')

    store.activeWorkspace = 'work'
    await nextTick()
    expect(input.element.value).toBe('')

    await input.setValue('Work planning brief')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(openPicker).not.toHaveBeenCalled()
    expect(store.newChatInProject).toHaveBeenCalledWith('work-general')

    store.activeWorkspace = 'personal'
    await nextTick()
    expect(input.element.value).toBe('Personal launch brief')
    wrapper.unmount()
  })

  it('opens an empty chat when New is used without a prompt', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'general', name: 'General', workspace: 'personal', order: 0 },
    ] as unknown as typeof store.projects
    store.activeWorkspace = 'personal'
    const create = vi.spyOn(store, 'newChatInProject').mockResolvedValue({ chat_id: 'empty' } as ChatInfo)

    const wrapper = mount(HomeIntake)
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(create).toHaveBeenCalledWith('general')
    wrapper.unmount()
  })

  it('names the submit button for what it does, matching its title', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'general', name: 'General', workspace: 'personal', order: 0 },
    ] as unknown as typeof store.projects
    store.activeWorkspace = 'personal'
    vi.spyOn(store, 'newChatInProject').mockResolvedValue({ chat_id: 'x' } as ChatInfo)
    vi.spyOn(store, 'sendMessage').mockReturnValue(true)

    const wrapper = mount(HomeIntake)
    const submit = wrapper.get('button[type="submit"]')
    expect(submit.attributes('aria-label')).toBe('New chat')
    expect(submit.attributes('title')).toBe('New chat')

    await wrapper.get<HTMLTextAreaElement>('#home-intake-prompt').setValue('Draft the plan')
    expect(submit.attributes('aria-label')).toBe('Send')
    expect(submit.attributes('title')).toMatch(/^Send \(.+\)$/)
    wrapper.unmount()
  })

  it('sends with Cmd/Ctrl+Enter and keeps bare Enter as a newline', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'general', name: 'General', workspace: 'personal', order: 0 },
    ] as unknown as typeof store.projects
    store.activeWorkspace = 'personal'
    vi.spyOn(store, 'newChatInProject').mockResolvedValue({ chat_id: 'x' } as ChatInfo)
    vi.spyOn(store, 'sendMessage').mockReturnValue(true)

    const wrapper = mount(HomeIntake)
    const input = wrapper.get<HTMLTextAreaElement>('#home-intake-prompt')
    await input.setValue('Draft the plan')
    await input.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(store.newChatInProject).not.toHaveBeenCalled()

    await input.trigger('keydown', { key: 'Enter', ctrlKey: true })
    await flushPromises()
    expect(store.newChatInProject).toHaveBeenCalledWith('general')
    wrapper.unmount()
  })

  it('supports Enter to send while Shift+Enter remains a newline', async () => {
    applyKeyboardSettings({ keyboard_send_mode: 'enter' })
    const store = useProjectStore()
    store.projects = [{ project_id: 'general', name: 'General', workspace: 'personal', order: 0 }] as unknown as typeof store.projects
    store.activeWorkspace = 'personal'
    vi.spyOn(store, 'newChatInProject').mockResolvedValue({ chat_id: 'x' } as ChatInfo)
    vi.spyOn(store, 'sendMessage').mockReturnValue(true)

    const wrapper = mount(HomeIntake)
    const input = wrapper.get<HTMLTextAreaElement>('#home-intake-prompt')
    await input.setValue('Draft the plan')
    await input.trigger('keydown', { key: 'Enter', shiftKey: true })
    await flushPromises()
    expect(store.newChatInProject).not.toHaveBeenCalled()

    await input.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(store.newChatInProject).toHaveBeenCalledWith('general')
    wrapper.unmount()
  })

  it('highlights the workspace default, keeps following it when its row is picked, and offers the way back after a pin', async () => {
    const store = useProjectStore()
    store.workspaces = [
      { name: 'personal', vault_root: '', default_provider: 'claude' },
    ] as unknown as typeof store.workspaces
    store.workspaceRegistryStatus = 'ready'
    store.projects = [
      { project_id: 'general', name: 'General', workspace: 'personal', order: 0 },
    ] as unknown as typeof store.projects
    store.activeWorkspace = 'personal'
    const tasks = useTaskStore()
    tasks.models = {
      models: ['default', 'opus'], default: 'default',
      provider_models: { claude: ['default', 'opus', 'sonnet'] },
      provider_defaults: { claude: 'default' },
      providers: [{ id: 'claude', label: 'Anthropic (via Claude Code)', short_label: 'Claude Code', capabilities: {} }],
      provider_catalog_evidence: { claude: { status: 'observed', source: null, reason: null, models: [
        { id: 'default', label: 'Default (recommended)', description: 'Opus 4.5' },
        { id: 'opus', label: 'Opus' },
        { id: 'sonnet', label: 'Sonnet' },
      ] } },
    } as unknown as typeof tasks.models
    const create = vi.spyOn(store, 'newChatInProject').mockResolvedValue({ chat_id: 'x' } as ChatInfo)
    vi.spyOn(store, 'sendMessage').mockReturnValue(true)
    const wrapper = mount(HomeIntake, { attachTo: document.body })
    const trigger = wrapper.get('.model-picker-summary')
    expect(trigger.text()).toBe('Opus 4.5')
    expect(trigger.attributes('title')).toBe('Claude Code · Opus 4.5')

    const options = () => Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
    await trigger.trigger('click')
    await vi.dynamicImportSettled()
    await flushPromises()
    expect(document.body.textContent).not.toMatch(/\bdefault\b/i)
    const current = options().find(option => option.dataset.model === 'default')!
    expect(current.textContent).toContain('Opus 4.5')
    expect(current.getAttribute('aria-selected')).toBe('true')
    // Picking the default's own row keeps following the workspace default.
    current.click()
    await flushPromises()
    await wrapper.get<HTMLTextAreaElement>('#home-intake-prompt').setValue('One')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(create).toHaveBeenLastCalledWith('general')

    // A pin offers one way back, which follows the default again.
    await trigger.trigger('click')
    await flushPromises()
    options().find(option => option.dataset.model === 'sonnet')!.click()
    await flushPromises()
    expect(trigger.text()).toBe('Sonnet')
    expect(trigger.attributes('title')).toBe('Claude Code · Sonnet')
    await trigger.trigger('click')
    await flushPromises()
    const back = options().find(option => option.textContent?.includes('Use workspace default'))!
    expect(back.textContent).toContain('Use workspace default (Claude Code · Opus 4.5)')
    back.click()
    await flushPromises()
    expect(trigger.text()).toBe('Opus 4.5')
    expect(trigger.attributes('title')).toBe('Claude Code · Opus 4.5')
    wrapper.unmount()
  })

  it('starts the chat on a picked model instead of the workspace default', async () => {
    const store = useProjectStore()
    store.workspaces = [
      { name: 'personal', vault_root: '', default_provider: 'opencode' },
    ] as unknown as typeof store.workspaces
    store.workspaceRegistryStatus = 'ready'
    store.workspaceProviderOptions = [
      { value: 'claude', label: 'Claude' },
      { value: 'opencode', label: 'OpenCode' },
    ] as unknown as typeof store.workspaceProviderOptions
    store.projects = [
      { project_id: 'general', name: 'General', workspace: 'personal', order: 0 },
    ] as unknown as typeof store.projects
    store.activeWorkspace = 'personal'
    const tasks = useTaskStore()
    tasks.models = {
      models: ['opus', 'sonnet'], default: 'opus',
      provider_models: { claude: ['opus', 'sonnet'], opencode: ['openai/gpt-5.2'] },
      provider_defaults: { claude: 'opus', opencode: 'openai/gpt-5.2' },
      opencode_models: ['openai/gpt-5.2'],
      providers: [
        { id: 'claude', label: 'Anthropic (via Claude Code)', short_label: 'Claude Code', capabilities: {} },
        { id: 'opencode', label: 'OpenCode', short_label: 'OpenCode', capabilities: {} },
      ],
    } as unknown as typeof tasks.models
    const create = vi.spyOn(store, 'newChatInProject').mockResolvedValue({ chat_id: 'x' } as ChatInfo)
    vi.spyOn(store, 'sendMessage').mockReturnValue(true)

    const wrapper = mount(HomeIntake, { attachTo: document.body })
    const trigger = wrapper.get('.model-picker-summary')
    // The workspace default, named concretely: never "default".
    expect(trigger.text()).toBe('GPT-5.2')
    expect(trigger.attributes('title')).toBe('OpenCode · GPT-5.2')
    expect(wrapper.get('button[type="submit"]').attributes('aria-label')).toBe('New chat')

    await trigger.trigger('click')
    await vi.dynamicImportSettled()
    await flushPromises()
    const sonnet = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
      .find(option => option.dataset.model === 'sonnet')
    expect(sonnet).toBeTruthy()
    sonnet!.click()
    await flushPromises()
    expect(trigger.text()).toBe('Sonnet')
    expect(trigger.attributes('title')).toBe('Claude Code · Sonnet')

    await wrapper.get<HTMLTextAreaElement>('#home-intake-prompt').setValue('Plan the week')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(create).toHaveBeenCalledWith('general', undefined, { model: 'sonnet', provider: 'claude' })

    // A workspace switch drops the override: the other workspace has its
    // own default.
    store.activeWorkspace = 'work'
    await nextTick()
    expect(wrapper.get('.model-picker-summary').text()).not.toContain('sonnet')
    wrapper.unmount()
  })

  it('stages dropped files and sends them with the first message of the new chat', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'general', name: 'General', workspace: 'personal', order: 0, vault_folder: 'Projects/General' },
    ] as unknown as typeof store.projects
    store.activeWorkspace = 'personal'
    vi.spyOn(api, 'post').mockResolvedValue({ chat_id: 'fresh', project_id: 'general' })
    const uploadImages = vi.spyOn(store, 'uploadImagesUnstaged').mockResolvedValue(imageResult({ refs: ['img_1'] }))
    const send = vi.spyOn(store, 'sendMessage').mockReturnValue(true)
    const xhrUrls: string[] = []
    class FakeXhr {
      status = 0
      responseText = ''
      upload = { onprogress: null as null | ((event: unknown) => void) }
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      onabort: (() => void) | null = null
      open(_method: string, url: string): void { xhrUrls.push(url) }
      send(): void {
        this.status = 200
        this.responseText = JSON.stringify({ file_refs: [{ ref: 'drop_' + 'a'.repeat(32), name: 'brief.pdf' }] })
        queueMicrotask(() => this.onload?.())
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeXhr)

    const wrapper = mount(HomeIntake)
    const doc = new File(['x'], 'brief.pdf', { type: 'application/pdf' })
    const shot = new File(['y'], 'shot.png', { type: 'image/png' })
    await wrapper.get('form').trigger('drop', { dataTransfer: { items: [], files: [doc, shot] } })
    await vi.waitFor(() => {
      expect(wrapper.get('.file-chip-name').text()).toBe('brief.pdf')
      expect(wrapper.get('.image-preview').attributes('title')).toBe('Image 1')
    })
    await vi.waitFor(() => expect(uploadImages).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(wrapper.findAll('.composer-upload-ready')).toHaveLength(2))
    expect(xhrUrls).toHaveLength(1)
    expect(send).not.toHaveBeenCalled()
    expect(wrapper.get<HTMLTextAreaElement>('#home-intake-prompt').element.value.trim()).toBe('[Image 1]')

    await wrapper.get<HTMLTextAreaElement>('#home-intake-prompt').setValue('Summarise these')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(uploadImages).toHaveBeenCalledTimes(1)
    expect(xhrUrls).toHaveLength(1)
    expect(store.pendingImagesFor('fresh')).toEqual(['img_1'])
    expect(uploadImages).toHaveBeenCalledWith('fresh', [shot], expect.any(Function))
    expect(xhrUrls[0]).toContain('/api/chats/fresh/attachments')
    expect(send).toHaveBeenCalledWith('fresh', 'Summarise these')
    expect(store.pendingFilesFor('fresh')).toEqual([{ ref: 'drop_' + 'a'.repeat(32), name: 'brief.pdf' }])
    expect(wrapper.findAll('.home-intake-attachment')).toHaveLength(0)
    vi.unstubAllGlobals()
    wrapper.unmount()
  })

  it('counts native images before a later pasted image and redeems the grant once', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    store.projects = [{ project_id: 'general', workspace: 'personal' }] as typeof store.projects
    vi.spyOn(store, 'createChat').mockResolvedValue({ chat_id: 'native' } as ChatInfo)
    vi.spyOn(store, 'uploadImagesUnstaged').mockResolvedValue(imageResult({ refs: ['paste.png'] }))
    vi.spyOn(store, 'switchChat').mockResolvedValue(undefined)
    vi.spyOn(store, 'sendMessage').mockReturnValue(true)
    let release!: () => void
    importDrop.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve })
      return { imageRefs: ['native.png'], files: [], notices: [], failures: [] }
    })
    const wrapper = mount(HomeIntake)
    window.dispatchEvent(new CustomEvent('ciao:native-file-drop', { detail: { grantId: 'grant', names: ['shot.png'] } }))
    await vi.waitFor(() => expect(wrapper.get('.image-preview progress').attributes('aria-label')).toBe('Processing Image 1…'))
    expect(wrapper.get('.image-preview').text()).not.toContain('shot.png')
    const files = [new File(['x'], 'paste.png', { type: 'image/png' })]
    await wrapper.get('form').trigger('drop', { dataTransfer: { items: [], files } })
    expect(wrapper.get<HTMLTextAreaElement>('#home-intake-prompt').element.value).toContain('[Image 2]')
    const comparison = 'Compare [Image 1] with [Image 2]'
    await wrapper.get('#home-intake-prompt').setValue(comparison)
    release()
    await vi.waitFor(() => expect(wrapper.find('[aria-label="Open image 1"]').exists()).toBe(true))
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(importDrop).toHaveBeenCalledTimes(1)
    expect(store.pendingImagesFor('native')).toEqual(['native.png', 'paste.png'])
    expect(vi.mocked(store.sendMessage).mock.calls[0][1]).toBe(comparison)
    wrapper.unmount()
  })

  it('preserves a reopened Home selection and holds edited references for review on HEIC fallback', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    store.projects = [{ project_id: 'general', workspace: 'personal' }] as typeof store.projects
    vi.spyOn(store, 'createChat').mockResolvedValue({ chat_id: 'reopen' } as ChatInfo)
    let finish!: (value: ImageUploadResult) => void
    vi.spyOn(store, 'uploadImagesUnstaged')
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce(imageResult({ refs: ['b'] }))
    const wrapper = mount(HomeIntake)
    for (const name of ['a.heic', 'b.png']) {
      const file = new File(['x'], name, { type: name.endsWith('.png') ? 'image/png' : '' })
      await wrapper.get('form').trigger('drop', { dataTransfer: { items: [], files: [file] } })
    }
    await vi.waitFor(() => expect(finish).toBeDefined())
    wrapper.unmount()
    const reopened = mount(HomeIntake)
    const field = reopened.get<HTMLTextAreaElement>('#home-intake-prompt')
    expect(field.element.value.trim()).toBe('[Image 1] [Image 2]')
    await field.setValue('Check [Image 2] after today')
    field.element.setSelectionRange(22, 27, 'backward')
    finish(imageResult({ files: [{ name: 'a.heic', ref: PDF_REF }] }))
    await vi.waitFor(() => expect(reopened.find('.image-review').exists()).toBe(true))
    expect(field.element.value).toBe('Check [Image 2] after today')
    expect(field.element.value.slice(field.element.selectionStart, field.element.selectionEnd)).toBe('today')
    expect(field.element.selectionDirection).toBe('backward')
    reopened.unmount()
  })

  it('joins the current upload on Send and omits an image removed during upload', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    store.projects = [{ project_id: 'general', workspace: 'personal' }] as typeof store.projects
    const create = vi.spyOn(store, 'createChat').mockResolvedValue({ chat_id: 'in-flight' } as ChatInfo)
    let finish!: (value: ImageUploadResult) => void
    const upload = vi.spyOn(store, 'uploadImagesUnstaged')
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce(imageResult({ refs: ['second.png'] }))
    const send = vi.spyOn(store, 'sendMessage').mockReturnValue(true)
    vi.spyOn(store, 'switchChat').mockResolvedValue(undefined)
    const wrapper = mount(HomeIntake)
    const prompt = wrapper.get<HTMLTextAreaElement>('#home-intake-prompt')
    await prompt.setValue('See here')
    prompt.element.setSelectionRange(4, 4)
    const files = ['first', 'second'].map(content => new File([content], 'same.png', { type: 'image/png' }))
    await wrapper.get('form').trigger('drop', { dataTransfer: { items: [], files } })
    await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1))
    upload.mock.calls[0][2]?.(42, 100)
    await flushPromises()
    const chips = wrapper.findAll('.home-intake-attachment')
    expect(chips).toHaveLength(2)
    expect(chips[0].get('progress').attributes('value')).toBe('42')
    expect(chips[0].get('progress').attributes('aria-label')).toBe('Loading Image 1…')
    expect(chips[1].get('.image-ref-chip').text()).toBe('Image 2')
    expect(chips[1].find('progress').exists()).toBe(false)
    expect(prompt.element.value).toBe('See [Image 1] [Image 2] here')
    await wrapper.get('[aria-label="Remove image 1"]').trigger('click')
    expect(wrapper.find('progress').exists()).toBe(false)
    expect(prompt.element.value).toBe('See [Image 1] here')
    await wrapper.get('form').trigger('submit')
    expect(send).not.toHaveBeenCalled()
    finish(imageResult({ refs: ['first.png'] }))
    await flushPromises()
    expect(create).toHaveBeenCalledTimes(1)
    expect(upload).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenCalledWith('in-flight', 'See [Image 1] here')
    expect(store.pendingImagesFor('in-flight')).toEqual(['second.png'])
    wrapper.unmount()
  })

  it.each([
    { variant: 'home', names: ['a.png', 'b.png'] },
    { variant: 'quick', names: ['a.png', 'b.png', 'report.pdf'] },
    { variant: 'home', names: ['a.png', 'b.png', 'report.pdf'] },
    { variant: 'quick', names: ['a.png', 'b.png'] },
  ] as const)('offers one cancellation for a pending $variant Finder drop: $names', async ({ variant, names }) => {
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    store.projects = [{ project_id: 'general', workspace: 'personal' }] as typeof store.projects
    vi.spyOn(store, 'createChat').mockResolvedValue({ chat_id: 'cancel' } as ChatInfo)
    vi.spyOn(store, 'uploadImagesUnstaged').mockResolvedValue(imageResult({ refs: ['later'] }))
    let release!: () => void
    importDrop.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve })
      return { imageRefs: ['a', 'b'], imageSourceIndices: [0, 1], files: [], notices: [], failures: [] }
    })
    const wrapper = mount(HomeIntake, { props: { variant } })
    window.dispatchEvent(new CustomEvent('ciao:native-file-drop', { detail: { grantId: 'grant', names } }))
    await vi.waitFor(() => expect(wrapper.findAll('.finder-drop progress')).toHaveLength(names.length))
    const group = wrapper.get('.finder-drop')
    expect(group.findAll('button')).toHaveLength(1)
    expect(group.get('button').attributes('aria-label')).toBe(`Remove Finder drop: Image 1, Image 2${names.length === 3 ? ', report.pdf' : ''}`)
    await wrapper.get('form').trigger('drop', { dataTransfer: { items: [], files: [new File(['x'], 'later.png', { type: 'image/png' })] } })
    const prompt = wrapper.get<HTMLTextAreaElement>('#home-intake-prompt')
    expect(prompt.element.value.trim()).toBe('[Image 1] [Image 2] [Image 3]')
    await group.get('button').trigger('click')
    expect(prompt.element.value.trim()).toBe('[Image 1]')
    release()
    await vi.waitFor(() => expect(wrapper.get('.composer-upload-ready').text()).toBe('Image 1: Completed'))
    expect(wrapper.findAll('.image-preview')).toHaveLength(1)
    expect(wrapper.find('.finder-drop').exists()).toBe(false)
    wrapper.unmount()
  })

  it('sends Home text and attachments only to its own chat when search creation is pending', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    store.projects = [{ project_id: 'general', name: 'General', workspace: 'personal', order: 0 }] as typeof store.projects
    let finish!: (value: unknown) => void
    const post = vi.spyOn(api, 'post').mockImplementation((url: string) => {
      if (url === '/api/projects/general/chats') {
        if (!finish) return new Promise(resolve => { finish = resolve }) as never
        return Promise.resolve({ chat_id: 'home', project_id: 'general', title: 'New Chat' }) as never
      }
      return Promise.resolve({}) as never
    })
    store.registerWorkspaceSwitchGuard(async () => false)
    const upload = vi.spyOn(store, 'uploadImagesUnstaged').mockResolvedValue(imageResult({ refs: ['image'] }))
    const send = vi.spyOn(store, 'sendMessage').mockReturnValue(true)
    const search = store.createChat('general', 'Find saved chats', 'search draft', undefined, { requireNew: true, shouldOpen: () => false })
    const wrapper = mount(HomeIntake)
    const shot = new File(['image'], 'shot.png', { type: 'image/png' })
    await wrapper.get('form').trigger('drop', { dataTransfer: { items: [], files: [shot] } })
    await wrapper.get('#home-intake-prompt').setValue('Home message')
    await wrapper.get('form').trigger('submit')
    expect(send).not.toHaveBeenCalled()
    finish({ chat_id: 'search', project_id: 'general', title: 'Find saved chats' })
    await search
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith('home', 'Home message'))
    expect(upload).toHaveBeenCalledWith('home', [shot], expect.any(Function))
    expect(readChatDraft('search')).toBe('search draft')
    expect(post.mock.calls.filter(([url]) => url === '/api/projects/general/chats')).toHaveLength(2)
    wrapper.unmount()
  })

  it('opens the new chat with unsent text when a staged image does not land', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    store.projects = [{ project_id: 'general', workspace: 'personal', order: 0 }] as typeof store.projects
    vi.spyOn(api, 'post').mockResolvedValue({ chat_id: 'attachment-recovery', project_id: 'general' })
    vi.spyOn(store, 'uploadImagesUnstaged').mockResolvedValue(imageResult())
    const send = vi.spyOn(store, 'sendMessage').mockReturnValue(true)
    const switchChat = vi.spyOn(store, 'switchChat').mockImplementation(async chatId => {
      expect(readChatDraft(chatId)).toBe('Read this screenshot')
    })
    const wrapper = mount(HomeIntake)
    const shot = new File(['image'], 'shot.png', { type: 'image/png' })
    await wrapper.get('form').trigger('drop', { dataTransfer: { items: [], files: [shot] } })
    await wrapper.get('#home-intake-prompt').setValue('Read this screenshot')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(send).not.toHaveBeenCalled()
    expect(switchChat).toHaveBeenCalledWith('attachment-recovery', expect.objectContaining({ skipHistory: true }))
    expect(readChatDraft('attachment-recovery')).toBe('Read this screenshot')
    wrapper.unmount()
  })

  it('names an image the engine refused and keeps the first message unsent', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    store.projects = [{ project_id: 'general', workspace: 'personal', order: 0 }] as typeof store.projects
    vi.spyOn(api, 'post').mockResolvedValue({ chat_id: 'refused-image', project_id: 'general' })
    vi.spyOn(store, 'uploadImagesUnstaged')
      .mockResolvedValueOnce(imageResult({ refs: ['web_ok.png'] }))
      .mockResolvedValueOnce(imageResult({ failures: [{ filename: 'huge.png', error: 'file too large' }] }))
    const toast = vi.spyOn(store, 'pushErrorToast')
    const send = vi.spyOn(store, 'sendMessage').mockReturnValue(true)
    vi.spyOn(store, 'switchChat').mockResolvedValue(undefined as never)
    const wrapper = mount(HomeIntake)
    const ok = new File(['a'], 'ok.png', { type: 'image/png' })
    const huge = new File(['b'], 'huge.png', { type: 'image/png' })
    await wrapper.get('#home-intake-prompt').setValue('Compare')
    await wrapper.get('form').trigger('drop', { dataTransfer: { items: [], files: [ok, huge] } })
    expect(wrapper.get<HTMLTextAreaElement>('#home-intake-prompt').element.value.trim()).toBe('Compare [Image 1] [Image 2]')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(send).not.toHaveBeenCalled()
    expect(readChatDraft('refused-image')).toBe('Compare [Image 1]')
    expect(toast.mock.calls[0][1]).toContain('huge.png')
    expect(toast.mock.calls.map(([title]) => title)).toEqual(['Attachment failed', 'First message not sent'])
    // The unsent first message reports an input the engine refused, so it does
    // not offer the "Fix this error" chat either.
    expect(toast.mock.calls.every(([, , options]) => options?.noFix === true)).toBe(true)
    wrapper.unmount()
  })

  it('drops the fix action from a refused document and the unsent first message', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    store.projects = [{ project_id: 'general', workspace: 'personal', order: 0 }] as typeof store.projects
    vi.spyOn(api, 'post').mockResolvedValue({ chat_id: 'refused-document', project_id: 'general' })
    class FakeXhr {
      status = 0
      responseText = ''
      upload = { onprogress: null as null | ((event: unknown) => void) }
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      onabort: (() => void) | null = null
      open(): void {}
      send(): void {
        this.status = 200
        this.responseText = JSON.stringify({ file_refs: [], errors: [{ filename: 'brief.pdf', error: 'File too large.' }] })
        queueMicrotask(() => this.onload?.())
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeXhr)
    const toast = vi.spyOn(store, 'pushErrorToast')
    const send = vi.spyOn(store, 'sendMessage').mockReturnValue(true)
    vi.spyOn(store, 'switchChat').mockResolvedValue(undefined as never)
    const wrapper = mount(HomeIntake)
    const doc = new File(['x'], 'brief.pdf', { type: 'application/pdf' })
    await wrapper.get('form').trigger('drop', { dataTransfer: { items: [], files: [doc] } })
    await wrapper.get('#home-intake-prompt').setValue('Summarise this')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(send).not.toHaveBeenCalled()
    expect(readChatDraft('refused-document')).toBe('Summarise this')
    // A named file the engine refused, and the first message it left unsent,
    // are input limits: neither toast opens a fix chat.
    expect(toast.mock.calls.map(([title, , options]) => [title, options?.noFix ?? false])).toEqual([
      ['Attachment failed', true],
      ['First message not sent', true],
    ])
    vi.unstubAllGlobals()
    wrapper.unmount()
  })

  it('asks for a project only when the chip has none to name', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'mem', name: 'Memory', workspace: 'personal', kind: 'memory', order: 0 },
    ] as unknown as typeof store.projects
    store.activeWorkspace = 'personal'
    openPicker.mockResolvedValue(null)
    const create = vi.spyOn(store, 'newChatInProject')

    const wrapper = mount(HomeIntake)
    await wrapper.get<HTMLTextAreaElement>('#home-intake-prompt').setValue('Where does this go')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(openPicker).toHaveBeenCalledWith({ workspace: 'personal', projectId: undefined })
    expect(create).not.toHaveBeenCalled()
    expect(wrapper.get<HTMLTextAreaElement>('#home-intake-prompt').element.value).toBe('Where does this go')
    wrapper.unmount()
  })
})

describe('HomeIntake quick variant', () => {

  beforeEach(() => {
    applyKeyboardSettings({ keyboard_shortcuts: {}, keyboard_send_mode: 'modifier' })
    setActivePinia(createPinia())
    openPicker.mockReset()
    shared.read.mockReset()
    shared.remove.mockReset().mockResolvedValue(undefined)
    readPaths.mockReset()
    vi.restoreAllMocks()
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:home-preview')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    window.history.replaceState({}, '', '/')
  })

  function deferred<T = void>() {
    let resolve!: (value: T) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
  }

  function fakeXhr(status: number, body: unknown) {
    const urls: string[] = []
    class FakeXhr {
      status = 0
      responseText = ''
      upload = { onprogress: null as null | ((event: unknown) => void) }
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      onabort: (() => void) | null = null
      open(_method: string, url: string): void { urls.push(url) }
      send(): void {
        this.status = status
        this.responseText = JSON.stringify(body)
        queueMicrotask(() => this.onload?.())
      }
    }
    return { FakeXhr, urls }
  }

  function setup(projects: unknown[] = [
    { project_id: 'general', name: 'General', workspace: 'personal', order: 0 },
    { project_id: 'other', name: 'Other', workspace: 'personal', order: 1 },
  ]) {
    const store = useProjectStore()
    store.projects = projects as typeof store.projects
    store.activeWorkspace = 'personal'
    const spies = {
      createChat: vi.spyOn(store, 'createChat').mockResolvedValue({ chat_id: 'new-chat' } as ChatInfo),
      submitPrompt: vi.spyOn(store, 'submitPrompt').mockResolvedValue(undefined),
      uploadImagesUnstaged: vi.spyOn(store, 'uploadImagesUnstaged').mockResolvedValue(imageResult()),
      discardEmptyChat: vi.spyOn(store, 'discardEmptyChat').mockResolvedValue(undefined),
      addPendingImageRefs: vi.spyOn(store, 'addPendingImageRefs'),
      addPendingFiles: vi.spyOn(store, 'addPendingFiles'),
      pushErrorToast: vi.spyOn(store, 'pushErrorToast'),
      stageImageUpload: vi.spyOn(store, 'stageImageUpload'),
      newChatInProject: vi.spyOn(store, 'newChatInProject'),
      sendMessage: vi.spyOn(store, 'sendMessage'),
      switchChat: vi.spyOn(store, 'switchChat'),
    }
    const wrapper = mount(HomeIntake, { props: { variant: 'quick' } })
    const prompt = () => wrapper.get<HTMLTextAreaElement>('#home-intake-prompt')
    const send = async () => {
      await wrapper.get('form').trigger('submit')
      await flushPromises()
      // The quick send code is a dynamic import.
      await vi.dynamicImportSettled()
      await flushPromises()
    }
    const drop = async (...files: File[]) => {
      await wrapper.get('form').trigger('drop', { dataTransfer: { items: [], files } })
      await flushPromises()
    }
    const alertText = () => wrapper.find('[role="alert"]').exists() ? wrapper.get('[role="alert"]').text() : ''
    const vm = wrapper.vm as unknown as {
      focus(): void; discardFailedSend(): void; escapeTaken: boolean; layerOpen: boolean; sending: boolean
    }
    return { store, wrapper, prompt, send, drop, alertText, vm, ...spies }
  }

  async function refused(ctx: ReturnType<typeof setup>, text = 'Draft the launch note') {
    ctx.submitPrompt.mockRejectedValueOnce(new Error('busy'))
    await ctx.prompt().setValue(text)
    await ctx.send()
  }

  it('neither variant carries the quick panel header: the page owns it', () => {
    const ctx = setup()
    expect(ctx.wrapper.find('.quick-entry-header').exists()).toBe(false)
    expect(ctx.wrapper.findComponent({ name: 'Wordmark' }).exists()).toBe(false)
    expect(ctx.wrapper.findComponent({ name: 'CiaoMark' }).exists()).toBe(false)
    ctx.wrapper.unmount()

    const home = mount(HomeIntake)
    expect(home.find('.quick-entry-header').exists()).toBe(false)
    expect(home.findComponent({ name: 'Wordmark' }).exists()).toBe(false)
    expect(home.findComponent({ name: 'CiaoMark' }).exists()).toBe(false)
    home.unmount()
  })

  it('quick variant emits sending, then created only after the first message was accepted', async () => {
    const ctx = setup()
    const accepted = deferred()
    ctx.submitPrompt.mockReturnValueOnce(accepted.promise)
    await ctx.prompt().setValue('Draft the launch note')
    await ctx.send()
    expect(ctx.wrapper.emitted('sending')).toHaveLength(1)
    expect(ctx.wrapper.emitted('created')).toBeUndefined()
    accepted.resolve()
    await flushPromises()
    expect(ctx.wrapper.emitted('created')).toEqual([['new-chat']])
    expect(ctx.createChat).toHaveBeenCalledWith('general', undefined, undefined, undefined, { deferOpen: true })
    expect(ctx.submitPrompt).toHaveBeenCalledWith('new-chat', 'Draft the launch note', { imageRefs: [], files: [] })
    expect(ctx.newChatInProject).not.toHaveBeenCalled()
    expect(ctx.sendMessage).not.toHaveBeenCalled()
    expect(ctx.switchChat).not.toHaveBeenCalled()
    expect(ctx.prompt().element.value).toBe('')
    ctx.wrapper.unmount()
  })

  it('quick variant keeps Send disabled without text, with or without staged files', async () => {
    const ctx = setup()
    const button = () => ctx.wrapper.get('button[type="submit"]')
    expect(button().attributes('disabled')).toBeDefined()
    expect(button().attributes('aria-label')).toBe('Send')
    expect(button().attributes('title')).toBe('Type a message to send')
    await ctx.prompt().trigger('keydown', { key: 'Enter', ctrlKey: true })
    await ctx.send()
    expect(ctx.createChat).not.toHaveBeenCalled()
    expect(ctx.wrapper.emitted('sending')).toBeUndefined()

    await ctx.drop(new File(['x'], 'brief.pdf', { type: 'application/pdf' }))
    await vi.waitFor(() => expect(ctx.wrapper.find('.file-chip-name').exists()).toBe(true))
    expect(button().attributes('disabled')).toBeDefined()
    expect(button().attributes('aria-label')).toBe('Send')
    expect(ctx.wrapper.get('#home-intake-quick-hint').text()).toBe('Add a message to send the attachments.')
    expect(button().attributes('aria-describedby')).toBe('home-intake-quick-hint')
    await ctx.send()
    expect(ctx.createChat).toHaveBeenCalledTimes(1)
    expect(ctx.submitPrompt).not.toHaveBeenCalled()

    await ctx.prompt().setValue('Summarise this')
    expect(button().attributes('disabled')).toBeUndefined()
    expect(ctx.wrapper.find('#home-intake-quick-hint').exists()).toBe(false)
    ctx.wrapper.unmount()
  })

  it('quick variant keeps the text and attachments and reports sendFailed when the engine refuses', async () => {
    const ctx = setup()
    ctx.uploadImagesUnstaged.mockResolvedValueOnce(imageResult({ refs: ['img_1'] }))
    await ctx.drop(new File(['y'], 'shot.png', { type: 'image/png' }))
    await refused(ctx)
    expect(ctx.wrapper.emitted('sendFailed')).toHaveLength(1)
    expect(ctx.wrapper.emitted('created')).toBeUndefined()
    expect(ctx.alertText()).toContain('Message not sent')
    expect(ctx.prompt().element.value).toBe('Draft the launch note')
    expect(ctx.wrapper.findAll('.home-intake-attachment')).toHaveLength(1)
    expect(readChatDraft('new-chat')).toBe('')
    ctx.wrapper.unmount()
  })

  it('quick variant retries into the same chat', async () => {
    const ctx = setup()
    await refused(ctx)
    await ctx.send()
    expect(ctx.createChat).toHaveBeenCalledTimes(1)
    expect(ctx.submitPrompt).toHaveBeenCalledTimes(2)
    expect(ctx.submitPrompt).toHaveBeenLastCalledWith('new-chat', 'Draft the launch note', { imageRefs: [], files: [] })
    expect(ctx.wrapper.emitted('created')).toEqual([['new-chat']])
    expect(ctx.discardEmptyChat).not.toHaveBeenCalled()
    ctx.wrapper.unmount()
  })

  it('quick variant deletes the abandoned chat when the project changes before a retry', async () => {
    const ctx = setup()
    await refused(ctx)
    openPicker.mockResolvedValue('other')
    await ctx.wrapper.get('.home-intake-project').trigger('click')
    await flushPromises()
    ctx.createChat.mockResolvedValueOnce({ chat_id: 'other-chat' } as ChatInfo)
    await ctx.send()
    expect(ctx.discardEmptyChat).toHaveBeenCalledTimes(1)
    expect(ctx.discardEmptyChat).toHaveBeenCalledWith('new-chat')
    expect(ctx.createChat).toHaveBeenCalledTimes(2)
    expect(ctx.createChat).toHaveBeenLastCalledWith('other', undefined, undefined, undefined, { deferOpen: true })
    expect(ctx.wrapper.emitted('created')).toEqual([['other-chat']])
    ctx.wrapper.unmount()
  })

  it('quick variant deletes the failed chat when the failed send is discarded', async () => {
    const ctx = setup()
    ctx.uploadImagesUnstaged.mockResolvedValueOnce(imageResult({
      files: [{ ref: PDF_REF, name: 'IMG.heic' }], notices: [{ filename: 'IMG.heic', message: 'Kept as a file.' }],
    }))
    await ctx.drop(new File(['h'], 'IMG.heic', { type: 'image/heic' }))
    await refused(ctx)
    expect(ctx.wrapper.find('.home-intake-quick-notice').exists()).toBe(true)
    ctx.vm.discardFailedSend()
    await flushPromises()
    expect(ctx.discardEmptyChat).toHaveBeenCalledTimes(1)
    expect(ctx.discardEmptyChat).toHaveBeenCalledWith('new-chat')
    expect(ctx.wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(ctx.wrapper.find('.home-intake-quick-notice').exists()).toBe(false)
    ctx.wrapper.unmount()

    setActivePinia(createPinia())
    const cleared = setup()
    await refused(cleared)
    await cleared.prompt().setValue('')
    await flushPromises()
    expect(cleared.discardEmptyChat).toHaveBeenCalledTimes(1)
    expect(cleared.discardEmptyChat).toHaveBeenCalledWith('new-chat')
    cleared.wrapper.unmount()
  })

  it('quick variant keeps the failed chat across a hide', async () => {
    const ctx = setup()
    await refused(ctx)
    ctx.vm.focus()
    window.dispatchEvent(new Event('blur'))
    await flushPromises()
    expect(ctx.discardEmptyChat).not.toHaveBeenCalled()
    await ctx.send()
    expect(ctx.createChat).toHaveBeenCalledTimes(1)
    expect(ctx.submitPrompt).toHaveBeenLastCalledWith('new-chat', 'Draft the launch note', { imageRefs: [], files: [] })
    ctx.wrapper.unmount()
  })

  it.each([
    ['a missing chat', { status: 404 }],
    ['an archived chat', { status: 409, payload: { archived: true } }],
  ])('quick variant starts a fresh chat once when the retry chat is gone (%s)', async (_label, gone) => {
    const ctx = setup()
    ctx.createChat
      .mockResolvedValueOnce({ chat_id: 'new-chat' } as ChatInfo)
      .mockResolvedValueOnce({ chat_id: 'fresh-chat' } as ChatInfo)
    await refused(ctx)
    ctx.submitPrompt.mockImplementation(async chatId => { if (chatId === 'new-chat') throw gone })
    await ctx.send()
    expect(ctx.createChat).toHaveBeenCalledTimes(2)
    expect(ctx.wrapper.emitted('created')).toEqual([['fresh-chat']])
    expect(ctx.wrapper.emitted('sending')).toHaveLength(2)
    expect(ctx.wrapper.emitted('sendFailed')).toHaveLength(1)
    ctx.wrapper.unmount()
  })

  it('quick variant starts a fresh chat only once when that one fails too', async () => {
    const ctx = setup()
    ctx.createChat
      .mockResolvedValueOnce({ chat_id: 'new-chat' } as ChatInfo)
      .mockResolvedValueOnce({ chat_id: 'fresh-chat' } as ChatInfo)
    await refused(ctx)
    ctx.submitPrompt.mockRejectedValue({ status: 404 })
    await ctx.send()
    expect(ctx.alertText()).toContain('Message not sent')
    expect(ctx.createChat).toHaveBeenCalledTimes(2)
    expect(ctx.wrapper.emitted('created')).toBeUndefined()
    ctx.wrapper.unmount()
  })

  it('quick variant uploads only what has not uploaded yet on a retry', async () => {
    const ctx = setup()
    const first = new File(['a'], 'a.png', { type: 'image/png' })
    const second = new File(['b'], 'b.png', { type: 'image/png' })
    ctx.uploadImagesUnstaged
      .mockResolvedValueOnce(imageResult({ refs: ['img_1'] }))
      .mockResolvedValueOnce(imageResult({ failures: [{ filename: 'b.png', error: 'too large' }] }))
    await ctx.drop(first, second)
    await vi.waitFor(() => expect(ctx.alertText()).toContain('Could not attach b.png'))
    expect(ctx.wrapper.findAll('.composer-upload-ready')).toHaveLength(1)
    expect(ctx.wrapper.get('.composer-upload-ready').text()).toContain('Image 1: Completed')
    await ctx.prompt().setValue('Compare these')
    expect(ctx.submitPrompt).not.toHaveBeenCalled()

    ctx.uploadImagesUnstaged.mockResolvedValueOnce(imageResult({ refs: ['img_2'] }))
    await ctx.send()
    expect(ctx.uploadImagesUnstaged).toHaveBeenCalledTimes(3)
    expect(ctx.uploadImagesUnstaged).toHaveBeenLastCalledWith('new-chat', [second], expect.any(Function))
    expect(ctx.submitPrompt).toHaveBeenCalledWith('new-chat', 'Compare these', { imageRefs: ['img_1', 'img_2'], files: [] })
    expect(ctx.wrapper.emitted('created')).toEqual([['new-chat']])
    ctx.wrapper.unmount()
  })

  it.each([
    { names: ['a.heic', 'b.png'], indices: [1], expected: 'A:; B: [Image 1]; C: [Image 2]', refs: ['b', 'later'] },
    { names: ['same.heic', 'info.pdf', 'same.heic'], indices: [2], expected: 'A:; B: [Image 1]; C: [Image 2]', refs: ['b', 'later'] },
    { names: ['same.heic', 'same.heic'], indices: [0], expected: 'A: [Image 1]; B:; C: [Image 2]', refs: ['b', 'later'] },
  ])('holds edits to Finder selection $names for review before sending source positions $indices', async ({ names, indices, expected, refs }) => {
    const ctx = setup()
    const file = { ref: PDF_REF, name: names[0] }
    const pending = deferred()
    importDrop.mockImplementationOnce(async () => {
      await pending.promise
      return { imageRefs: ['b'], imageSourceIndices: indices, files: [file], notices: [{ filename: file.name, message: 'File' }], failures: [] }
    })
    window.dispatchEvent(new CustomEvent('ciao:native-file-drop', { detail: { grantId: 'grant', names } }))
    await vi.waitFor(() => expect(ctx.wrapper.findAll('.finder-drop .image-preview')).toHaveLength(2))
    ctx.uploadImagesUnstaged.mockResolvedValueOnce(imageResult({ refs: ['later'] }))
    await ctx.drop(new File(['x'], 'later.png', { type: 'image/png' }))
    // Manually reference the surviving image; the missing token was deleted by the user.
    const edited = indices[0] === 0 ? 'A: [Image 1]; B:; C: [Image 3]' : 'A:; B: [Image 2]; C: [Image 3]'
    await ctx.prompt().setValue(edited)
    const el = ctx.prompt().element
    el.setSelectionRange(el.value.indexOf('C:'), el.value.indexOf('C:') + 2, 'backward')
    pending.resolve()
    await vi.waitFor(() => expect(ctx.wrapper.find('.image-review').exists()).toBe(true))
    expect(el.value).toBe(edited)
    expect(el.value.slice(el.selectionStart, el.selectionEnd)).toBe('C:')
    expect(el.selectionDirection).toBe('backward')
    await ctx.send()
    expect(ctx.submitPrompt).not.toHaveBeenCalled()
    await ctx.prompt().setValue(expected)
    await ctx.wrapper.get('.image-review button').trigger('click')
    await ctx.send()
    expect(ctx.submitPrompt).toHaveBeenCalledWith('new-chat', expected, { imageRefs: refs, files: [file] })
    ctx.wrapper.unmount()
  })

  it.each([0, 2])('compacts untouched Finder reservations and keeps the selection on survivor %i', async source => {
    const ctx = setup()
    const pending = deferred()
    importDrop.mockImplementationOnce(async () => {
      await pending.promise
      return { imageRefs: ['kept'], imageSourceIndices: [source], files: [], notices: [], failures: [] }
    })
    window.dispatchEvent(new CustomEvent('ciao:native-file-drop', {
      detail: { grantId: 'mapped', names: ['same.heic', 'info.pdf', 'same.heic'] },
    }))
    const el = ctx.prompt().element
    await vi.waitFor(() => expect(el.value).toBe('[Image 1] [Image 2] '))
    const start = source === 0 ? 0 : 10
    el.setSelectionRange(start, start + 9, 'backward')
    pending.resolve()
    await vi.waitFor(() => expect(el.value).toBe('[Image 1] '))
    expect(el.value.slice(el.selectionStart, el.selectionEnd)).toBe('[Image 1]')
    expect(el.selectionDirection).toBe('backward')
    await ctx.send()
    expect(ctx.submitPrompt).toHaveBeenCalledWith('new-chat', '[Image 1]', { imageRefs: ['kept'], files: [] })
    ctx.wrapper.unmount()
  })

  it.each(['home', 'quick'] as const)('requires explicit review in %s when Send is waiting on an ambiguous grant', async variant => {
    importDrop.mockClear()
    const ctx = setup()
    await ctx.wrapper.setProps({ variant })
    ctx.sendMessage.mockReturnValue(true)
    ctx.switchChat.mockResolvedValue(undefined)
    const pending = deferred()
    importDrop.mockImplementationOnce(async () => {
      await pending.promise
      return { imageRefs: ['b'], files: [{ name: 'same.heic', ref: PDF_REF }], notices: [], failures: [] }
    })
    window.dispatchEvent(new CustomEvent('ciao:native-file-drop', {
      detail: { grantId: 'legacy', names: ['same.heic', 'same.heic'] },
    }))
    const text = 'Compare [Image 1] with [Image 2]'
    await ctx.prompt().setValue(text)
    await ctx.wrapper.get('form').trigger('submit')
    pending.resolve()
    await vi.waitFor(() => expect(ctx.wrapper.find('.image-review button').exists()).toBe(true))
    await ctx.send()
    expect(ctx.prompt().element.value).toBe(text)
    expect(ctx.submitPrompt).not.toHaveBeenCalled()
    expect(ctx.sendMessage).not.toHaveBeenCalled()
    await ctx.prompt().setValue('Review [Image 1]')
    await ctx.wrapper.get('.image-review button').trigger('click')
    expect(ctx.submitPrompt).not.toHaveBeenCalled()
    expect(ctx.sendMessage).not.toHaveBeenCalled()
    await ctx.send()
    expect(variant === 'quick' ? ctx.submitPrompt : ctx.sendMessage).toHaveBeenCalledTimes(1)
    expect(importDrop).toHaveBeenCalledTimes(1)
    ctx.wrapper.unmount()
  })

  it('keeps literal references during a HEIC fallback and holds Quick Entry for review', async () => {
    const ctx = setup()
    const text = 'Explain the literal [Image 1] syntax and [Image 1]'
    await ctx.prompt().setValue(text)
    ctx.uploadImagesUnstaged.mockResolvedValueOnce(imageResult({ files: [{ ref: PDF_REF, name: 'a.heic' }] }))
    await ctx.drop(new File(['x'], 'a.heic'))
    await ctx.send()
    expect(ctx.prompt().element.value).toBe(text)
    expect(ctx.submitPrompt).not.toHaveBeenCalled()
    expect(ctx.wrapper.find('.image-review').exists()).toBe(true)
    ctx.wrapper.unmount()
  })

  it('posts a file-only prompt when a retry converts the sole image token to a file', async () => {
    const ctx = setup()
    ctx.submitPrompt.mockRestore()
    const post = vi.spyOn(api, 'post').mockResolvedValue({ ok: true })
    ctx.uploadImagesUnstaged
      .mockRejectedValueOnce(new Error('interrupted'))
      .mockResolvedValueOnce(imageResult({ files: [{ ref: PDF_REF, name: 'IMG.heic' }] }))
    await ctx.drop(new File(['a'], 'IMG.heic'))
    await vi.waitFor(() => expect(ctx.alertText()).toContain('interrupted'))
    expect(ctx.prompt().element.value.trim()).toBe('[Image 1]')
    await ctx.send()
    expect(post).toHaveBeenCalledWith('/api/chats/new-chat/prompt', { prompt: `Attached files:\n- IMG.heic: \`ciao-drop:${PDF_REF}\`` })
    expect(ctx.wrapper.emitted('created')).toEqual([['new-chat']])
    ctx.wrapper.unmount()
  })

  it('renumbers the quick prompt if a retry keeps the first photo as a file', async () => {
    const ctx = setup()
    const file = { ref: PDF_REF, name: 'IMG.heic' }
    ctx.uploadImagesUnstaged
      .mockRejectedValueOnce(new Error('interrupted'))
      .mockResolvedValueOnce(imageResult({ refs: ['second'] }))
      .mockResolvedValueOnce(imageResult({ files: [file] }))
    await ctx.prompt().setValue('See')
    await ctx.drop(new File(['a'], 'IMG.heic'), new File(['b'], 'b.png', { type: 'image/png' }))
    await vi.waitFor(() => expect(ctx.alertText()).toContain('interrupted'))
    expect(ctx.prompt().element.value.trim()).toBe('See [Image 1] [Image 2]')
    await ctx.send()
    expect(ctx.submitPrompt).toHaveBeenCalledWith('new-chat', 'See [Image 1]', { imageRefs: ['second'], files: [file] })
    ctx.wrapper.unmount()
  })

  it('quick variant shows an upload notice', async () => {
    const ctx = setup()
    const heicFile = { ref: PDF_REF, name: 'IMG.heic' }
    ctx.uploadImagesUnstaged.mockResolvedValueOnce(imageResult({
      files: [heicFile], notices: [{ filename: 'IMG.heic', message: 'Kept as a file.' }],
    }))
    const accepted = deferred()
    ctx.submitPrompt.mockReturnValueOnce(accepted.promise)
    await ctx.drop(new File(['h'], 'IMG.heic', { type: 'image/heic' }))
    await ctx.prompt().setValue('What is this')
    await ctx.send()
    expect(ctx.wrapper.get('[role="status"].home-intake-quick-notice').text()).toBe('IMG.heic attached as a file: Kept as a file.')
    accepted.resolve()
    await flushPromises()
    expect(ctx.wrapper.emitted('created')).toEqual([['new-chat']])
    expect(ctx.wrapper.find('.home-intake-quick-notice').exists()).toBe(false)
    ctx.wrapper.unmount()
  })

  it('quick variant treats a 401 upload as sign-in required', async () => {
    const { FakeXhr } = fakeXhr(401, { error: 'unauthorized' })
    vi.stubGlobal('XMLHttpRequest', FakeXhr)
    const signIn = vi.fn()
    window.addEventListener('ciao:quick-sign-in-required', signIn)
    try {
      const ctx = setup()
      await ctx.drop(new File(['x'], 'brief.pdf', { type: 'application/pdf' }))
      await ctx.prompt().setValue('Summarise this')
      await ctx.send()
      expect(signIn).toHaveBeenCalledTimes(1)
      expect(ctx.wrapper.emitted('sendFailed')).toHaveLength(1)
      expect(ctx.alertText()).toBe('Sign in to Ciaobot to send.')
      expect(ctx.submitPrompt).not.toHaveBeenCalled()
      ctx.wrapper.unmount()
    } finally {
      window.removeEventListener('ciao:quick-sign-in-required', signIn)
      vi.unstubAllGlobals()
    }
  })

  it('quick variant ends every started send with exactly one sendFailed or created', async () => {
    const rows: [string, (ctx: ReturnType<typeof setup>) => void, 'sendFailed' | 'created'][] = [
      ['createChat rejects', ctx => { ctx.createChat.mockRejectedValue(new Error('offline')) }, 'sendFailed'],
      ['createChat resolves null', ctx => { ctx.createChat.mockResolvedValue(null as unknown as ChatInfo) }, 'sendFailed'],
      ['an upload failure', ctx => {
        ctx.uploadImagesUnstaged.mockResolvedValue(imageResult({ failures: [{ filename: 'shot.png', error: 'too large' }] }))
      }, 'sendFailed'],
      ['submitPrompt rejects', ctx => { ctx.submitPrompt.mockRejectedValue(new Error('busy')) }, 'sendFailed'],
      ['success', () => {}, 'created'],
    ]
    for (const [label, arrange, outcome] of rows) {
      setActivePinia(createPinia())
      const ctx = setup()
      arrange(ctx)
      if (outcome === 'created') ctx.uploadImagesUnstaged.mockResolvedValue(imageResult({ refs: ['img_1'] }))
      await ctx.drop(new File(['y'], 'shot.png', { type: 'image/png' }))
      await ctx.prompt().setValue('Send it')
      await ctx.send()
      expect(ctx.wrapper.emitted('sending'), label).toHaveLength(1)
      const failed = ctx.wrapper.emitted('sendFailed')?.length ?? 0
      const created = ctx.wrapper.emitted('created')?.length ?? 0
      expect(failed + created, label).toBe(1)
      expect(outcome === 'created' ? created : failed, label).toBe(1)
      ctx.wrapper.unmount()
    }
  })

  it('quick variant emits sendFailed from the outer catch only after sending', async () => {
    const ctx = setup([{ project_id: 'mem', name: 'Memory', workspace: 'personal', kind: 'memory', order: 0 }])
    openPicker.mockRejectedValue(new Error('picker failed'))
    await ctx.prompt().setValue('Where does this go')
    await ctx.send()
    expect(ctx.wrapper.emitted('sending')).toBeUndefined()
    expect(ctx.wrapper.emitted('sendFailed')).toBeUndefined()
    expect(ctx.alertText()).toContain('Could not start the chat')
    expect(ctx.pushErrorToast).not.toHaveBeenCalled()
    ctx.wrapper.unmount()
  })

  it('quick variant shows chat-creation failure inline, not as a toast', async () => {
    const ctx = setup()
    ctx.createChat.mockRejectedValue(new Error('offline'))
    await ctx.prompt().setValue('Draft the launch note')
    await ctx.send()
    expect(ctx.alertText()).toContain('Could not start the chat')
    expect(ctx.pushErrorToast).not.toHaveBeenCalled()
    expect(ctx.wrapper.emitted('sendFailed')).toHaveLength(1)
    expect(ctx.prompt().element.value).toBe('Draft the launch note')
    ctx.wrapper.unmount()
  })

  it('quick variant uploads without staging, one item per request, before delivering', async () => {
    const { FakeXhr, urls } = fakeXhr(200, { file_refs: [{ ref: PDF_REF, name: 'brief.pdf' }] })
    vi.stubGlobal('XMLHttpRequest', FakeXhr)
    try {
      const ctx = setup()
      ctx.uploadImagesUnstaged.mockResolvedValue(imageResult({ refs: ['img_1'] }))
      const doc = new File(['x'], 'brief.pdf', { type: 'application/pdf' })
      const shot = new File(['y'], 'shot.png', { type: 'image/png' })
      await ctx.drop(doc, shot)
      await vi.waitFor(() => expect(ctx.wrapper.find('.file-chip-name').exists()).toBe(true))
      await vi.waitFor(() => expect(ctx.uploadImagesUnstaged).toHaveBeenCalledTimes(1))
      expect(urls).toHaveLength(1)
      expect(ctx.submitPrompt).not.toHaveBeenCalled()
      await ctx.prompt().setValue('Summarise these')
      await ctx.send()
      expect(ctx.uploadImagesUnstaged).toHaveBeenCalledTimes(1)
      expect(ctx.uploadImagesUnstaged).toHaveBeenCalledWith('new-chat', [shot], expect.any(Function))
      expect(urls).toHaveLength(1)
      expect(urls[0]).toContain('/api/chats/new-chat/attachments')
      expect(ctx.uploadImagesUnstaged.mock.invocationCallOrder[0]).toBeLessThan(ctx.submitPrompt.mock.invocationCallOrder[0])
      expect(ctx.submitPrompt).toHaveBeenCalledWith('new-chat', 'Summarise these', {
        imageRefs: ['img_1'], files: [{ ref: PDF_REF, name: 'brief.pdf' }],
      })
      expect(ctx.addPendingImageRefs).not.toHaveBeenCalled()
      expect(ctx.addPendingFiles).not.toHaveBeenCalled()
      expect(ctx.stageImageUpload).not.toHaveBeenCalled()
      expect(ctx.wrapper.emitted('created')).toEqual([['new-chat']])
      ctx.wrapper.unmount()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('quick variant shows the attach button and marks the quick layout', async () => {
    const ctx = setup()
    expect(ctx.wrapper.findComponent(ComposerAttachButton).exists()).toBe(true)
    expect(ctx.wrapper.get('.home-intake').classes()).toContain('home-intake--quick')
    ctx.wrapper.unmount()
    const home = mount(HomeIntake)
    expect(home.findComponent(ComposerAttachButton).exists()).toBe(true)
    expect(home.get('.home-intake').classes()).not.toContain('home-intake--quick')
    home.unmount()
  })

  it('quick variant sends a file picked through Attach with the message and writes no ciao-* key', async () => {
    const { FakeXhr, urls } = fakeXhr(200, { file_refs: [{ ref: PDF_REF, name: 'brief.pdf' }] })
    vi.stubGlobal('XMLHttpRequest', FakeXhr)
    try {
      const ctx = setup()
      const setItem = vi.spyOn(Storage.prototype, 'setItem')
      const input = ctx.wrapper.get<HTMLInputElement>('input[type=file]')
      const picker = vi.spyOn(input.element, 'click').mockImplementation(() => {})
      await ctx.wrapper.get('button[aria-label="Attach files"]').trigger('click')
      expect(picker).toHaveBeenCalledTimes(1)
      Object.defineProperty(input.element, 'files', { configurable: true, value: [new File(['x'], 'brief.pdf', { type: 'application/pdf' })] })
      await input.trigger('change')
      await vi.waitFor(() => expect(ctx.wrapper.find('.file-chip-name').exists()).toBe(true))
      await ctx.prompt().setValue('Summarise this')
      await ctx.send()
      expect(urls).toHaveLength(1)
      expect(urls[0]).toContain('/api/chats/new-chat/attachments')
      expect(ctx.submitPrompt).toHaveBeenCalledWith('new-chat', 'Summarise this', {
        imageRefs: [], files: [{ ref: PDF_REF, name: 'brief.pdf' }],
      })
      expect(ctx.addPendingFiles).not.toHaveBeenCalled()
      expect(ctx.wrapper.emitted('created')).toEqual([['new-chat']])
      expect(setItem.mock.calls.map(([key]) => key).filter(key => key.startsWith('ciao-'))).toEqual([])
      ctx.wrapper.unmount()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('quick variant exposes escapeTaken while a picker is opening or a send is in flight', async () => {
    const ctx = setup()
    expect(ctx.vm.escapeTaken).toBe(false)
    expect(ctx.vm.layerOpen).toBe(false)
    await ctx.wrapper.get('[aria-label^="Model for the new chat"]').trigger('click')
    expect(ctx.vm.escapeTaken).toBe(true)
    expect(ctx.vm.layerOpen).toBe(true)
    await ctx.wrapper.get('[aria-label^="Model for the new chat"]').trigger('click')
    await flushPromises()
    expect(ctx.vm.layerOpen).toBe(false)

    const accepted = deferred()
    ctx.submitPrompt.mockReturnValueOnce(accepted.promise)
    await ctx.prompt().setValue('Draft the launch note')
    await ctx.send()
    expect(ctx.vm.escapeTaken).toBe(true)
    expect(ctx.vm.sending).toBe(true)
    accepted.resolve()
    await flushPromises()
    expect(ctx.vm.sending).toBe(false)
    ctx.wrapper.unmount()
  })
})
