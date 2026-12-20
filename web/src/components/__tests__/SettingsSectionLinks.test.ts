// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { createApp, defineComponent, h, nextTick } from 'vue'
import { installI18n, languagePreference, t } from '../../i18n'
import { api } from '../../lib/api'
import SettingsView from '../SettingsView.vue'
import { useProjectStore } from '../../stores/projects'

afterEach(() => {
  vi.restoreAllMocks()
})

async function mountSettings(routines?: unknown, tab = '') {
  setActivePinia(createPinia())
  useProjectStore().activeWorkspace = 'work'
  const stub = defineComponent({ render: () => h('div') })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/settings', component: stub },
      { path: '/settings/:tab', component: stub },
    ],
  })
  await router.push(`/settings${tab}`)
  await router.isReady()
  vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
    if (url === '/api/settings/routines' && routines) return routines as never
    if (url === '/api/package/status') {
      return { current_version: '2.0.0', update_available: false } as never
    }
    if (url === '/api/workspaces') {
      return {
        workspaces: ['personal', 'work'].map(name => ({
          name, vault_root: name, default_provider: 'claude', color: 'pink',
        })),
        active: 'work',
        primary: 'personal',
        provider_options: [{ value: 'claude', label: 'Claude' }],
      } as never
    }
    throw new Error('Unrelated settings data unavailable in this test')
  })
  const wrapper = mount(SettingsView, {
    attachTo: document.body,
    global: { plugins: [router], stubs: { Teleport: true } },
  })
  await flushPromises()
  await nextTick()
  await nextTick()
  return { wrapper, router }
}

it('keeps the same deep links when Settings opens in a different language', async () => {
  const app = createApp({ render: () => null })
  app.use(installI18n).mount(document.createElement('div'))
  languagePreference.value = 'it'
  await vi.dynamicImportSettled()
  const { wrapper } = await mountSettings(undefined, '#settings-open-source')
  try {
    const guide = t('What can Ciaobot do?')
    expect(guide).not.toBe('What can Ciaobot do?')
    expect(wrapper.get('#settings-what-can-ciaobot-do').text()).toContain(guide)
    expect(wrapper.get('#settings-open-source').text()).toContain(t('Open source'))
  } finally {
    languagePreference.value = 'auto'
    wrapper.unmount()
    app.unmount()
  }
})

it('links to the feature guide and suggests asking in a chat', async () => {
  const { wrapper } = await mountSettings(undefined, '#settings-open-source')
  try {
    const section = wrapper.find('#settings-what-can-ciaobot-do')
    expect(section.text()).toContain('Ask Ciaobot “What can you do?” in any chat')
    const link = section.find('a')
    expect(link.attributes('href')).toBe('https://www.raffaelefarinaro.com/ciaobot/features.html')
    expect(link.attributes('target')).toBe('_blank')
    expect(link.attributes('rel')).toContain('noopener')
    const companions = section.findAll('a')[1]
    expect(companions.attributes('href')).toBe('https://www.raffaelefarinaro.com/ciaobot/companions.html')
    expect(companions.attributes('target')).toBe('_blank')
  } finally {
    wrapper.unmount()
  }
})

it('gives Keyboard shortcuts the same labelled section heading as its neighbours', async () => {
  const { wrapper } = await mountSettings(undefined, '#settings-keyboard-shortcuts')
  try {
    const heading = wrapper.get('#keyboard-shortcuts-title')
    expect(heading.element.tagName).toBe('H2')
    expect(heading.classes()).toContain('section-title')
    const section = wrapper.get('section[aria-labelledby="keyboard-shortcuts-title"]')
    expect(section.classes()).toContain('card')
    expect(section.element.querySelector('h2#keyboard-shortcuts-title')).not.toBeNull()
  } finally {
    wrapper.unmount()
  }
})

it('starts shortcut bindings collapsed and lets the user expand them', async () => {
  const { wrapper } = await mountSettings(undefined, '#settings-keyboard-shortcuts')
  try {
    const disclosure = wrapper.get('.shortcut-disclosure')
    expect((disclosure.element as HTMLDetailsElement).open).toBe(false)
    await disclosure.get('summary').trigger('click')
    expect((disclosure.element as HTMLDetailsElement).open).toBe(true)
    expect(disclosure.find('.shortcut-setting-list').exists()).toBe(true)
  } finally {
    wrapper.unmount()
  }
})

it('leaves computer-only sections off General on a phone', async () => {
  vi.stubGlobal('innerWidth', 390)
  const descriptor = Object.getOwnPropertyDescriptor(navigator, 'userAgent')
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
  })
  try {
    const { wrapper } = await mountSettings()
    try {
      expect(wrapper.find('#settings-keyboard-shortcuts').exists()).toBe(false)
      expect(wrapper.text()).not.toContain('Start at sign-in')
      const entries = wrapper.findAll('.settings-nav-item > span:first-of-type').map(item => item.text())
      expect(entries).not.toContain('Keyboard shortcuts')
      expect(entries).toContain('Appearance')
    } finally {
      wrapper.unmount()
    }
  } finally {
    vi.unstubAllGlobals()
    if (descriptor) Object.defineProperty(navigator, 'userAgent', descriptor)
    else delete (navigator as unknown as Record<string, unknown>).userAgent
  }
})
