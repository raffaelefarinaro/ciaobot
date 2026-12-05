// @vitest-environment jsdom
// Settings → Providers offers the same model pickers as the chat composer, so
// a model reads the same everywhere: a readable name, the raw id in the
// option's data and tooltip, and a badge from the namespace the id itself
// states.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h, nextTick } from 'vue'
import { modelDisplayName } from '../../lib/modelLabels'
import { sectionsFromModelsResponse } from '../../lib/modelSections'
import type { ModelsResponse, ProviderDescriptor } from '../../lib/types'

// A namespaced id, the shape opencode's catalog carries.
const NAMESPACED = 'openai/gpt-5.6-luna'

// The sentinel the picker stores while a provider's default is "unset".
const DEFAULT_SELECTION = '__ciao_default_model__'

const state = vi.hoisted(() => ({
  models: null as unknown,
  routines: null as unknown,
  codexDisabled: false,
}))

vi.mock('../../lib/api', () => {
  const get = vi.fn((rawPath: string) => {
    // Keyed by route, so a query string must not miss the fixture.
    const path = rawPath.split('?')[0]
    if (path === '/api/models') return Promise.resolve(state.models)
    if (path === '/api/settings/routines') return Promise.resolve(state.routines)
    if (path === '/api/settings/providers') {
      return Promise.resolve({
        connections: {
          codex: {
            name: 'codex', label: 'Codex', ok: false, command: '',
            auth: 'unknown', state: state.codexDisabled ? 'disabled' : 'not_installed',
          },
          claude: {
            name: 'claude',
            ok: true,
            auth: 'oauth',
            state: 'ready',
            command: 'claude auth login',
            version: '2.1.205 (Claude Code)',
            label: 'Claude Code',
          },
          opencode: {
            name: 'opencode',
            ok: true,
            auth: 'oauth',
            state: 'ready',
            command: 'opencode auth login',
            version: '2.0.16',
            label: 'opencode',
          },
        },
      })
    }
    if (path === '/api/workspaces') {
      return Promise.resolve({ workspaces: [], active: null, provider_options: [] })
    }
    return Promise.resolve({})
  })
  return {
    api: {
      get,
      post: vi.fn(() => Promise.resolve({})),
      patch: vi.fn(() => Promise.resolve({})),
      del: vi.fn(() => Promise.resolve({})),
    },
  }
})

const MODELS: ModelsResponse = {
  models: ['haiku', 'sonnet', 'opus'],
  default: 'sonnet',
  // The registry rows /api/models serves, in its order.
  providers: [
    { id: 'claude', label: 'Anthropic (via Claude Code)', short_label: 'Claude Code', capabilities: {} },
    { id: 'opencode', label: 'OpenCode', short_label: 'OpenCode', capabilities: {} },
  ] as ProviderDescriptor[],
  provider_models: { claude: ['haiku', 'sonnet', 'opus'], opencode: [NAMESPACED] },
  provider_defaults: { claude: 'sonnet', opencode: NAMESPACED },
  opencode_models: [NAMESPACED],
  backends: { claude: true, opencode: true },
  thinking_levels: {},
}

const ROUTINES = {
  model_options: { anthropic: ['haiku', 'sonnet', 'opus'] },
  provider_default_models: {},
}

const Stub = defineComponent({ render: () => h('div') })

beforeEach(() => {
  setActivePinia(createPinia())
  state.models = MODELS
  state.routines = ROUTINES
  state.codexDisabled = false
  vi.stubGlobal('IntersectionObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function mountModelsTab(): Promise<VueWrapper> {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/settings', component: Stub },
      { path: '/settings/:tab', component: Stub },
    ],
  })
  await router.push('/settings/providers')
  await router.isReady()
  const { default: SettingsView } = await import('../SettingsView.vue')
  const wrapper = mount(SettingsView, {
    attachTo: document.body,
    global: { plugins: [router], stubs: { Teleport: true } },
  })
  await flushPromises()
  await nextTick()
  return wrapper
}

/** One provider's row in the chat providers card. */
function providerRow(wrapper: VueWrapper, label: string) {
  const row = wrapper.findAll('.credential-row').find(
    (el) => el.find('.set-row-title').text() === label,
  )
  expect(row, `no provider row for ${label}`).toBeTruthy()
  return row!
}

/** The "Default model" picker of a provider row. */
function defaultModelTrigger(wrapper: VueWrapper, label: string) {
  const subrow = providerRow(wrapper, label).findAll('.set-subrow').find(
    (el) => el.find('.set-subrow-label').text() === 'Default model',
  )
  expect(subrow, `no default model row for ${label}`).toBeTruthy()
  return subrow!.get('.model-selector__trigger')
}

/** Open a provider's default model picker and return its options. */
async function openDefaultModelPicker(wrapper: VueWrapper, label: string) {
  await defaultModelTrigger(wrapper, label).trigger('click')
  await flushPromises()
  await nextTick()
  return wrapper.findAll('.model-selector__item')
}

function optionFor(items: ReturnType<VueWrapper['findAll']>, model: string) {
  const option = items.find((el) => el.attributes('data-model') === model)
  expect(option, `no option for ${model}`).toBeTruthy()
  return option!
}

/** The ids a picker trigger is named by, resolved to their text. */
function triggerNameParts(trigger: ReturnType<VueWrapper['get']>): string[] {
  return (trigger.attributes('aria-labelledby') || '')
    .split(' ')
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent?.trim() ?? `<missing ${id}>`)
}

describe('Settings → Providers picker names', () => {
  it('can disable a missing CLI and re-enable it from its inactive row', async () => {
    const { api } = await import('../../lib/api')
    const wrapper = await mountModelsTab()
    try {
      const row = providerRow(wrapper, 'Codex')
      for (const action of ['disable', 'enable']) {
        vi.mocked(api.post).mockImplementationOnce(async () => {
          state.codexDisabled = action === 'disable'
          return { name: 'codex', label: 'Codex', state: state.codexDisabled ? 'disabled' : 'not_installed' }
        })
        await row.get(`[aria-label="${action === 'disable' ? 'Disable' : 'Enable'} Codex"]`).trigger('click')
        await flushPromises()
        expect(api.post).toHaveBeenCalledWith(`/api/settings/providers/codex/${action}`)
        expect(row.get('.provider-state').text()).toBe(state.codexDisabled ? 'Disabled' : 'Not installed')
        expect(row.text().includes('Verify')).toBe(!state.codexDisabled)
      }
    } finally {
      wrapper.unmount()
    }
  })
  it('names each picker trigger after its row label and the current value', async () => {
    const wrapper = await mountModelsTab()
    try {
      const row = providerRow(wrapper, 'Claude Code')
      const triggers = row.findAll('.model-selector__trigger')
      expect(triggers.length).toBeGreaterThanOrEqual(2)
      const names = triggers.map((t) => triggerNameParts(t))
      const value = (i: number) => triggers[i].get('.model-selector__label').text()
      expect(names[0]).toEqual(['Default model', value(0)])
      expect(names[1]).toEqual(['Session insights', value(1)])
    } finally {
      wrapper.unmount()
    }
  })
})

describe('Settings → Providers model names', () => {
  it('names a namespaced model the way the chat picker does', async () => {
    const wrapper = await mountModelsTab()
    try {
      const items = await openDefaultModelPicker(wrapper, 'opencode')
      const option = optionFor(items, NAMESPACED)

      expect(option.find('.model-selector__item-label').text()).toBe('GPT-5.6 Luna')
      // The same id reads the same in the chat picker, which builds its
      // sections from the same helper.
      const chat = sectionsFromModelsResponse(MODELS)
      const chatOpencode = chat.find((section) => section.key === 'opencode')
      expect(option.find('.model-selector__item-label').text()).toBe(
        chatOpencode?.modelLabels?.[NAMESPACED],
      )
      expect(modelDisplayName(NAMESPACED)).toBe('GPT-5.6 Luna')
    } finally {
      wrapper.unmount()
    }
  })

  it('keeps the raw id in the option data and tooltip', async () => {
    const wrapper = await mountModelsTab()
    try {
      const items = await openDefaultModelPicker(wrapper, 'opencode')
      const option = optionFor(items, NAMESPACED)

      expect(option.attributes('data-model')).toBe(NAMESPACED)
      expect(option.attributes('title')).toBe(NAMESPACED)
    } finally {
      wrapper.unmount()
    }
  })

  it('badges the provider namespace the id itself states', async () => {
    const wrapper = await mountModelsTab()
    try {
      const items = await openDefaultModelPicker(wrapper, 'opencode')
      const option = optionFor(items, NAMESPACED)

      expect(option.findAll('.model-selector__item-badge').map((el) => el.text())).toEqual([
        'openai',
      ])
      // The namespace is the id's own, never an inferred vendor.
      expect(option.text()).not.toContain('OpenAI')
    } finally {
      wrapper.unmount()
    }
  })

  it('keeps the Default entry reading Automatic, badged with the provider namespace', async () => {
    const wrapper = await mountModelsTab()
    try {
      const items = await openDefaultModelPicker(wrapper, 'opencode')
      const automatic = items.find((el) => el.attributes('data-section') === 'default')
      expect(automatic, 'no Default entry').toBeTruthy()

      expect(automatic!.find('.model-selector__item-label').text()).toBe('Automatic (GPT-5.6 Luna)')
      // The badge is the namespace the resolved model's id states, never the
      // raw id itself.
      expect(automatic!.findAll('.model-selector__item-badge').map((el) => el.text())).toEqual([
        'openai',
      ])
      // The option's own data is the sentinel Automatic stores.
      expect(automatic!.attributes('data-model')).toBe(DEFAULT_SELECTION)
      // And the closed picker says the same on its trigger.
      expect(defaultModelTrigger(wrapper, 'opencode').text()).toContain('Automatic (GPT-5.6 Luna)')
    } finally {
      wrapper.unmount()
    }
  })

  it('leaves a tier alias without a provider badge', async () => {
    const wrapper = await mountModelsTab()
    try {
      const items = await openDefaultModelPicker(wrapper, 'Claude Code')
      const option = optionFor(items, 'sonnet')

      expect(option.find('.model-selector__item-label').text()).toBe('Sonnet')
      expect(option.findAll('.model-selector__item-badge')).toHaveLength(0)
    } finally {
      wrapper.unmount()
    }
  })
})
