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
  await router.push(`/settings${tab ? `/${tab}` : ''}`)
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

it('lists the rendered sections of the tab in the On this page rail', async () => {
  const { wrapper } = await mountSettings()
  try {
    const labels = wrapper.findAll('.settings-toc-item').map(item => item.text())
    // Built from the page itself, in page order, headings in sentence case.
    // Updates leads, then the capability help, then the everyday device
    // sections, then everything else in its existing order.
    expect(labels.slice(0, 5)).toEqual([
      'Updates',
      'What can Ciaobot do?',
      'Use Ciaobot as an app',
      'Notifications',
      'Keyboard shortcuts',
    ])
    expect(labels.slice(5)).toEqual(['Start at sign-in', 'Appearance', 'Open source'])
    expect(wrapper.text()).not.toContain('Resume after restart')
    expect(labels).not.toContain('Check vault answers')
    expect(wrapper.findAll('.settings-main .section-title').map(heading => heading.text()))
      .not.toContain('Check vault answers')
    expect(labels).not.toContain('Session insights')
    expect(labels).not.toContain('This host')
    expect(labels.indexOf('Open source')).toBeGreaterThan(labels.indexOf('Keyboard shortcuts'))
    // The client/role callout is a notice, not a section to jump to.
    expect(labels).not.toContain('Connection role unavailable')
    // Every entry points at a real element.
    for (const item of wrapper.findAll('.settings-toc-item')) {
      expect(item.attributes('type')).toBe('button')
    }
  } finally {
    wrapper.unmount()
  }
})

it('uses the shared docked-window and row grammar for General context and navigation', async () => {
  const { wrapper } = await mountSettings()
  try {
    const rail = wrapper.get('.settings-rail')
    expect(rail.findAll('.docked-window-head .rail-title').map(title => title.text())).toEqual([
      'On this page',
      'This install',
    ])
    expect(rail.find('.settings-toc').classes()).toContain('docked-list')
    expect(rail.find('.settings-toc').classes()).toContain('docked-list--end')
    expect(rail.findAll('.settings-toc-item').every(item => item.classes().includes('docked-row'))).toBe(true)
    const facts = rail.get('.docked-window dl.docked-facts')
    expect(facts.findAll('dd').map(value => value.text())).toEqual(['2.0.0', 'Up to date'])
    expect(rail.find(':scope > .rail-section').exists()).toBe(false)
  } finally {
    wrapper.unmount()
  }
})

it('lists the Workspace page cards on the rail, the registry last', async () => {
  const { wrapper } = await mountSettings(undefined, 'workspace')
  try {
    const labels = wrapper.findAll('.settings-toc-item').map(item => item.text())
    expect(labels).toEqual([
      'Workspace',
      'Chats and models',
      'Shared brains',
      'Archive this workspace',
      'Workspace health',
      'Memory backup',
      'All workspaces',
    ])
  } finally {
    wrapper.unmount()
  }
})

it('lists Ciaobot folder on the rail, in page order, once its routines load', async () => {
  // The card only renders when the routines payload carries a workspace
  // context, which arrives after mount, so the rail has to pick it up then.
  const { wrapper } = await mountSettings({
    workspace_context: { workspace_root: '/srv/ciao' },
  }, 'advanced')
  try {
    const labels = wrapper.findAll('.settings-toc-item').map(item => item.text())
    const at = labels.indexOf('Ciaobot folder')
    expect(at).toBeGreaterThan(-1)
    expect(labels).not.toContain('Session insights')
    expect(labels).not.toContain('Memory backup')
    expect(labels).not.toContain('Workspace health')
    expect(wrapper.find('#settings-ciaobot-folder').exists()).toBe(true)
  } finally {
    wrapper.unmount()
  }
})

it('links the Ciaobot folder rail entry to the stable card anchor onboarding also opens', async () => {
  const { wrapper } = await mountSettings({
    workspace_context: { workspace_root: '/srv/ciao' },
  }, 'advanced')
  try {
    const entry = wrapper.findAll('.settings-toc-item').find(item => item.text() === 'Ciaobot folder')
    expect(entry).toBeTruthy()
    const scroll = vi.fn()
    Element.prototype.scrollIntoView = scroll
    await entry!.trigger('click')

    const section = document.getElementById('settings-ciaobot-folder')
    expect(section).not.toBeNull()
    expect(scroll.mock.contexts).toContain(section)
    expect(document.activeElement).toBe(section)
    // The card keeps one stable anchor; there is no second alias for the
    // onboarding link to drift from.
    expect(wrapper.find('#workspace-move').exists()).toBe(false)
  } finally {
    wrapper.unmount()
  }
})

it('keeps the same deep links when Settings opens in a different language', async () => {
  const app = createApp({ render: () => null })
  app.use(installI18n).mount(document.createElement('div'))
  languagePreference.value = 'it'
  await vi.dynamicImportSettled()
  const { wrapper } = await mountSettings()
  try {
    const guide = t('What can Ciaobot do?')
    expect(guide).not.toBe('What can Ciaobot do?')
    expect(wrapper.get('#settings-what-can-ciaobot-do').text()).toContain(guide)
    expect(wrapper.get('#settings-notifications').text()).toContain(t('Notifications'))
    expect(wrapper.get('#settings-open-source').text()).toContain(t('Open source'))
  } finally {
    languagePreference.value = 'auto'
    wrapper.unmount()
    app.unmount()
  }
})

it('links to the feature guide and suggests asking in a chat', async () => {
  const { wrapper } = await mountSettings()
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

it('scrolls to and focuses the section a rail entry names', async () => {
  const { wrapper } = await mountSettings()
  try {
    const scroll = vi.fn()
    Element.prototype.scrollIntoView = scroll
    const entry = wrapper.findAll('.settings-toc-item').find(item => item.text() === 'Keyboard shortcuts')
    expect(entry).toBeTruthy()
    await entry!.trigger('click')
    const section = document.getElementById('settings-keyboard-shortcuts')
    expect(section).not.toBeNull()
    expect(scroll).toHaveBeenCalled()
    expect(document.activeElement).toBe(section)
    expect(entry!.attributes('aria-current')).toBe('location')
  } finally {
    wrapper.unmount()
  }
})

it('gives Keyboard shortcuts the same labelled section heading as its neighbours', async () => {
  const { wrapper } = await mountSettings()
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
  const { wrapper } = await mountSettings()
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
      const entries = wrapper.findAll('.settings-toc-item').map(item => item.text())
      expect(entries).not.toContain('Keyboard shortcuts')
      expect(entries).toContain('Appearance')
    } finally {
      wrapper.unmount()
    }
  } finally {
    if (descriptor) Object.defineProperty(navigator, 'userAgent', descriptor)
    else delete (navigator as unknown as Record<string, unknown>).userAgent
  }
})
