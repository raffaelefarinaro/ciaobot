// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { config, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h, nextTick } from 'vue'
import { useAuthStore } from '../../stores/auth'

const mockApiGet = vi.fn()
const mockApiPost = vi.fn()
const native = vi.hoisted(() => ({
  hasNativeFolderPicker: vi.fn(() => false),
  pickNativeFolder: vi.fn<() => Promise<string | null>>(),
}))
vi.mock('../../lib/nativeFolder', () => native)
const mountedWrappers: VueWrapper[] = []

vi.mock('../../lib/api', () => ({
  api: {
    get: (path: string) => mockApiGet(path),
    post: (path: string, body?: unknown) => mockApiPost(path, body),
    patch: vi.fn(() => Promise.resolve({})),
    del: vi.fn(() => Promise.resolve({})),
  },
}))

vi.mock('../../lib/push', () => ({
  pushSupported: () => false,
  pushEnabled: () => false,
  enablePush: vi.fn(),
  disablePush: vi.fn(),
}))

const Stub = defineComponent({ render: () => h('div') })

function makeRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: Stub },
      { path: '/login', name: 'login', component: Stub },
    ],
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
  config.global.stubs = {
    Teleport: true,
  }
  mockApiGet.mockReset()
  mockApiPost.mockReset()
  native.hasNativeFolderPicker.mockReset()
  native.pickNativeFolder.mockReset()
})

afterEach(() => {
  // Unmount before dropping fake timers so every component's polling interval
  // and timeout is cleared; a mounted wrapper left behind leaks a timer into
  // the next test.
  while (mountedWrappers.length) {
    const wrapper = mountedWrappers.pop()!
    const instance = wrapper.vm as unknown as { $?: { isUnmounted?: boolean } }
    if (instance.$?.isUnmounted !== true) wrapper.unmount()
  }
  vi.clearAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  delete (globalThis as Record<string, unknown>).__CIAOBOT_DESKTOP__
})

async function mountLoginView(attachTo?: HTMLElement) {
  const router = makeRouter()
  const mod = await import('../LoginView.vue')
  const wrapper = mount(mod.default as never, {
    attachTo,
    global: {
      plugins: [router],
    },
  })
  await flushPromises()
  await nextTick()
  mountedWrappers.push(wrapper)
  return wrapper
}

async function chooseVault(wrapper: VueWrapper) {
  await wrapper.get('#setup-vault').setValue('/Notes')
  await flushPromises()
}

describe('iOS biometric sign-in', () => {
  const original = window.location
  const replace = vi.fn()
  const assign = vi.fn()
  const biometricLogin = vi.fn<(labelOnly?: boolean) => Promise<string>>()
  const offerBiometrics = vi.fn<() => Promise<void>>()

  beforeEach(() => {
    mockApiGet.mockResolvedValue({ bootstrap: false })
    biometricLogin.mockReset().mockResolvedValue('')
    offerBiometrics.mockReset().mockResolvedValue(undefined)
    vi.stubGlobal('ciaobotNative', { platform: 'ios', biometricLogin, offerBiometrics })
    Object.defineProperty(window, 'location', {
      configurable: true, value: { ...original, replace, assign, search: '?returnTo=/tasks' },
    })
  })
  afterEach(() => {
    Object.defineProperty(window, 'location', { configurable: true, value: original })
  })

  it('uses the validated destination after native authentication without submitting a password', async () => {
    biometricLogin.mockResolvedValueOnce('authenticated')
    await mountLoginView()
    expect(replace).toHaveBeenCalledWith('/tasks')
    expect(biometricLogin).toHaveBeenCalledWith()
    expect(mockApiPost).not.toHaveBeenCalled()
    expect(offerBiometrics).not.toHaveBeenCalled()
  })

  it.each(['Face ID', 'Touch ID'])('offers %s after cancellation and prevents duplicate prompts', async label => {
    biometricLogin.mockResolvedValueOnce(label)
    const wrapper = await mountLoginView()
    expect(biometricLogin).toHaveBeenCalledTimes(1)
    const retry = wrapper.get('.login-form button[type=button]')
    expect(retry.text()).toBe(`Use ${label}`)
    let finish!: (value: string) => void
    biometricLogin.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    await retry.trigger('click')
    await retry.trigger('click')
    expect(biometricLogin).toHaveBeenCalledTimes(2)
    expect(mockApiPost).not.toHaveBeenCalled()
    finish('')
    await flushPromises()
    expect(wrapper.text()).not.toContain(label)
    expect(replace).not.toHaveBeenCalled()
  })

  it('skips setup and requests only the label after explicit logout until tapped', async () => {
    mockApiGet.mockResolvedValueOnce({ bootstrap: true })
    await mountLoginView()
    expect(biometricLogin).not.toHaveBeenCalled()
    await useAuthStore().logout()
    expect(assign).toHaveBeenCalledWith('/login?signedOut=1')
    window.location.search = '?signedOut=1'
    biometricLogin.mockResolvedValueOnce('Face ID').mockResolvedValueOnce('authenticated')
    const wrapper = await mountLoginView()
    expect(wrapper.find('#login-token').exists()).toBe(true)
    expect(biometricLogin).toHaveBeenCalledExactlyOnceWith(true)
    expect(replace).not.toHaveBeenCalled()
    await wrapper.get('.login-form button[type=button]').trigger('click')
    await flushPromises()
    expect(biometricLogin).toHaveBeenLastCalledWith()
    expect(replace).toHaveBeenCalledWith('/')
  })

  it('only offers enrollment after password success and waits before leaving', async () => {
    biometricLogin.mockRejectedValueOnce(new Error('unavailable'))
    const wrapper = await mountLoginView()
    mockApiPost.mockRejectedValueOnce({ status: 401 })
    await wrapper.get('#login-token').setValue('wrong')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(offerBiometrics).not.toHaveBeenCalled()
    let finish!: () => void
    offerBiometrics.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    mockApiPost.mockResolvedValueOnce({ ok: true })
    await wrapper.get('#login-token').setValue('fixture')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(offerBiometrics).toHaveBeenCalledWith('fixture')
    expect(replace).not.toHaveBeenCalled()
    finish()
    await flushPromises()
    expect(replace).toHaveBeenCalledWith('/tasks')
  })

  it('continues through enrollment failure and ignores non-iOS bridges', async () => {
    offerBiometrics.mockRejectedValueOnce(new Error('unavailable'))
    await useAuthStore().login('fixture')
    expect(replace).toHaveBeenCalledWith('/tasks')
    vi.stubGlobal('ciaobotNative', { platform: 'android', biometricLogin, offerBiometrics })
    await mountLoginView()
    await useAuthStore().login('fixture')
    expect(biometricLogin).not.toHaveBeenCalled()
    expect(offerBiometrics).toHaveBeenCalledTimes(1)
    expect(replace).toHaveBeenCalledTimes(2)
  })
})

describe('LoginView setup wizard tests', () => {
  it('holds the login and setup forms until the initial status resolves', async () => {
    let resolve!: (value: unknown) => void
    mockApiGet.mockReturnValueOnce(new Promise(done => { resolve = done }))
    const wrapper = await mountLoginView()
    expect(wrapper.find('.login-loading').exists()).toBe(true)
    expect(wrapper.find('form').exists()).toBe(false)
    resolve({ bootstrap: true })
    await flushPromises()
    expect(wrapper.find('#setup-vault').exists()).toBe(true)
  })

  it('renders standard login when bootstrap is false', async () => {
    mockApiGet.mockResolvedValue({
      configured: true,
      bootstrap: false,
      mode: 'configured',
      providers: {}
    })

    const wrapper = await mountLoginView()
    expect(wrapper.find('input[type="password"]').exists()).toBe(true)
    expect(wrapper.find('#setup-vault').exists()).toBe(false)
  })

  it('asks for the password in plain words and links to how to find it', async () => {
    mockApiGet.mockResolvedValue({ configured: true, bootstrap: false, mode: 'configured', providers: {} })
    const wrapper = await mountLoginView()
    const input = wrapper.get('#login-token')
    expect(wrapper.get('label[for="login-token"]').text()).toBe('Password')
    expect(input.attributes('type')).toBe('password')
    expect(wrapper.text()).not.toContain('auth_token')
    expect(wrapper.get('.login-submit').text()).toBe('Log in')
    const help = wrapper.get('a.login-help')
    expect(help.attributes('href')).toBe('https://www.raffaelefarinaro.com/ciaobot/#password')
    expect(help.attributes('target')).toBe('_blank')
  })

  it('says a wrong password plainly instead of the server\'s "invalid token"', async () => {
    mockApiGet.mockResolvedValue({ configured: true, bootstrap: false, mode: 'configured', providers: {} })
    const wrapper = await mountLoginView(document.body)
    mockApiPost.mockRejectedValueOnce(Object.assign(new Error('invalid token'), { status: 401 }))
    await wrapper.get('#login-token').setValue('nope')
    await wrapper.get('form.login-form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('#login-error').text()).toBe('That password did not work. Check it and try again.')
    expect(wrapper.get('#login-token').attributes('aria-invalid')).toBe('true')
    expect(document.activeElement).toBe(wrapper.get('#login-token').element)
    expect((document.activeElement as HTMLInputElement).value).toBe('nope')

    mockApiPost.mockRejectedValueOnce(Object.assign(new Error('rate limited'), { status: 429 }))
    await wrapper.get('form.login-form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('#login-error').text()).toContain('Too many tries')
  })

  it('renders setup wizard when bootstrap is true', async () => {
    mockApiGet.mockResolvedValue({
      configured: false,
      bootstrap: true,
      mode: 'bootstrap',
      workspace_root: '/path',
      vault_root: '/path/memory-vault',
      providers: {
        claude: {
          name: 'claude',
          ok: false,
          auth: 'missing',
          state: 'failed',
          command: 'claude auth login',
          detail: 'Run OAuth'
        }
      }
    })

    const wrapper = await mountLoginView()
    // The wizard, not the login prompt: it sets the password instead of asking
    // for an existing one.
    expect(wrapper.find('#login-token').exists()).toBe(false)
    expect(wrapper.find('#setup-password').exists()).toBe(true)
    expect(wrapper.find('#setup-vault').exists()).toBe(true)
    expect(wrapper.find('#setup-vault-browse').exists()).toBe(true)
    expect(wrapper.find('#setup-workspace').exists()).toBe(false)
    // No notification-email field: Web Push works out of the box with a
    // default VAPID subject, so setup never asks for a contact.
    expect(wrapper.find('#setup-push').exists()).toBe(false)
    // No provider choice, port or Python path: the guided onboarding owns the
    // runtime and model, and the engine keeps its port.
    expect(wrapper.text()).not.toContain('claude auth login')
    expect(wrapper.find('input[type="radio"]').exists()).toBe(false)
    expect(wrapper.find('#setup-defer-provider').exists()).toBe(false)
    expect(wrapper.find('#setup-advanced-toggle').exists()).toBe(false)
    expect(wrapper.find('#setup-port').exists()).toBe(false)
    expect(wrapper.find('#setup-python').exists()).toBe(false)
    expect(wrapper.text()).toContain('Next, a short guided setup helps you choose your assistant and model.')
    expect(wrapper.text()).toContain('Keep the terminal that started Ciaobot open while you finish this setup')
    expect(wrapper.text()).toContain('you can close the terminal and keep using this tab')
    expect((wrapper.find('#setup-vault').element as HTMLInputElement).value).toBe('')
    // The same wizard runs on Linux too: no macOS-only app names.
    expect(wrapper.text()).not.toContain('Server.app')

    // feature tour fills the 2-column grid: six tiles, no empty slot
    const tourItems = wrapper.findAll('.tour-list li')
    expect(tourItems.length).toBe(6)
    expect(tourItems[0].text()).toContain('Claude Code, Codex, Antigravity or OpenCode')
    expect(tourItems[5].text()).toContain('Files, with history.')
    expect(tourItems[5].text()).toContain('Create, preview, edit, and restore workspace files right from the UI.')
    expect(wrapper.text()).toContain('// tour + local setup')
    expect(wrapper.text()).toContain('First launch from Terminal')
  })


  it('asks only for a vault and keeps the operational path private', async () => {
    mockApiGet.mockResolvedValue({ bootstrap: true })
    const wrapper = await mountLoginView()
    expect(wrapper.get('label[for="setup-vault"]').text()).toBe('Vault folder')
    expect(wrapper.find('label[for="setup-workspace"]').exists()).toBe(false)
    expect(wrapper.find('input[type=checkbox]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('~/Ciaobot')
    expect(wrapper.text()).toContain('an empty folder')
    expect(wrapper.get<HTMLInputElement>('#setup-workspace-name').element.value).toBe('personal')
  })

  it('ignores stale inspection and retries errors without losing the draft', async () => {
    mockApiGet.mockResolvedValue({ bootstrap: true })
    const wrapper = await mountLoginView()
    await wrapper.get('#setup-password').setValue('hunter2')
    await wrapper.get('#setup-password-confirm').setValue('hunter2')
    let complete!: (value: unknown) => void
    mockApiGet.mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
    await wrapper.get('#setup-vault').setValue('/old')
    expect(wrapper.text()).toContain('Checking folder')
    mockApiGet.mockRejectedValueOnce(new Error('Unavailable'))
    await wrapper.get('#setup-vault').setValue('/new')
    complete({ notes_resolved: '/old', notes_identity: '1:1' })
    await flushPromises()
    await wrapper.get('form').trigger('submit.prevent')
    expect(mockApiPost).not.toHaveBeenCalled()
    mockApiGet.mockResolvedValueOnce({ notes_resolved: '/new', notes_identity: '1:2' })
    await wrapper.get('[role=alert] button').trigger('click')
    await flushPromises()
    expect(wrapper.get('button[type=submit]').attributes('disabled')).toBeUndefined()
    await wrapper.get('#setup-vault').setValue('')
    expect(wrapper.get('button[type=submit]').attributes('disabled')).toBeDefined()
  })

  it('inspects a native selection and preserves it on cancellation', async () => {
    native.hasNativeFolderPicker.mockReturnValue(true)
    native.pickNativeFolder.mockResolvedValueOnce('/Notes').mockResolvedValueOnce(null)
    mockApiGet.mockImplementation(async (url: string) => url.includes('notes_folder=')
      ? { notes_resolved: '/Notes', notes_identity: '1:2' }
      : { bootstrap: true, providers: {} })
    const wrapper = await mountLoginView()
    await wrapper.get('#setup-vault-browse').trigger('click')
    await flushPromises()
    expect(mockApiGet).toHaveBeenCalledWith('/api/setup/inspect-folder?path=~%2FCiaobot&notes_folder=%2FNotes')
    mockApiGet.mockClear()
    await wrapper.get('#setup-vault-browse').trigger('click')
    await flushPromises()
    expect(wrapper.get<HTMLInputElement>('#setup-vault').element.value).toBe('/Notes')
    expect(mockApiGet).not.toHaveBeenCalled()
    expect(wrapper.find('.picker-modal').exists()).toBe(false)
  })

  it('ignores a native selection after a newer manual edit', async () => {
    native.hasNativeFolderPicker.mockReturnValue(true)
    let resolve!: (path: string) => void
    native.pickNativeFolder.mockReturnValue(new Promise(done => { resolve = done }))
    mockApiGet.mockResolvedValue({ bootstrap: true, providers: {} })
    const wrapper = await mountLoginView()
    await wrapper.get('#setup-vault-browse').trigger('click')
    await wrapper.get('#setup-vault').setValue('/new')
    resolve('/old')
    await flushPromises()
    expect(wrapper.get<HTMLInputElement>('#setup-vault').element.value).toBe('/new')
    expect(mockApiGet).not.toHaveBeenCalledWith('/api/setup/inspect-folder?path=~%2FCiaobot&notes_folder=%2Fold')
  })

  it('falls back to the server browser for notes when the native picker refuses', async () => {
    native.hasNativeFolderPicker.mockReturnValue(true)
    native.pickNativeFolder.mockRejectedValue(new Error('refused'))
    mockApiGet.mockImplementation(async (url: string) => url.startsWith('/api/setup/list-dirs')
      ? { path: '/Notes', display_path: '/Notes', dirs: [] }
      : { bootstrap: true, providers: {} })
    const wrapper = await mountLoginView()
    await wrapper.get('#setup-vault-browse').trigger('click')
    await flushPromises()
    await wrapper.get('.picker-select').trigger('click')
    expect(wrapper.get<HTMLInputElement>('#setup-vault').element.value).toBe('/Notes')
    expect(mockApiGet).toHaveBeenCalledWith('/api/setup/inspect-folder?path=~%2FCiaobot&notes_folder=%2FNotes')
  })

  it('opens the folder picker, lists directories, and writes the selection into the workspace field', async () => {
    const listing = {
      path: '/Users/me/ciaobot',
      display_path: '~/Ciaobot',
      parent: '/Users/me',
      dirs: [
        { name: 'memory-vault', path: '/Users/me/ciaobot/memory-vault' },
        { name: 'projects', path: '/Users/me/ciaobot/projects' },
      ],
      home: '/Users/me',
    }
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/list-dirs')) return Promise.resolve(listing)
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        providers: {}
      })
    })

    const wrapper = await mountLoginView()
    expect(wrapper.find('.picker-modal').exists()).toBe(false)

    await wrapper.find('#setup-vault-browse').trigger('click')
    await flushPromises()
    expect(mockApiGet).toHaveBeenCalledWith(
      '/api/setup/list-dirs'
    )
    expect(wrapper.find('.picker-modal').exists()).toBe(true)
    expect(wrapper.find('.picker-path').text()).toBe('~/Ciaobot')
    const dirButtons = wrapper.findAll('.picker-dir')
    expect(dirButtons.map(b => b.text())).toEqual(['memory-vault/', 'projects/'])

    await wrapper.find('.picker-select').trigger('click')
    await nextTick()
    expect(wrapper.find('.picker-modal').exists()).toBe(false)
    expect((wrapper.find('#setup-vault').element as HTMLInputElement).value).toBe('/Users/me/ciaobot')
  })

  it('steps into a folder it just created so the confirm button names it', async () => {
    const home = {
      path: '/Users/me',
      display_path: '~',
      parent: '/Users',
      dirs: [] as Array<{ name: string; path: string }>,
      home: '/Users/me',
    }
    const created = {
      path: '/Users/me/ciaobot',
      display_path: '~/Ciaobot',
      parent: '/Users/me',
      dirs: [],
      home: '/Users/me',
    }
    mockApiGet.mockImplementation((path: string) => {
      if (path === `/api/setup/list-dirs?path=${encodeURIComponent('/Users/me/ciaobot')}`) {
        return Promise.resolve(created)
      }
      if (path.startsWith('/api/setup/list-dirs')) return Promise.resolve(home)
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        providers: {},
      })
    })
    // The server answers mkdir with the *parent* listing, which is what used to
    // leave the picker pointing at the home directory.
    mockApiPost.mockImplementation((path: string) => {
      if (path === '/api/setup/mkdir') {
        return Promise.resolve({
          ...home,
          dirs: [{ name: 'ciaobot', path: '/Users/me/ciaobot' }],
        })
      }
      return Promise.resolve({})
    })

    const wrapper = await mountLoginView()
    await wrapper.find('#setup-vault-browse').trigger('click')
    await flushPromises()

    await wrapper.find('.picker-new input').setValue('ciaobot')
    await wrapper.find('.picker-new button').trigger('click')
    await flushPromises()

    expect(wrapper.find('.picker-path').text()).toBe('~/Ciaobot')
    expect(wrapper.find('.picker-select').text()).toContain('Ciaobot')

    await wrapper.find('.picker-select').trigger('click')
    await nextTick()
    expect((wrapper.find('#setup-vault').element as HTMLInputElement).value).toBe(
      '/Users/me/ciaobot',
    )
  })

  it('requires inspection of separate notes before submitting', async () => {
    mockApiGet.mockImplementation((path: string) => path.includes('notes_folder=')
      ? Promise.resolve({ notes_resolved: '/resolved/notes', notes_identity: '1:2' })
      : Promise.resolve({ bootstrap: true, providers: { claude: { ok: true } } }))
    mockApiPost.mockResolvedValue({ ok: true })
    const wrapper = await mountLoginView()
    await wrapper.get('#setup-password').setValue('hunter2')
    await wrapper.get('#setup-password-confirm').setValue('hunter2')
    expect(wrapper.get('button[type=submit]').attributes('disabled')).toBeDefined()
    await wrapper.get('#setup-vault').setValue('/notes')
    await flushPromises()
    expect(wrapper.text()).toContain('Notes: /resolved/notes')
    await wrapper.get('form').trigger('submit.prevent')
    await flushPromises()
    expect(mockApiPost).toHaveBeenCalledWith('/api/setup/finish', expect.objectContaining({ notes_folder: '/notes', notes_resolved: '/resolved/notes', notes_identity: '1:2' }))
  })

  it('finishes setup without collecting a notification email', async () => {
    mockApiGet.mockResolvedValue({
      notes_resolved: '/Notes', notes_identity: '1:2',
      configured: false,
      bootstrap: true,
      mode: 'bootstrap',
      providers: {
        claude: {
          name: 'claude',
          ok: true,
          auth: 'oauth',
          state: 'ready',
          command: 'claude auth login',
          detail: 'Ready'
        }
      }
    })

    const wrapper = await mountLoginView()
    // No push-contact field is shown anymore.
    expect(wrapper.find('#setup-push').exists()).toBe(false)

    const submitBtn = wrapper.find('button[type="submit"]')
    // A password is mandatory: the wizard cannot be submitted without one.
    expect(submitBtn.element.hasAttribute('disabled')).toBe(true)
    await chooseVault(wrapper)
    await wrapper.find('#setup-password').setValue('hunter2')
    await wrapper.find('#setup-password-confirm').setValue('hunter2')
    await nextTick()
    expect(submitBtn.element.hasAttribute('disabled')).toBe(false)

    mockApiPost.mockResolvedValue({ ok: true })
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    // Web Push uses a default VAPID subject server-side, so setup never sends
    // a push_contact.
    expect(mockApiPost).toHaveBeenCalledWith('/api/setup/finish', {
      workspace: '~/Ciaobot',
      workspace_name: 'personal',
      notes_folder: '/Notes', notes_resolved: '/Notes', notes_identity: '1:2',
      password: 'hunter2',
      restart: true,
    })
    const payload = mockApiPost.mock.calls[0][1]
    expect(payload).not.toHaveProperty('push_contact')
    expect(wrapper.find('.restarting-body img.wordmark').exists()).toBe(true)
    expect(wrapper.text()).toContain('// ciaobot is loading config ...')
    expect(wrapper.text()).toContain('Keep the terminal that started it open until it says setup is complete')
  })

  it('finishes with no provider installed: the guided onboarding asks for one', async () => {
    mockApiGet.mockImplementation((path: string) => path.startsWith('/api/setup/inspect-folder')
      ? Promise.resolve({ notes_resolved: '/Notes', notes_identity: '1:2' })
      : Promise.resolve({
        bootstrap: true,
        port: 8443,
        providers: {
          claude: { name: 'claude', ok: false, auth: 'not_installed', state: 'not_installed', command: 'install claude' },
          codex: { name: 'codex', ok: false, auth: 'not_installed', state: 'not_installed', command: 'install codex' },
          opencode: { name: 'opencode', ok: false, auth: 'not_installed', state: 'not_installed', command: 'install opencode' },
        },
      }))
    ;(globalThis as Record<string, unknown>).__CIAOBOT_DESKTOP__ = true
    mockApiPost.mockResolvedValue({ ok: true })
    const wrapper = await mountLoginView()
    await chooseVault(wrapper)
    await wrapper.find('#setup-password').setValue('hunter2')
    await wrapper.find('#setup-password-confirm').setValue('hunter2')
    expect(wrapper.find('button[type="submit"]').element.hasAttribute('disabled')).toBe(false)
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()
    const payload = mockApiPost.mock.calls[0][1] as Record<string, unknown>
    expect(payload).not.toHaveProperty('provider')
    expect(payload).not.toHaveProperty('port')
    expect(payload).not.toHaveProperty('python')
    // The engine restarts on the same origin, so the page polls setup status
    // and then asks for the new password before the journey opens.
    expect(wrapper.text()).toContain('Setup saved. Ciaobot is starting in this app.')
    expect(wrapper.find('.restarting-body .ciao-mark').exists()).toBe(true)
    expect(wrapper.text()).toContain('A short guided setup then helps you choose your assistant and model.')
  })

  it('explains memory during setup without fetching categories or history', async () => {
    // The tour teaches the concept — preferences, people and projects, and the
    // categories they are filed under — before anyone has a session. The one
    // thing it must not do is go and look: this screen runs before login, so
    // every workspace fact here is static copy.
    mockApiGet.mockResolvedValue({
      configured: false,
      bootstrap: true,
      mode: 'bootstrap',
      providers: {},
    })

    const wrapper = await mountLoginView()
    const memoryTile = wrapper.findAll('.tour-list li')[4]!

    expect(memoryTile.text()).toContain('Archive into a second brain.')
    expect(memoryTile.text()).toContain('preferences')
    expect(memoryTile.text()).toContain('people and projects')
    expect(memoryTile.text()).toContain('sorted by category')
    // Customization is offered after setup, not performed from here.
    expect(memoryTile.text()).toContain('change those categories any time after setup')
    // Conversation import is the `import-conversations` skill, not a Memory
    // Import section: that address is not a memory section any more.
    expect(memoryTile.text()).not.toContain('Memory → Import')
    expect(memoryTile.text()).toContain('Codex')
    expect(memoryTile.text()).toContain('anything uncertain waits on the Unsure list')
    // The folder hint says what setup does. It never promises an automatic
    // curation chat, and it does not make a blanket no-reorganise/no-upload
    // claim that later memory work could falsify.
    expect(wrapper.text()).not.toContain('initial curation chat')
    expect(wrapper.text()).not.toContain('never reorganises or uploads')
    // No vault of this install's has been read to write it.
    const paths = mockApiGet.mock.calls.map(([path]) => path as string)
    expect(paths.some((p) => p.includes('entity-types') || p.includes('memory'))).toBe(false)
    expect(paths.some((p) => p.includes('/api/chats') || p.includes('history'))).toBe(false)
    expect(mockApiPost).not.toHaveBeenCalled()

    wrapper.unmount()
  })

  it('omits terminal instructions and the tour in the Mac app', async () => {
    const globals = globalThis as Record<string, unknown>
    globals.__CIAOBOT_DESKTOP__ = true
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/inspect-folder')) {
        return Promise.resolve({ notes_resolved: '/Notes', notes_identity: '1:2' })
      }
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        providers: { claude: { name: 'claude', ok: true, auth: 'oauth', state: 'ready', detail: 'Ready' } },
      })
    })

    const wrapper = await mountLoginView()

    expect((wrapper.find('#setup-vault').element as HTMLInputElement).value).toBe('')
    // The app owns and restarts its bundled engine: no terminal, no tour.
    expect(wrapper.find('.setup-run-note').exists()).toBe(false)
    expect(wrapper.find('.setup-tour').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Keep the terminal')
    expect(wrapper.text()).not.toContain('First launch from Terminal')
    expect(wrapper.text()).toContain('// local setup')

    mockApiPost.mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('down'))))
    await chooseVault(wrapper)
    await wrapper.get('#setup-password').setValue('hunter2')
    await wrapper.get('#setup-password-confirm').setValue('hunter2')
    await wrapper.get('form').trigger('submit.prevent')
    await flushPromises()

    expect(wrapper.find('.restarting-body').exists()).toBe(true)
    expect(wrapper.text()).toContain('Setup saved. Ciaobot is starting in this app.')
    expect(wrapper.text()).not.toContain('Keep the terminal')

    wrapper.unmount()
  })



  it('polls setup status after finishing and shows the login form once setup ends', async () => {
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/inspect-folder')) {
        return Promise.resolve({ notes_resolved: '/Notes', notes_identity: '1:2' })
      }
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        providers: { claude: { name: 'claude', ok: true, auth: 'oauth', state: 'ready', detail: 'Ready' } },
      })
    })
    vi.useFakeTimers()
    const wrapper = await mountLoginView()
    let polls = 0
    const fetchMock = vi.fn(() => {
      polls += 1
      return Promise.resolve({ ok: true, json: async () => ({ bootstrap: polls === 1 }) })
    })
    vi.stubGlobal('fetch', fetchMock)
    mockApiPost.mockResolvedValue({ ok: true })

    await chooseVault(wrapper)
    await wrapper.get('#setup-password').setValue('hunter2')
    await wrapper.get('#setup-password-confirm').setValue('hunter2')
    await wrapper.get('form').trigger('submit.prevent')
    await flushPromises()

    // The first safe check runs at once, without a second finish write.
    expect(fetchMock).toHaveBeenCalledWith('/api/setup-status', expect.objectContaining({ cache: 'no-store', redirect: 'manual' }))
    expect(wrapper.find('.restarting-body').exists()).toBe(true)
    expect(mockApiPost).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(2100)
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(wrapper.find('.restarting-body').exists()).toBe(false)
    expect(wrapper.find('#login-token').exists()).toBe(true)
    expect(mockApiPost).toHaveBeenCalledTimes(1)

    wrapper.unmount()
  })

  it('shows a visible check-again and reload recovery when setup never comes back', async () => {
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/inspect-folder')) {
        return Promise.resolve({ notes_resolved: '/Notes', notes_identity: '1:2' })
      }
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        providers: { claude: { name: 'claude', ok: true, auth: 'oauth', state: 'ready', detail: 'Ready' } },
      })
    })
    vi.useFakeTimers()
    const wrapper = await mountLoginView()
    const fetchMock = vi.fn(async (): Promise<{ ok: boolean; json: () => Promise<{ bootstrap: boolean }> }> => {
      throw new Error('down')
    })
    vi.stubGlobal('fetch', fetchMock)
    const reload = vi.fn()
    const original = window.location
    Object.defineProperty(window, 'location', { configurable: true, value: { ...original, reload } })
    mockApiPost.mockResolvedValue({ ok: true })

    try {
      await chooseVault(wrapper)
      await wrapper.get('#setup-password').setValue('hunter2')
      await wrapper.get('#setup-password-confirm').setValue('hunter2')
      await wrapper.get('form').trigger('submit.prevent')
      await flushPromises()
      await vi.advanceTimersByTimeAsync(22_000)
      await flushPromises()

      expect(wrapper.find('.restart-recovery').exists()).toBe(true)
      expect(wrapper.text()).toContain('Ciaobot has not come back yet')
      const calls = fetchMock.mock.calls.length
      // The automatic poll stops once the recovery is visible.
      await vi.advanceTimersByTimeAsync(10_000)
      expect(fetchMock.mock.calls.length).toBe(calls)

      // Recovery only checks and reloads; it never posts setup finish again.
      mockApiPost.mockClear()
      await wrapper.get('.restart-reload').trigger('click')
      expect(reload).toHaveBeenCalledTimes(1)
      expect(mockApiPost).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: original })
    }

    wrapper.unmount()
  })

  it('checks again from the recovery without writing setup again', async () => {
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/inspect-folder')) {
        return Promise.resolve({ notes_resolved: '/Notes', notes_identity: '1:2' })
      }
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        providers: { claude: { name: 'claude', ok: true, auth: 'oauth', state: 'ready', detail: 'Ready' } },
      })
    })
    vi.useFakeTimers()
    const wrapper = await mountLoginView()
    const fetchMock = vi.fn(async (): Promise<{ ok: boolean; json: () => Promise<{ bootstrap: boolean }> }> => {
      throw new Error('down')
    })
    vi.stubGlobal('fetch', fetchMock)
    mockApiPost.mockResolvedValue({ ok: true })

    await chooseVault(wrapper)
    await wrapper.get('#setup-password').setValue('hunter2')
    await wrapper.get('#setup-password-confirm').setValue('hunter2')
    await wrapper.get('form').trigger('submit.prevent')
    await flushPromises()
    await vi.advanceTimersByTimeAsync(22_000)
    await flushPromises()
    expect(wrapper.find('.restart-recovery').exists()).toBe(true)

    mockApiPost.mockClear()
    document.body.appendChild(wrapper.element as HTMLElement)
    let release: (value: { ok: boolean; json: () => Promise<{ bootstrap: boolean }> }) => void = () => {}
    fetchMock.mockImplementationOnce(() => new Promise<{ ok: boolean; json: () => Promise<{ bootstrap: boolean }> }>((resolve) => { release = resolve }))
    const retry = wrapper.get('.restart-recheck')
    ;(retry.element as HTMLButtonElement).focus()
    await retry.trigger('click')
    await nextTick()

    // The recovery stays mounted while one check runs: the button keeps the
    // focus and says what it is doing instead of vanishing.
    expect(retry.text()).toBe('Checking…')
    expect(retry.attributes('aria-disabled')).toBe('true')
    expect(retry.attributes('disabled')).toBeUndefined()
    expect(document.activeElement).toBe(retry.element)

    release({ ok: true, json: async () => ({ bootstrap: false }) })
    await flushPromises()

    expect(wrapper.find('.restarting-body').exists()).toBe(false)
    expect(wrapper.find('#login-token').exists()).toBe(true)
    expect(mockApiPost).not.toHaveBeenCalled()
    ;(wrapper.element as HTMLElement).remove()

    wrapper.unmount()
  })


  it('does not stack restart checks while one is in flight, and stops on unmount', async () => {
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/inspect-folder')) {
        return Promise.resolve({ notes_resolved: '/Notes', notes_identity: '1:2' })
      }
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        providers: { claude: { name: 'claude', ok: true, auth: 'oauth', state: 'ready', detail: 'Ready' } },
      })
    })
    vi.useFakeTimers()
    const wrapper = await mountLoginView()
    let release: (value: { ok: boolean; json: () => Promise<{ bootstrap: boolean }> }) => void = () => {}
    const fetchMock = vi.fn(() => new Promise<{ ok: boolean; json: () => Promise<{ bootstrap: boolean }> }>((resolve) => { release = resolve }))
    vi.stubGlobal('fetch', fetchMock)
    mockApiPost.mockResolvedValue({ ok: true })

    await chooseVault(wrapper)
    await wrapper.get('#setup-password').setValue('hunter2')
    await wrapper.get('#setup-password-confirm').setValue('hunter2')
    await wrapper.get('form').trigger('submit.prevent')
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(8000)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    wrapper.unmount()
    release({ ok: true, json: async () => ({ bootstrap: false }) })
    await flushPromises()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('warns, without blocking, when the folder is in a cloud-synced folder', async () => {
    const mockInspect = (extra: Record<string, unknown>) => {
      mockApiGet.mockImplementation((path: string) => {
        if (path.startsWith('/api/setup/inspect-folder')) {
          return Promise.resolve({ notes_resolved: '/Notes', notes_identity: '1:2', ...extra })
        }
        return Promise.resolve({ configured: false, bootstrap: true, mode: 'bootstrap', providers: {} })
      })
    }
    mockInspect({ cloud_sync_warning: '~/Dropbox/ws is inside Dropbox. Sync apps can make conflicted copies.' })
    const warned = await mountLoginView()
    await chooseVault(warned)
    const note = warned.find('#setup-workspace-cloud-warning')
    expect(note.exists()).toBe(true)
    expect(note.text()).toContain('inside Dropbox')

    mockInspect({})
    const plain = await mountLoginView()
    await chooseVault(plain)
    expect(plain.find('#setup-workspace-cloud-warning').exists()).toBe(false)
  })

  it('shows the macOS access note for a protected folder', async () => {
    const mockInspect = (extra: Record<string, unknown>) => {
      mockApiGet.mockImplementation((path: string) => {
        if (path.startsWith('/api/setup/inspect-folder')) {
          return Promise.resolve({ notes_resolved: '/Notes', notes_identity: '1:2', ...extra })
        }
        return Promise.resolve({ configured: false, bootstrap: true, mode: 'bootstrap', providers: {} })
      })
    }
    mockInspect({ macos_access_note: 'macOS asks to let "Ciaobot Server" access your Documents folder.' })
    const noted = await mountLoginView()
    await chooseVault(noted)
    const note = noted.find('#setup-workspace-macos-access-note')
    expect(note.exists()).toBe(true)
    expect(note.text()).toContain('Ciaobot Server')

    mockInspect({})
    const plain = await mountLoginView()
    await chooseVault(plain)
    expect(plain.find('#setup-workspace-macos-access-note').exists()).toBe(false)
  })

  describe('sign in on this computer', () => {
    const configured = { configured: true, bootstrap: false, mode: 'configured', providers: {} }

    it('offers "Sign in on this computer" on the host and posts to host-sign-in', async () => {
      mockApiGet.mockResolvedValue(configured)
      mockApiPost.mockResolvedValue({ ok: true })
      const wrapper = await mountLoginView()
      vi.useFakeTimers()
      const fetchMock = vi.fn(() => Promise.resolve({ ok: true }))
      vi.stubGlobal('fetch', fetchMock)
      const replace = vi.fn()
      const original = window.location
      Object.defineProperty(window, 'location', { configurable: true, value: { ...original, replace, search: '' } })
      try {
        const button = wrapper.get('.login-host-signin')
        expect(button.text()).toBe('Sign in on this computer')
        expect(button.attributes('type')).toBe('button')
        await button.trigger('click')
        await flushPromises()
        expect(mockApiPost).toHaveBeenCalledWith('/api/auth/host-sign-in', undefined)
        expect(wrapper.get('.login-host-status').text()).toContain('Settings → Devices → Password')
        await vi.advanceTimersByTimeAsync(2000)
        expect(fetchMock).toHaveBeenCalled()
        expect(replace).toHaveBeenCalledWith('/')
      } finally {
        Object.defineProperty(window, 'location', { configurable: true, value: original })
        vi.useRealTimers()
        vi.unstubAllGlobals()
      }
    })

    it('shows the setup-url command when the engine cannot open a browser', async () => {
      mockApiGet.mockResolvedValue(configured)
      mockApiPost.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 409, payload: { reason: 'no_desktop' } }))
      const wrapper = await mountLoginView()
      await wrapper.get('.login-host-signin').trigger('click')
      await flushPromises()
      expect(wrapper.get('.login-host-command').text()).toBe('ciao setup-url --workspace ~/Ciaobot')
      const region = wrapper.get('.login-host-status')
      expect(region.find('.login-host-command').exists()).toBe(true)
      expect(region.text()).toContain('If your Ciaobot folder is somewhere else, put its path after --workspace.')
    })

    it('offers password login when the HTTP service does not listen on loopback', async () => {
      mockApiGet.mockResolvedValue(configured)
      mockApiPost.mockRejectedValueOnce(Object.assign(new Error('x'), {
        status: 409,
        payload: { reason: 'no_loopback_http' },
      }))
      const wrapper = await mountLoginView()
      await wrapper.get('.login-host-signin').trigger('click')
      await flushPromises()

      const status = wrapper.get('.login-host-status')
      expect(status.text()).toBe('Browser sign-in is unavailable. Sign in here with your password.')
      expect(status.find('.login-host-command').exists()).toBe(false)

      mockApiPost.mockRejectedValueOnce(Object.assign(new Error('invalid token'), { status: 401 }))
      await wrapper.get('#login-token').setValue('example-password')
      await wrapper.get('form.login-form').trigger('submit')
      await flushPromises()
      expect(mockApiPost).toHaveBeenLastCalledWith('/api/auth', { token: 'example-password' })
    })

    it('says plainly when the page is not on the computer running Ciaobot', async () => {
      mockApiGet.mockResolvedValue(configured)
      mockApiPost.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 403, payload: { reason: 'not_on_host' } }))
      const wrapper = await mountLoginView()
      await wrapper.get('.login-host-signin').trigger('click')
      await flushPromises()
      expect(wrapper.get('.login-host-status').text()).toBe('This only works in a browser on the computer running Ciaobot.')
      expect(wrapper.find('.login-host-command').exists()).toBe(false)
    })

    it('asks to finish setup first when the engine is not set up', async () => {
      mockApiGet.mockResolvedValue(configured)
      mockApiPost.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 409, payload: { reason: 'setup_required' } }))
      const wrapper = await mountLoginView()
      await wrapper.get('.login-host-signin').trigger('click')
      await flushPromises()
      expect(wrapper.get('.login-host-status').text()).toBe('Finish setting up Ciaobot first, then sign in.')
    })

    it('tells the user to look for the tab on a cooldown', async () => {
      mockApiGet.mockResolvedValue(configured)
      mockApiPost.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 429, payload: { reason: 'cooldown' } }))
      const wrapper = await mountLoginView()
      await wrapper.get('.login-host-signin').trigger('click')
      await flushPromises()
      expect(wrapper.get('.login-host-status').text()).toBe('A sign-in page was just opened. Look for it in your browser.')
    })

    it('falls back to the forgot-password steps for any other failure', async () => {
      mockApiGet.mockResolvedValue(configured)
      mockApiPost.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 500 }))
      const wrapper = await mountLoginView()
      await wrapper.get('.login-host-signin').trigger('click')
      await flushPromises()
      expect(wrapper.get('.login-host-status').text()).toBe('Could not start the sign-in. Use the steps behind “Forgot your password?”.')
    })

    it('pressing Enter in the password field still logs in', async () => {
      mockApiGet.mockResolvedValue(configured)
      const wrapper = await mountLoginView()
      mockApiPost.mockRejectedValueOnce(Object.assign(new Error('invalid token'), { status: 401 }))
      await wrapper.get('#login-token').setValue('secret')
      await wrapper.get('form.login-form').trigger('submit')
      await flushPromises()
      expect(mockApiPost).toHaveBeenCalledWith('/api/auth', { token: 'secret' })
      expect(mockApiPost).not.toHaveBeenCalledWith('/api/auth/host-sign-in', expect.anything())
    })
    it('renders one polite status region before anything is said, so a screen reader hears it fill', async () => {
      mockApiGet.mockResolvedValue(configured)
      const wrapper = await mountLoginView()
      const region = wrapper.get('.login-host-status')
      expect(region.attributes('role')).toBe('status')
      expect(region.attributes('aria-live')).toBe('polite')
      expect(region.text()).toBe('')
    })

    it('keeps focus on the button while busy by using aria-disabled, and ignores a second click', async () => {
      mockApiGet.mockResolvedValue(configured)
      let release: (v: unknown) => void = () => {}
      mockApiPost.mockReturnValueOnce(new Promise((r) => { release = r }))
      const wrapper = await mountLoginView()
      const button = wrapper.get('.login-host-signin')
      await button.trigger('click')
      expect(button.attributes('aria-disabled')).toBe('true')
      expect(button.attributes('disabled')).toBeUndefined()
      await button.trigger('click')
      expect(mockApiPost).toHaveBeenCalledTimes(1)
      release({ ok: true })
      await flushPromises()
      wrapper.unmount()
    })

    describe('polling after a successful sign-in', () => {
      async function startPoll(checkOk: boolean) {
        mockApiGet.mockResolvedValue(configured)
        mockApiPost.mockResolvedValue({ ok: true })
        const wrapper = await mountLoginView()
        vi.useFakeTimers()
        const fetchMock = vi.fn(() => Promise.resolve({ ok: checkOk }))
        vi.stubGlobal('fetch', fetchMock)
        const replace = vi.fn()
        const original = window.location
        Object.defineProperty(window, 'location', { configurable: true, value: { ...original, replace, search: '' } })
        await wrapper.get('.login-host-signin').trigger('click')
        await flushPromises()
        return { wrapper, fetchMock, replace, restore: () => {
          Object.defineProperty(window, 'location', { configurable: true, value: original })
          vi.useRealTimers()
          vi.unstubAllGlobals()
        } }
      }

      it('asks /api/auth/check and does not redirect while the session is not signed in', async () => {
        const { wrapper, fetchMock, replace, restore } = await startPoll(false)
        try {
          await vi.advanceTimersByTimeAsync(6000)
          expect(fetchMock).toHaveBeenCalled()
          expect(fetchMock.mock.calls[0]).toEqual(['/api/auth/check', expect.anything()])
          expect(replace).not.toHaveBeenCalled()
          wrapper.unmount()
        } finally { restore() }
      })

      it('gives up after 120 s and points to the other browser', async () => {
        const { wrapper, fetchMock, replace, restore } = await startPoll(false)
        try {
          await vi.advanceTimersByTimeAsync(121_000)
          const calls = fetchMock.mock.calls.length
          expect(wrapper.get('.login-host-status').text()).toBe('If a signed-in tab opened in another browser, use that one.')
          await vi.advanceTimersByTimeAsync(20_000)
          expect(fetchMock.mock.calls.length).toBe(calls)
          expect(replace).not.toHaveBeenCalled()
          wrapper.unmount()
        } finally { restore() }
      })

      it('stops polling when the page unmounts', async () => {
        const { wrapper, fetchMock, restore } = await startPoll(false)
        try {
          await vi.advanceTimersByTimeAsync(2000)
          wrapper.unmount()
          const calls = fetchMock.mock.calls.length
          await vi.advanceTimersByTimeAsync(10_000)
          expect(fetchMock.mock.calls.length).toBe(calls)
        } finally { restore() }
      })
    })
  })
})
