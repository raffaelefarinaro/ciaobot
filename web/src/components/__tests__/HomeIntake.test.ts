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

function imageResult(over: Partial<ImageUploadResult> = {}): ImageUploadResult {
  return { refs: [], files: [], notices: [], failures: [], ...over }
}

const openPicker = vi.hoisted(() => vi.fn())
const shared = vi.hoisted(() => ({ read: vi.fn(), remove: vi.fn() }))
const readPaths = vi.hoisted(() => vi.fn())

vi.mock('../../lib/chatAttachments', async importOriginal => ({
  ...await importOriginal<typeof import('../../lib/chatAttachments')>(),
  readDesktopPaths: readPaths,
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
    expect(send).toHaveBeenCalledWith('home', expect.stringContaining('"/tmp/a.txt"'))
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
    expect(send).toHaveBeenCalledWith('new-chat', 'Turn the research notes into a decision brief')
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
    const trigger = wrapper.get('.home-intake-model-trigger')
    expect(trigger.text()).toBe('Claude Code · Opus 4.5')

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
    expect(trigger.text()).toBe('Claude Code · Sonnet')
    await trigger.trigger('click')
    await flushPromises()
    const back = options().find(option => option.textContent?.includes('Use workspace default'))!
    expect(back.textContent).toContain('Use workspace default (Claude Code · Opus 4.5)')
    back.click()
    await flushPromises()
    expect(trigger.text()).toBe('Claude Code · Opus 4.5')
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
    const trigger = wrapper.get('.home-intake-model-trigger')
    // The workspace default, named concretely: never "default".
    expect(trigger.text()).toBe('OpenCode · GPT-5.2')
    expect(wrapper.get('button[type="submit"]').attributes('aria-label')).toBe('New chat')

    await trigger.trigger('click')
    await vi.dynamicImportSettled()
    await flushPromises()
    const sonnet = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
      .find(option => option.dataset.model === 'sonnet')
    expect(sonnet).toBeTruthy()
    sonnet!.click()
    await flushPromises()
    expect(trigger.text()).toBe('Claude Code · Sonnet')

    await wrapper.get<HTMLTextAreaElement>('#home-intake-prompt').setValue('Plan the week')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(create).toHaveBeenCalledWith('general', undefined, { model: 'sonnet', provider: 'claude' })

    // A workspace switch drops the override: the other workspace has its
    // own default.
    store.activeWorkspace = 'work'
    await nextTick()
    expect(wrapper.get('.home-intake-model-trigger').text()).not.toContain('sonnet')
    wrapper.unmount()
  })

  it('stages dropped files and sends them with the first message of the new chat', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'general', name: 'General', workspace: 'personal', order: 0, vault_folder: 'Projects/General' },
    ] as unknown as typeof store.projects
    store.activeWorkspace = 'personal'
    vi.spyOn(api, 'post').mockResolvedValue({ chat_id: 'fresh', project_id: 'general' })
    const uploadImages = vi.spyOn(store, 'uploadImages').mockResolvedValue(imageResult({ refs: ['img_1'] }))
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
      expect(wrapper.get('.image-preview').attributes('title')).toBe('shot.png')
    })
    // Nothing is uploaded before the chat exists.
    expect(xhrUrls).toHaveLength(0)

    await wrapper.get<HTMLTextAreaElement>('#home-intake-prompt').setValue('Summarise these')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(uploadImages).toHaveBeenCalledWith('fresh', [shot], expect.any(Function))
    expect(xhrUrls[0]).toContain('/api/chats/fresh/attachments')
    expect(send).toHaveBeenCalledWith('fresh', 'Summarise these')
    expect(store.pendingFilesFor('fresh')).toEqual([{ ref: 'drop_' + 'a'.repeat(32), name: 'brief.pdf' }])
    expect(wrapper.findAll('.home-intake-attachment')).toHaveLength(0)
    vi.unstubAllGlobals()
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
    const upload = vi.spyOn(store, 'uploadImages').mockResolvedValue(imageResult({ refs: ['image'] }))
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
    vi.spyOn(store, 'uploadImages').mockResolvedValue(imageResult())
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
    vi.spyOn(store, 'uploadImages').mockResolvedValue(imageResult({
      refs: ['web_ok.png'],
      failures: [{ filename: 'huge.png', error: 'file too large' }],
    }))
    const toast = vi.spyOn(store, 'pushErrorToast')
    const send = vi.spyOn(store, 'sendMessage').mockReturnValue(true)
    vi.spyOn(store, 'switchChat').mockResolvedValue(undefined as never)
    const wrapper = mount(HomeIntake)
    const ok = new File(['a'], 'ok.png', { type: 'image/png' })
    const huge = new File(['b'], 'huge.png', { type: 'image/png' })
    await wrapper.get('form').trigger('drop', { dataTransfer: { items: [], files: [ok, huge] } })
    await wrapper.get('#home-intake-prompt').setValue('Compare these')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(send).not.toHaveBeenCalled()
    expect(readChatDraft('refused-image')).toBe('Compare these')
    // The store names the refused file itself; Home adds no vaguer duplicate.
    expect(toast.mock.calls.map(([title]) => title)).toEqual(['First message not sent'])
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
      ['Could not attach brief.pdf', true],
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
