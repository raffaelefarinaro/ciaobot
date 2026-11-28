// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { config, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h, nextTick } from 'vue'

const mockApiGet = vi.fn()
const mockApiPost = vi.fn()
const mountedWrappers: VueWrapper[] = []

vi.mock('../../lib/api', () => {
  // The real setup-status route always reports the engine port. Fixtures that
  // do not care about ports get the normal 8443; a fixture that wants an
  // unknown or malformed port sets `port` explicitly (including `undefined`).
  const withDefaultSetupPort = (value: unknown): unknown => {
    if (value && typeof value === 'object' && 'bootstrap' in value && !('port' in value)) {
      return { ...(value as Record<string, unknown>), port: 8443 }
    }
    return value
  }
  return {
    api: {
      get: async (path: string) => withDefaultSetupPort(await mockApiGet(path)),
      post: (path: string, body?: unknown) => mockApiPost(path, body),
      patch: vi.fn(() => Promise.resolve({})),
      del: vi.fn(() => Promise.resolve({})),
    }
  }
})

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

async function mountLoginView() {
  const router = makeRouter()
  const mod = await import('../LoginView.vue')
  const wrapper = mount(mod.default as never, {
    global: {
      plugins: [router],
    },
  })
  await flushPromises()
  await nextTick()
  mountedWrappers.push(wrapper)
  return wrapper
}

describe('LoginView setup wizard tests', () => {
  it('renders standard login when bootstrap is false', async () => {
    mockApiGet.mockResolvedValue({
      configured: true,
      bootstrap: false,
      mode: 'configured',
      providers: {}
    })

    const wrapper = await mountLoginView()
    expect(wrapper.find('input[type="password"]').exists()).toBe(true)
    expect(wrapper.find('#setup-workspace').exists()).toBe(false)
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
    const wrapper = await mountLoginView()
    mockApiPost.mockRejectedValueOnce(Object.assign(new Error('invalid token'), { status: 401 }))
    await wrapper.get('#login-token').setValue('nope')
    await wrapper.get('form.login-form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('#login-error').text()).toBe('That password did not work. Check it and try again.')
    expect(wrapper.get('#login-token').attributes('aria-invalid')).toBe('true')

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
    expect(wrapper.find('#setup-workspace').exists()).toBe(true)
    expect(wrapper.find('#setup-workspace-browse').exists()).toBe(true)
    // scratch mode hides the vault input behind the derived-path hint
    expect(wrapper.find('#setup-vault').exists()).toBe(false)
    // No notification-email field: Web Push works out of the box with a
    // default VAPID subject, so setup never asks for a contact.
    expect(wrapper.find('#setup-push').exists()).toBe(false)
    expect(wrapper.text()).toContain('claude auth login')
    expect(wrapper.text()).toContain('Keep the terminal that started Ciaobot open while you finish this setup')
    expect(wrapper.text()).toContain('you can close the terminal and keep using this tab')
    expect((wrapper.find('#setup-workspace').element as HTMLInputElement).value).toBe('~/Ciaobot')
    // The same wizard runs on Linux too: no macOS-only app names.
    expect(wrapper.text()).not.toContain('Server.app')

    // feature tour fills the 2-column grid: six tiles, no empty slot
    const tourItems = wrapper.findAll('.tour-list li')
    expect(tourItems.length).toBe(6)
    expect(tourItems[0].text()).toContain('Claude Code, Codex or opencode')
    expect(tourItems[5].text()).toContain('Files, with history.')
    expect(tourItems[5].text()).toContain('Create, preview, edit, and restore workspace files right from the UI.')
    expect(wrapper.text()).toContain('// tour + local setup')
    expect(wrapper.text()).toContain('First launch from Terminal')
  })

  it('hides port and python inputs behind the Advanced toggle', async () => {
    mockApiGet.mockResolvedValue({
      configured: false,
      bootstrap: true,
      mode: 'bootstrap',
      providers: {}
    })

    const wrapper = await mountLoginView()
    expect(wrapper.find('#setup-port').exists()).toBe(false)
    expect(wrapper.find('#setup-python').exists()).toBe(false)
    expect(wrapper.find('#setup-api-fallback').exists()).toBe(false)
    // The password is enforced, so it belongs in the main flow — never behind
    // Advanced, and there is no on/off toggle to hide there either.
    expect(wrapper.find('#setup-password').exists()).toBe(true)
    expect(wrapper.find('#setup-auth-required').exists()).toBe(false)

    await wrapper.find('#setup-advanced-toggle').trigger('click')
    await nextTick()
    expect(wrapper.find('#setup-port').exists()).toBe(true)
    expect(wrapper.find('#setup-python').exists()).toBe(true)
    // The provider deferral is a plain choice, not an .env key field under Advanced.
    expect(wrapper.find('#setup-defer-provider').exists()).toBe(true)
    expect(wrapper.find('#setup-api-fallback').exists()).toBe(false)
    expect(wrapper.find('#setup-auth-required').exists()).toBe(false)
    expect((wrapper.find('#setup-port').element as HTMLInputElement).value).toBe('8443')
  })

  it('prefills the engine port reported by setup status and sends it', async () => {
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/inspect-folder')) {
        return Promise.resolve({ mode: 'scratch', existing_workspaces: [] })
      }
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        port: 9123,
        providers: { claude: { name: 'claude', ok: true, auth: 'oauth', state: 'ready', detail: 'Ready' } },
      })
    })
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down') }))
    const wrapper = await mountLoginView()

    await wrapper.get('#setup-advanced-toggle').trigger('click')
    expect((wrapper.get('#setup-port').element as HTMLInputElement).value).toBe('9123')

    await wrapper.get('#setup-password').setValue('hunter2')
    await wrapper.get('#setup-password-confirm').setValue('hunter2')
    mockApiPost.mockResolvedValue({ ok: true })
    await wrapper.get('form').trigger('submit.prevent')
    await flushPromises()

    expect(mockApiPost).toHaveBeenCalledWith('/api/setup/finish', expect.objectContaining({ port: 9123 }))
  })

  it('does not overwrite a port the person edited when a status poll arrives', async () => {
    vi.useFakeTimers()
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/inspect-folder')) {
        return Promise.resolve({ mode: 'scratch', existing_workspaces: [] })
      }
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        port: 9123,
        providers: { claude: { name: 'claude', ok: true, auth: 'oauth', state: 'ready', detail: 'Ready' } },
      })
    })
    const wrapper = await mountLoginView()

    await wrapper.get('#setup-advanced-toggle').trigger('click')
    const input = wrapper.get('#setup-port')
    expect((input.element as HTMLInputElement).value).toBe('9123')
    await input.setValue('9443')
    await vi.advanceTimersByTimeAsync(2100)
    await flushPromises()

    expect((input.element as HTMLInputElement).value).toBe('9443')
  })


  it('asks only for the workspace folder and explains the auto-adjust behavior', async () => {
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/inspect-folder')) {
        // Empty folder: no nested workspaces, fall through to the text field.
        return Promise.resolve({ mode: 'scratch', existing_workspaces: [] })
      }
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        providers: {}
      })
    })

    const wrapper = await mountLoginView()
    // single-folder setup: one path input, no vault input, no mode radio —
    // the server detects empty vs existing-notes folders on finish.
    expect(wrapper.find('#setup-vault').exists()).toBe(false)
    expect(wrapper.find('input[type="radio"][value="existing"]').exists()).toBe(false)
    expect(wrapper.find('input[type="radio"][value="scratch"]').exists()).toBe(false)
    expect(wrapper.text()).toContain("detects what's inside and keeps it safe")
    // The logical workspace name is chosen here, defaulting to "personal".
    const nameInput = wrapper.find('#setup-workspace-name')
    expect(nameInput.exists()).toBe(true)
    expect((nameInput.element as HTMLInputElement).value).toBe('personal')
    expect(wrapper.text()).toContain('Logical Workspace Name')
  })

  it('hides the "First Workspace" field and shows chips when the folder already has nested workspaces', async () => {
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/inspect-folder')) {
        return Promise.resolve({
          mode: 'existing',
          existing_workspaces: ['personal', 'work'],
        })
      }
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        providers: {}
      })
    })

    const wrapper = await mountLoginView()
    // The text field is gone; the detected names show as chips instead.
    expect(wrapper.find('#setup-workspace-name').exists()).toBe(false)
    const chips = wrapper.findAll('.workspace-chip')
    expect(chips.map(c => c.text())).toEqual(['personal', 'work'])
    expect(wrapper.text()).toContain('Found 2 workspaces')
  })

  it('omits workspace_name from the finish payload when the folder already has nested workspaces', async () => {
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/inspect-folder')) {
        return Promise.resolve({
          mode: 'existing',
          existing_workspaces: ['personal', 'work'],
        })
      }
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        providers: {
          claude: { name: 'claude', ok: true, auth: 'oauth', state: 'ready', command: 'claude auth login', detail: 'Ready' }
        }
      })
    })

    const wrapper = await mountLoginView()
    mockApiPost.mockResolvedValue({ ok: true })
    await wrapper.find('#setup-password').setValue('hunter2')
    await wrapper.find('#setup-password-confirm').setValue('hunter2')
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    const body = mockApiPost.mock.calls[0][1]
    expect(body.workspace).toBe('~/Ciaobot')
    // Server adopts the discovered workspaces via detect_nested_workspaces;
    // we don't send a synthetic name that would otherwise be ignored.
    expect(body).not.toHaveProperty('workspace_name')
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

    await wrapper.find('#setup-workspace-browse').trigger('click')
    await flushPromises()
    expect(mockApiGet).toHaveBeenCalledWith(
      `/api/setup/list-dirs?path=${encodeURIComponent('~/Ciaobot')}`
    )
    expect(wrapper.find('.picker-modal').exists()).toBe(true)
    expect(wrapper.find('.picker-path').text()).toBe('~/Ciaobot')
    const dirButtons = wrapper.findAll('.picker-dir')
    expect(dirButtons.map(b => b.text())).toEqual(['memory-vault/', 'projects/'])

    await wrapper.find('.picker-select').trigger('click')
    await nextTick()
    expect(wrapper.find('.picker-modal').exists()).toBe(false)
    expect((wrapper.find('#setup-workspace').element as HTMLInputElement).value).toBe('/Users/me/ciaobot')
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
    await wrapper.find('#setup-workspace-browse').trigger('click')
    await flushPromises()

    await wrapper.find('.picker-new input').setValue('ciaobot')
    await wrapper.find('.picker-new button').trigger('click')
    await flushPromises()

    expect(wrapper.find('.picker-path').text()).toBe('~/Ciaobot')
    expect(wrapper.find('.picker-select').text()).toContain('Ciaobot')

    await wrapper.find('.picker-select').trigger('click')
    await nextTick()
    expect((wrapper.find('#setup-workspace').element as HTMLInputElement).value).toBe(
      '/Users/me/ciaobot',
    )
  })

  it('shows the same install step for a missing opencode as for Claude', async () => {
    // opencode's row used to report `auth: 'missing'` with a bare `opencode`
    // command, so the wizard rendered an install instruction next to a command
    // that installed nothing. It shares Claude's `not_installed` branch now.
    mockApiGet.mockResolvedValue({
      configured: false,
      bootstrap: true,
      mode: 'bootstrap',
      providers: {
        opencode: {
          name: 'opencode',
          ok: false,
          auth: 'not_installed',
          state: 'not_installed',
          command: 'curl -fsSL https://opencode.ai/v2/install | bash',
          detail: 'opencode is not installed on this machine.',
          install_url: 'https://opencode.ai/download',
          path_command: 'echo \'export PATH="$HOME/.opencode/bin:$PATH"\' >> ~/.zshrc',
        },
      },
    })

    const wrapper = await mountLoginView()
    // The wizard defaults to the claude radio, so select opencode first.
    await wrapper.findAll('.provider-choices input[type="radio"]')[1].setValue()

    expect(wrapper.text()).toContain('[!] Not Installed')
    expect(wrapper.text()).toContain('curl -fsSL https://opencode.ai/v2/install | bash')
    expect(wrapper.text()).toContain('Not installed yet.')
    const link = wrapper.find('.install-link')
    expect(link.attributes('href')).toBe('https://opencode.ai/download')
  })

  it('asks for an install, with a docs link, when the provider CLI is missing', async () => {
    mockApiGet.mockResolvedValue({
      configured: false,
      bootstrap: true,
      mode: 'bootstrap',
      providers: {
        claude: {
          name: 'claude',
          ok: false,
          auth: 'not_installed',
          state: 'not_installed',
          command: 'curl -fsSL https://claude.ai/install.sh | bash',
          detail: 'Claude Code is not installed on this machine.',
          install_url: 'https://code.claude.com/docs/en/quickstart#step-1-install-claude-code',
          path_command: 'echo \'export PATH="$HOME/.local/bin:$PATH"\' >> ~/.zshrc && source ~/.zshrc',
        },
      },
    })

    const wrapper = await mountLoginView()

    expect(wrapper.text()).toContain('[!] Not Installed')
    expect(wrapper.text()).toContain('curl -fsSL https://claude.ai/install.sh | bash')
    expect(wrapper.text()).toContain('Not installed yet.')
    const link = wrapper.find('.install-link')
    expect(link.attributes('href')).toBe(
      'https://code.claude.com/docs/en/quickstart#step-1-install-claude-code',
    )
  })

  it('offers the PATH line as a second copyable step after the install', async () => {
    // Claude's installer drops the binary in ~/.local/bin, which a default
    // macOS PATH omits: without this step the next command a new user runs
    // still reports "command not found".
    mockApiGet.mockResolvedValue({
      configured: false,
      bootstrap: true,
      mode: 'bootstrap',
      providers: {
        claude: {
          name: 'claude',
          ok: false,
          auth: 'not_installed',
          state: 'not_installed',
          command: 'curl -fsSL https://claude.ai/install.sh | bash',
          detail: 'Claude Code is not installed on this machine.',
          path_command: 'echo \'export PATH="$HOME/.local/bin:$PATH"\' >> ~/.zshrc && source ~/.zshrc',
        },
      },
    })

    const wrapper = await mountLoginView()

    const rows = wrapper.findAll('.command-row')
    expect(rows).toHaveLength(2)
    expect(rows[1].text()).toContain('export PATH="$HOME/.local/bin:$PATH"')
    expect(wrapper.text()).toContain('Then make it findable in new terminals:')
  })

  it('flashes Copied! on the button that was pressed, not on both', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })
    mockApiGet.mockResolvedValue({
      configured: false,
      bootstrap: true,
      mode: 'bootstrap',
      providers: {
        claude: {
          name: 'claude',
          ok: false,
          auth: 'not_installed',
          state: 'not_installed',
          command: 'curl -fsSL https://claude.ai/install.sh | bash',
          detail: 'Claude Code is not installed on this machine.',
          path_command: 'echo \'export PATH="$HOME/.local/bin:$PATH"\' >> ~/.zshrc && source ~/.zshrc',
        },
      },
    })

    const wrapper = await mountLoginView()
    const buttons = wrapper.findAll('.command-row button')
    await buttons[1].trigger('click')
    await flushPromises()

    expect(writeText).toHaveBeenCalledWith(
      'echo \'export PATH="$HOME/.local/bin:$PATH"\' >> ~/.zshrc && source ~/.zshrc',
    )
    expect(wrapper.findAll('.command-row button')[0].text()).toBe('Copy')
    expect(wrapper.findAll('.command-row button')[1].text()).toBe('Copied!')
  })

  it('does not let an earlier copy timer clear the button just pressed', async () => {
    vi.useFakeTimers()
    try {
      const writeText = vi.fn().mockResolvedValue(undefined)
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText },
        configurable: true,
      })
      mockApiGet.mockResolvedValue({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        providers: {
          claude: {
            name: 'claude',
            ok: false,
            auth: 'not_installed',
            state: 'not_installed',
            command: 'curl -fsSL https://claude.ai/install.sh | bash',
            detail: 'Claude Code is not installed on this machine.',
            path_command: 'echo \'export PATH="$HOME/.local/bin:$PATH"\' >> ~/.zshrc',
          },
        },
      })

      const wrapper = await mountLoginView()
      await wrapper.findAll('.command-row button')[0].trigger('click')
      await flushPromises()
      vi.advanceTimersByTime(1500)
      await wrapper.findAll('.command-row button')[1].trigger('click')
      await flushPromises()
      vi.advanceTimersByTime(600)
      await nextTick()

      // The first press's revert must not fire while the second is showing.
      expect(wrapper.findAll('.command-row button')[1].text()).toBe('Copied!')
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows no PATH step when the provider CLI is already installed', async () => {
    mockApiGet.mockResolvedValue({
      configured: false,
      bootstrap: true,
      mode: 'bootstrap',
      providers: {
        claude: {
          name: 'claude',
          ok: false,
          auth: 'missing',
          state: 'failed',
          command: 'claude auth login',
          detail: 'Run Claude OAuth.',
        },
      },
    })

    const wrapper = await mountLoginView()

    expect(wrapper.findAll('.command-row')).toHaveLength(1)
    expect(wrapper.text()).toContain('claude auth login')
    expect(wrapper.text()).not.toContain('Then make it findable')
  })

  it('points at the desktop app when only the CLI is missing', async () => {
    mockApiGet.mockResolvedValue({
      configured: false,
      bootstrap: true,
      mode: 'bootstrap',
      providers: {
        claude: {
          name: 'claude',
          ok: false,
          auth: 'not_installed',
          state: 'not_installed',
          command: 'curl -fsSL https://claude.ai/install.sh | bash',
          detail: 'The Claude desktop app is installed (/Applications/Claude.app), but…',
          install_url: 'https://code.claude.com/docs/en/quickstart#step-1-install-claude-code',
          app_path: '/Applications/Claude.app',
        },
      },
    })

    const wrapper = await mountLoginView()

    expect(wrapper.text()).toContain('The desktop app is installed, but Ciaobot drives the CLI.')
  })

  it('requires inspection of separate notes before submitting', async () => {
    mockApiGet.mockImplementation((path: string) => path.includes('notes_folder=')
      ? Promise.resolve({ notes_resolved: '/notes', notes_identity: '1:2' })
      : Promise.resolve({ bootstrap: true, providers: { claude: { ok: true } } }))
    mockApiPost.mockResolvedValue({ ok: true })
    const wrapper = await mountLoginView()
    await wrapper.get('#setup-password').setValue('hunter2')
    await wrapper.get('#setup-password-confirm').setValue('hunter2')
    await wrapper.get('input[type=checkbox]').setValue(true)
    expect(wrapper.get('button[type=submit]').attributes('disabled')).toBeDefined()
    await wrapper.get('#setup-notes-folder').setValue('/notes')
    await wrapper.get('#setup-notes-folder').trigger('change')
    await flushPromises()
    expect(wrapper.text()).toContain('Notes: /notes')
    await wrapper.get('form').trigger('submit.prevent')
    await flushPromises()
    expect(mockApiPost).toHaveBeenCalledWith('/api/setup/finish', expect.objectContaining({ notes_folder: '/notes', notes_resolved: '/notes', notes_identity: '1:2' }))
  })

  it('finishes setup without collecting a notification email', async () => {
    mockApiGet.mockResolvedValue({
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
      port: 8443,
      python: undefined,
      password: 'hunter2',
      provider: 'claude',
      restart: true,
    })
    const payload = mockApiPost.mock.calls[0][1]
    expect(payload).not.toHaveProperty('push_contact')
    expect(wrapper.find('.restarting-body img.wordmark').exists()).toBe(true)
    expect(wrapper.text()).toContain('// ciaobot is loading config ...')
    expect(wrapper.text()).toContain('Keep the terminal that started it open until it says setup is complete')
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

  it('uses ~/Ciaobot and omits terminal instructions and the tour in the Mac app', async () => {
    const globals = globalThis as Record<string, unknown>
    globals.__CIAOBOT_DESKTOP__ = true
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/inspect-folder')) {
        return Promise.resolve({ mode: 'scratch', existing_workspaces: [] })
      }
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        providers: { claude: { name: 'claude', ok: true, auth: 'oauth', state: 'ready', detail: 'Ready' } },
      })
    })

    const wrapper = await mountLoginView()

    expect((wrapper.find('#setup-workspace').element as HTMLInputElement).value).toBe('~/Ciaobot')
    // The app owns and restarts its bundled engine: no terminal, no tour.
    expect(wrapper.find('.setup-run-note').exists()).toBe(false)
    expect(wrapper.find('.setup-tour').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Keep the terminal')
    expect(wrapper.text()).not.toContain('First launch from Terminal')
    expect(wrapper.text()).toContain('// local setup')

    mockApiPost.mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('down'))))
    await wrapper.get('#setup-password').setValue('hunter2')
    await wrapper.get('#setup-password-confirm').setValue('hunter2')
    await wrapper.get('form').trigger('submit.prevent')
    await flushPromises()

    expect(wrapper.find('.restarting-body').exists()).toBe(true)
    expect(wrapper.text()).toContain('Setup saved. Ciaobot is starting in this app.')
    expect(wrapper.text()).not.toContain('Keep the terminal')

    wrapper.unmount()
  })

  it('offers an existing Codex the server reports, and selects it', async () => {
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/inspect-folder')) {
        return Promise.resolve({ mode: 'scratch', existing_workspaces: [] })
      }
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        providers: {
          claude: { name: 'claude', ok: false, auth: 'missing', state: 'failed', command: 'claude auth login', detail: 'Run Claude OAuth.' },
          codex: { name: 'codex', ok: true, auth: 'signed_in', state: 'ready', command: 'codex login', detail: 'Signed in to Codex.' },
        },
      })
    })

    const wrapper = await mountLoginView()
    const codex = wrapper.get('input[type="radio"][value="codex"]')
    await codex.setValue()
    await nextTick()

    expect(wrapper.get('.provider-status-card').text()).toContain('Signed in to Codex.')
    expect(wrapper.get('.provider-status-card .badge').text()).toBe('[ok] Ready')

    wrapper.unmount()
  })

  it('does not offer Codex when the server says the CLI is not installed', async () => {
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/inspect-folder')) {
        return Promise.resolve({ mode: 'scratch', existing_workspaces: [] })
      }
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        providers: {
          codex: { name: 'codex', ok: false, auth: 'not_installed', state: 'not_installed', command: 'install codex', detail: 'Not installed.' },
        },
      })
    })

    const wrapper = await mountLoginView()

    expect(wrapper.find('input[type="radio"][value="codex"]').exists()).toBe(false)

    wrapper.unmount()
  })

  it('offers a clear provider deferral instead of an .env key checkbox', async () => {
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/inspect-folder')) {
        return Promise.resolve({ mode: 'scratch', existing_workspaces: [] })
      }
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        providers: { claude: { name: 'claude', ok: false, auth: 'missing', state: 'failed', command: 'claude auth login', detail: 'Run Claude OAuth.' } },
      })
    })

    const wrapper = await mountLoginView()
    const defer = wrapper.get('#setup-defer-provider')
    expect(wrapper.text()).toContain('Set up a provider later in Settings')
    expect(wrapper.text()).toContain('cannot answer chats until a provider is connected')
    expect(wrapper.text()).not.toContain('.env')

    await wrapper.get('#setup-password').setValue('hunter2')
    await wrapper.get('#setup-password-confirm').setValue('hunter2')
    await defer.setValue(true)
    await nextTick()
    expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeUndefined()

    wrapper.unmount()
  })

  it('reports an adapter install in progress without asking for the install again', async () => {
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/inspect-folder')) {
        return Promise.resolve({ mode: 'scratch', existing_workspaces: [] })
      }
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        providers: {
          claude: {
            name: 'claude',
            ok: false,
            auth: 'not_installed',
            state: 'adapter_missing',
            installing: true,
            command: 'install the adapter',
            detail: 'The ACP adapter claude-agent-acp is installing in the background.',
          },
        },
      })
    })

    const wrapper = await mountLoginView()

    expect(wrapper.get('.provider-status-card .badge').text()).toBe('[..] Setting up')
    expect(wrapper.get('.provider-status-card .badge').classes()).toContain('badge--progress')
    expect(wrapper.text()).toContain('installing in the background')
    expect(wrapper.find('.command-box').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Install it with the button below')

    wrapper.unmount()
  })

  it('links a direct loopback page to the port setup chose', async () => {
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/inspect-folder')) {
        return Promise.resolve({ mode: 'scratch', existing_workspaces: [] })
      }
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        port: 8443,
        providers: { claude: { name: 'claude', ok: true, auth: 'oauth', state: 'ready', detail: 'Ready' } },
      })
    })
    const original = window.location
    const reload = vi.fn()
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        ...original,
        origin: 'http://localhost:8443',
        protocol: 'http:',
        hostname: 'localhost',
        host: 'localhost:8443',
        port: '8443',
        reload,
      },
    })
    try {
      const wrapper = await mountLoginView()
      document.body.appendChild(wrapper.element as HTMLElement)
      const fetchMock = vi.fn(async () => ({ ok: false }))
      vi.stubGlobal('fetch', fetchMock)
      await wrapper.get('#setup-advanced-toggle').trigger('click')
      await wrapper.get('#setup-port').setValue('9443')
      await wrapper.get('#setup-password').setValue('hunter2')
      await wrapper.get('#setup-password-confirm').setValue('hunter2')
      mockApiPost.mockResolvedValue({ ok: true })
      await wrapper.get('form').trigger('submit.prevent')
      await flushPromises()
      await nextTick()

      expect(wrapper.get('.restart-heading').text()).toBe('Ciaobot is restarting on port 9443')
      expect(document.activeElement).toBe(wrapper.get('.restart-heading').element)
      const text = wrapper.text()
      expect(text).toContain('If Ciaobot runs directly on this computer, open the local address on port 9443.')
      expect(text).toContain('If this page goes through a proxy or SSH tunnel, forward that to port 9443 instead.')
      expect(text).not.toContain('Ciaobot now uses port 9443 on this computer')
      expect(text).toContain('When it starts, log in with the password you just set.')
      expect(text).toContain('If it does not start, check the engine log in your Ciaobot workspace or start Ciaobot from a terminal.')
      const link = wrapper.get('.restart-open')
      expect(link.attributes('href')).toBe('http://localhost:9443/login')
      expect(link.text()).toBe('Open local address on port 9443')
      expect(wrapper.find('.restart-recovery').exists()).toBe(false)
      // The old origin will never answer on the new port: no cross-origin poll.
      expect(fetchMock).not.toHaveBeenCalled()
      ;(wrapper.element as HTMLElement).remove()
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: original })
    }
  })

  it('never invents a link through a proxy or tunnel; it names the port and keeps reload same-origin', async () => {
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/inspect-folder')) {
        return Promise.resolve({ mode: 'scratch', existing_workspaces: [] })
      }
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        port: 8443,
        providers: { claude: { name: 'claude', ok: true, auth: 'oauth', state: 'ready', detail: 'Ready' } },
      })
    })
    const original = window.location
    const reload = vi.fn()
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        ...original,
        origin: 'https://ciao.example.test',
        protocol: 'https:',
        hostname: 'ciao.example.test',
        host: 'ciao.example.test',
        port: '',
        reload,
      },
    })
    try {
      const wrapper = await mountLoginView()
      const fetchMock = vi.fn(async () => ({ ok: false }))
      vi.stubGlobal('fetch', fetchMock)
      await wrapper.get('#setup-advanced-toggle').trigger('click')
      await wrapper.get('#setup-port').setValue('9443')
      await wrapper.get('#setup-password').setValue('hunter2')
      await wrapper.get('#setup-password-confirm').setValue('hunter2')
      mockApiPost.mockResolvedValue({ ok: true })
      await wrapper.get('form').trigger('submit.prevent')
      await flushPromises()

      expect(wrapper.find('.restart-open').exists()).toBe(false)
      expect(wrapper.get('.restart-heading').text()).toBe('Ciaobot is restarting on port 9443')
      expect(wrapper.text()).toContain('This page is served through https://ciao.example.test')
      expect(wrapper.text()).toContain('point it at port 9443')
      expect(wrapper.text()).toContain('When it starts, log in with the password you just set.')
      expect(wrapper.text()).toContain('start Ciaobot from a terminal')
      await wrapper.get('.restart-reload').trigger('click')
      expect(reload).toHaveBeenCalledTimes(1)
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: original })
    }
  })

  it('lets the Mac app reconnect when setup changes the port', async () => {
    const globals = globalThis as Record<string, unknown>
    globals.__CIAOBOT_DESKTOP__ = true
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/inspect-folder')) {
        return Promise.resolve({ mode: 'scratch', existing_workspaces: [] })
      }
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        port: 8443,
        providers: { claude: { name: 'claude', ok: true, auth: 'oauth', state: 'ready', detail: 'Ready' } },
      })
    })
    const wrapper = await mountLoginView()
    const fetchMock = vi.fn(async () => ({ ok: false }))
    vi.stubGlobal('fetch', fetchMock)
    await wrapper.get('#setup-advanced-toggle').trigger('click')
    await wrapper.get('#setup-port').setValue('9443')
    await wrapper.get('#setup-password').setValue('hunter2')
    await wrapper.get('#setup-password-confirm').setValue('hunter2')
    mockApiPost.mockResolvedValue({ ok: true })
    await wrapper.get('form').trigger('submit.prevent')
    await flushPromises()

    expect(wrapper.get('.restart-heading').text()).toBe('Ciaobot is restarting on port 9443')
    expect(wrapper.text()).toContain('This app reconnects when the engine is ready.')
    expect(wrapper.text()).toContain('When it starts, log in with the password you just set.')
    expect(wrapper.text()).not.toContain('Keep the terminal')
    expect(wrapper.find('.restart-open').exists()).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })


  it('gives generic guidance and no poll when setup status has no valid engine port', async () => {
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/inspect-folder')) {
        return Promise.resolve({ mode: 'scratch', existing_workspaces: [] })
      }
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        port: undefined,
        providers: { claude: { name: 'claude', ok: true, auth: 'oauth', state: 'ready', detail: 'Ready' } },
      })
    })
    const wrapper = await mountLoginView()
    const fetchMock = vi.fn(async () => ({ ok: false }))
    vi.stubGlobal('fetch', fetchMock)
    await wrapper.get('#setup-password').setValue('hunter2')
    await wrapper.get('#setup-password-confirm').setValue('hunter2')
    mockApiPost.mockResolvedValue({ ok: true })
    await wrapper.get('form').trigger('submit.prevent')
    await flushPromises()

    // The visible default is not sent as a silent port change: omitting
    // `port` leaves the server on config.pwa_port.
    expect(mockApiPost).toHaveBeenCalledWith('/api/setup/finish', {
      workspace: '~/Ciaobot',
      workspace_name: 'personal',
      python: undefined,
      password: 'hunter2',
      provider: 'claude',
      restart: true,
    })
    expect(mockApiPost.mock.calls[0][1]).not.toHaveProperty('port')

    expect(wrapper.get('.restart-heading').text()).toBe('Ciaobot is restarting')
    expect(wrapper.text()).toContain('Open Ciaobot at its usual address.')
    expect(wrapper.text()).toContain('If you changed the port, use the new port')
    expect(wrapper.text()).toContain('When it starts, log in with the password you just set.')
    expect(wrapper.find('.restart-open').exists()).toBe(false)
    expect(wrapper.find('.restart-recovery').exists()).toBe(false)
    // An unknown engine port must never become an unchanged same-origin poll.
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('sends an explicitly edited port even when status reported none', async () => {
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/inspect-folder')) {
        return Promise.resolve({ mode: 'scratch', existing_workspaces: [] })
      }
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        port: undefined,
        providers: { claude: { name: 'claude', ok: true, auth: 'oauth', state: 'ready', detail: 'Ready' } },
      })
    })
    const wrapper = await mountLoginView()
    const fetchMock = vi.fn(async () => ({ ok: false }))
    vi.stubGlobal('fetch', fetchMock)
    await wrapper.get('#setup-advanced-toggle').trigger('click')
    await wrapper.get('#setup-port').setValue('9443')
    await wrapper.get('#setup-password').setValue('hunter2')
    await wrapper.get('#setup-password-confirm').setValue('hunter2')
    mockApiPost.mockResolvedValue({ ok: true })
    await wrapper.get('form').trigger('submit.prevent')
    await flushPromises()

    expect(mockApiPost).toHaveBeenCalledWith('/api/setup/finish', {
      workspace: '~/Ciaobot',
      workspace_name: 'personal',
      port: 9443,
      python: undefined,
      password: 'hunter2',
      provider: 'claude',
      restart: true,
    })
    expect(wrapper.get('.restart-heading').text()).toBe('Ciaobot is restarting')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects a chosen port outside 1..65535 and validates the input boundaries', async () => {
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/inspect-folder')) {
        return Promise.resolve({ mode: 'scratch', existing_workspaces: [] })
      }
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        port: 8443,
        providers: { claude: { name: 'claude', ok: true, auth: 'oauth', state: 'ready', detail: 'Ready' } },
      })
    })
    const wrapper = await mountLoginView()
    await wrapper.get('#setup-advanced-toggle').trigger('click')
    const input = wrapper.get('#setup-port')
    expect(input.attributes('min')).toBe('1')
    expect(input.attributes('max')).toBe('65535')
    expect(input.attributes('step')).toBe('1')
    expect(input.attributes('inputmode')).toBe('numeric')
    expect(wrapper.text()).toContain('Ports 1–1023 usually need administrator rights')
    await wrapper.get('#setup-password').setValue('hunter2')
    await wrapper.get('#setup-password-confirm').setValue('hunter2')

    await input.setValue('1')
    expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeUndefined()
    await input.setValue('65535')
    expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeUndefined()

    await input.setValue('0')
    expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('Use a whole number from 1 to 65535.')
    await input.setValue('65536')
    expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeDefined()
    await input.setValue('1.5')
    expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeDefined()
    expect(mockApiPost).not.toHaveBeenCalled()
  })

  it('keeps the last valid engine port when a later status answer is malformed', async () => {
    vi.useFakeTimers()
    let statusPort: number | undefined = 9123
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/inspect-folder')) {
        return Promise.resolve({ mode: 'scratch', existing_workspaces: [] })
      }
      return Promise.resolve({
        configured: false,
        bootstrap: true,
        mode: 'bootstrap',
        port: statusPort,
        providers: { claude: { name: 'claude', ok: true, auth: 'oauth', state: 'ready', detail: 'Ready' } },
      })
    })
    const wrapper = await mountLoginView()
    await wrapper.get('#setup-advanced-toggle').trigger('click')
    expect((wrapper.get('#setup-port').element as HTMLInputElement).value).toBe('9123')

    statusPort = 70000
    await vi.advanceTimersByTimeAsync(2100)
    await flushPromises()
    expect((wrapper.get('#setup-port').element as HTMLInputElement).value).toBe('9123')

    // The retained 9123 (not an unknown port) classifies the changed choice
    // through this mediated page; it never falls back to unchanged polling.
    const fetchMock = vi.fn(async () => ({ ok: false }))
    vi.stubGlobal('fetch', fetchMock)
    await wrapper.get('#setup-port').setValue('9443')
    await wrapper.get('#setup-password').setValue('hunter2')
    await wrapper.get('#setup-password-confirm').setValue('hunter2')
    mockApiPost.mockResolvedValue({ ok: true })
    await wrapper.get('form').trigger('submit.prevent')
    await flushPromises()
    expect(wrapper.text()).toContain('This page is served through')
    expect(fetchMock).not.toHaveBeenCalled()
  })


  it('polls setup status after finishing and shows the login form once setup ends', async () => {
    mockApiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/setup/inspect-folder')) {
        return Promise.resolve({ mode: 'scratch', existing_workspaces: [] })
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
        return Promise.resolve({ mode: 'scratch', existing_workspaces: [] })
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
        return Promise.resolve({ mode: 'scratch', existing_workspaces: [] })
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
        return Promise.resolve({ mode: 'scratch', existing_workspaces: [] })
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
          return Promise.resolve({ mode: 'scratch', existing_workspaces: [], ...extra })
        }
        return Promise.resolve({ configured: false, bootstrap: true, mode: 'bootstrap', providers: {} })
      })
    }
    mockInspect({ cloud_sync_warning: '~/Dropbox/ws is inside Dropbox. Sync apps can make conflicted copies.' })
    const warned = await mountLoginView()
    const note = warned.find('#setup-workspace-cloud-warning')
    expect(note.exists()).toBe(true)
    expect(note.text()).toContain('inside Dropbox')

    mockInspect({})
    const plain = await mountLoginView()
    expect(plain.find('#setup-workspace-cloud-warning').exists()).toBe(false)
  })

  it('shows the macOS access note for a protected folder', async () => {
    const mockInspect = (extra: Record<string, unknown>) => {
      mockApiGet.mockImplementation((path: string) => {
        if (path.startsWith('/api/setup/inspect-folder')) {
          return Promise.resolve({ mode: 'scratch', existing_workspaces: [], ...extra })
        }
        return Promise.resolve({ configured: false, bootstrap: true, mode: 'bootstrap', providers: {} })
      })
    }
    mockInspect({ macos_access_note: 'macOS asks to let "Ciaobot Server" access your Documents folder.' })
    const noted = await mountLoginView()
    const note = noted.find('#setup-workspace-macos-access-note')
    expect(note.exists()).toBe(true)
    expect(note.text()).toContain('Ciaobot Server')

    mockInspect({})
    const plain = await mountLoginView()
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
        expect(wrapper.get('.login-host-status').text()).toContain('Settings → Access & devices → PWA password')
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
