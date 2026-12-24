// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { computed, createApp } from 'vue'
import { installI18n, languagePreference } from '../i18n'
import { EXTENSION_SECTIONS, SETTINGS_NAV, SETTINGS_NAV_GROUPS, settingsTabLabel, settingsSection } from './settingsNav'

describe('settingsTabLabel', () => {
  it('updates existing navigation and tab headings when the language changes', async () => {
    const app = createApp({ render: () => null })
    installI18n(app)
    app.mount(document.createElement('div'))
    const previous = languagePreference.value
    const heading = computed(() => settingsTabLabel('/settings/workspace'))
    try {
      languagePreference.value = 'en'
      expect(heading.value).toBe('General')
      languagePreference.value = 'it'
      await vi.dynamicImportSettled()
      expect(heading.value).toBe('Generale')
      expect(SETTINGS_NAV.find(item => item.id === 'commands')?.label).toBe('Comandi con barra')
      expect(EXTENSION_SECTIONS[2].label).toBe('Comandi')
    } finally {
      languagePreference.value = previous
      app.unmount()
    }
  })

  it('names every settings tab by its sidebar label', () => {
    for (const item of SETTINGS_NAV) {
      expect(settingsTabLabel(item.to)).toBe(item.label)
    }
    expect(settingsTabLabel('/settings')).toBe('Appearance & language')
    expect(settingsTabLabel('/settings/providers')).toBe('Providers')
    expect(settingsTabLabel('/settings/workspace')).toBe('General')
  })

  it('falls back to Settings for an unknown or retired tab', () => {
    expect(settingsTabLabel('/settings/nope')).toBe('Settings')
    expect(settingsTabLabel('/settings/appearance')).toBe('Settings')
  })
})

describe('SETTINGS_NAV_GROUPS', () => {
  it('resolves every destination and legacy parent path to its focused section', () => {
    expect(SETTINGS_NAV_GROUPS.map(g => g.id)).toEqual(['preferences', 'tools', 'workspace', 'system', 'help'])
    for (const entry of SETTINGS_NAV) {
      const url = new URL(entry.to, 'https://example.test')
      expect(settingsSection(url.pathname, url.hash)).toBe(entry)
    }
    expect(settingsSection('/settings/workspace', '#new-workspace').id).toBe('workspaces')
    expect(settingsSection('/settings/extensions').id).toBe('skills')
    expect(settingsSection('/settings', '#install-app').id).toBe('devices')
    const targets = SETTINGS_NAV.map(i => i.to)
    expect(new Set(targets).size).toBe(targets.length)
  })

  it('no longer lists a separate Workspaces page or the per-kind extension pages', () => {
    const targets = SETTINGS_NAV.map(i => i.to)
    for (const retired of ['/settings/appearance', '/settings/access', '/settings/workspaces', '/settings/skills', '/settings/subagents', '/settings/commands', '/settings/mcp']) {
      expect(targets).not.toContain(retired)
    }
  })
})

describe('EXTENSION_SECTIONS', () => {
  it('orders the Extensions sections and names their anchors', () => {
    expect(EXTENSION_SECTIONS.map(s => [s.id, s.label])).toEqual([
      ['skills', 'Skills'],
      ['subagents', 'Subagents'],
      ['commands', 'Commands'],
      ['mcp', 'MCP servers'],
    ])
  })
})
