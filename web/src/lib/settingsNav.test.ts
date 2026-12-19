// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { computed, createApp } from 'vue'
import { installI18n, languagePreference } from '../i18n'
import { EXTENSION_SECTIONS, SETTINGS_NAV, SETTINGS_NAV_GROUPS, settingsTabLabel } from './settingsNav'

describe('settingsTabLabel', () => {
  it('updates existing navigation and tab headings when the language changes', async () => {
    const app = createApp({ render: () => null })
    installI18n(app)
    app.mount(document.createElement('div'))
    const previous = languagePreference.value
    const heading = computed(() => settingsTabLabel('/settings'))
    try {
      languagePreference.value = 'en'
      expect(heading.value).toBe('General')
      languagePreference.value = 'it'
      await vi.dynamicImportSettled()
      expect(heading.value).toBe('Generale')
      expect(SETTINGS_NAV[1].label).toBe('Dispositivi')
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
    expect(settingsTabLabel('/settings')).toBe('General')
    expect(settingsTabLabel('/settings/providers')).toBe('Providers')
    expect(settingsTabLabel('/settings/workspace')).toBe('Workspace')
  })

  it('falls back to Settings for an unknown or retired tab', () => {
    expect(settingsTabLabel('/settings/nope')).toBe('Settings')
    expect(settingsTabLabel('/settings/appearance')).toBe('Settings')
  })
})

describe('SETTINGS_NAV_GROUPS', () => {
  it('has six pages: four for Ciaobot, two for the active workspace', () => {
    expect(SETTINGS_NAV_GROUPS.map(g => g.id)).toEqual(['engine', 'workspace'])
    const [engine, workspace] = SETTINGS_NAV_GROUPS
    expect(engine.label).toBe('Ciaobot')
    expect(engine.items.map(i => [i.label, i.to])).toEqual([
      ['General', '/settings'],
      ['Devices', '/settings/devices'],
      ['Providers', '/settings/providers'],
      ['Advanced', '/settings/advanced'],
    ])
    expect(workspace.label).toBeNull()
    expect(workspace.items.map(i => [i.label, i.to])).toEqual([
      ['Workspace', '/settings/workspace'],
      ['Extensions', '/settings/extensions'],
    ])
    expect(SETTINGS_NAV).toHaveLength(6)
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
