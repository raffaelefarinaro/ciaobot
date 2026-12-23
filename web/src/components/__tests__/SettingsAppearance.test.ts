// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import SettingsAppearance from '../settings/SettingsAppearance.vue'
import { api } from '../../lib/api'
import { applyAppearanceSettings } from '../../composables/useAppearanceSettings'
import { COLOR_THEMES } from '../../lib/colorThemes'

const engine = { theme: 'dark' as const, color_theme: 'default', custom_themes: {}, font_scale: 1.2, revision: 'r0' }

beforeEach(() => {
  applyAppearanceSettings(engine)
  vi.spyOn(api, 'get').mockResolvedValue(engine)
})

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
  document.documentElement.removeAttribute('data-body-font')
  document.documentElement.removeAttribute('data-color-theme')
  document.documentElement.removeAttribute('style')
  document.documentElement.classList.remove('theme-light')
})

function radios(wrapper: ReturnType<typeof mount>) {
  return wrapper.findAll('[role="radiogroup"][aria-label="Colour theme"] [role="radio"]')
}

describe('SettingsAppearance', () => {
  it('leaves the body font and text contrast to the theme', async () => {
    const wrapper = mount(SettingsAppearance)
    await flushPromises()
    expect(wrapper.findAll('[role="radiogroup"]').map((g) => g.attributes('aria-label'))).toEqual(['Colour theme'])
  })

  it('saves the last choice made while a save is pending and keeps focus on it', async () => {
    let resolveFirst!: (value: unknown) => void
    const patch = vi.spyOn(api, 'patch')
      .mockReturnValueOnce(new Promise((r) => { resolveFirst = r }))
      .mockResolvedValue({ ...engine, color_theme: 'default', revision: 'r2' })
    const wrapper = mount(SettingsAppearance, { attachTo: document.body })
    await flushPromises()
    await radios(wrapper)[1].trigger('click')
    await radios(wrapper)[0].trigger('keydown', { key: 'ArrowLeft' })
    expect(patch).toHaveBeenCalledTimes(1)
    resolveFirst({ ...engine, color_theme: 'solarized', revision: 'r1' })
    await flushPromises()
    expect(patch).toHaveBeenCalledTimes(2)
    expect(patch).toHaveBeenLastCalledWith('/api/settings/appearance', { color_theme: 'default', revision: 'r1' })
    expect(radios(wrapper)[0].attributes('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(radios(wrapper)[0].element)
    wrapper.unmount()
  })

  it('follows the radio keyboard pattern: one tab stop, arrows select, Home/End jump', async () => {
    const patch = vi.spyOn(api, 'patch').mockResolvedValue({ ...engine, color_theme: 'solarized', revision: 'r1' })
    const wrapper = mount(SettingsAppearance, { attachTo: document.body })
    await flushPromises()
    expect(radios(wrapper).slice(0, 2).map((b) => b.attributes('tabindex'))).toEqual(['0', '-1'])
    await radios(wrapper)[0].trigger('keydown', { key: 'ArrowRight' })
    await flushPromises()
    expect(patch).toHaveBeenCalledWith('/api/settings/appearance', { color_theme: 'solarized', revision: 'r0' })
    expect(document.activeElement).toBe(radios(wrapper)[1].element)
    expect(radios(wrapper).slice(0, 2).map((b) => b.attributes('tabindex'))).toEqual(['-1', '0'])
    await radios(wrapper)[1].trigger('keydown', { key: 'Home' })
    expect(document.activeElement).toBe(radios(wrapper)[0].element)
    await radios(wrapper)[0].trigger('keydown', { key: 'End' })
    expect(document.activeElement).toBe(radios(wrapper).at(-1)!.element)
    wrapper.unmount()
  })

  it('shows a failed save in an alert', async () => {
    vi.spyOn(api, 'patch').mockRejectedValue(new Error('Appearance settings changed on another device. Reload and try again.'))
    const wrapper = mount(SettingsAppearance)
    await flushPromises()
    await radios(wrapper)[1].trigger('click')
    await flushPromises()
    expect(wrapper.find('[role="alert"]').text()).toContain('another device')
  })
})

describe('SettingsAppearance colour theme', () => {
  const themeRadios = (wrapper: ReturnType<typeof mount>) =>
    wrapper.findAll('[role="radiogroup"][aria-label="Colour theme"] [role="radio"]')

  it('lists every theme by name with the engine value checked and a preview in the showing mode', async () => {
    const wrapper = mount(SettingsAppearance)
    await flushPromises()
    const buttons = themeRadios(wrapper)
    expect(buttons.map((b) => b.text())).toEqual(COLOR_THEMES.map((theme) => theme.label))
    expect(buttons.map((b) => b.attributes('aria-checked')).filter((v) => v === 'true')).toHaveLength(1)
    expect(buttons[0].attributes('aria-checked')).toBe('true')
    const nord = buttons[COLOR_THEMES.findIndex((theme) => theme.id === 'nord')]
    expect(nord.findAll('.theme-window')).toHaveLength(1)
    expect(nord.find('.theme-window').attributes('style')).toMatch(/background:\s*(#2e3440|rgb\(46, 52, 64\))/)
  })

  it('patches color_theme with the current revision and paints the palette', async () => {
    const patch = vi.spyOn(api, 'patch').mockResolvedValue({ ...engine, color_theme: 'nord', revision: 'r1' })
    const wrapper = mount(SettingsAppearance)
    await flushPromises()
    const index = COLOR_THEMES.findIndex((theme) => theme.id === 'nord')
    await themeRadios(wrapper)[index].trigger('click')
    await flushPromises()
    expect(patch).toHaveBeenCalledWith('/api/settings/appearance', { color_theme: 'nord', revision: 'r0' })
    expect(themeRadios(wrapper)[index].attributes('aria-checked')).toBe('true')
    expect(document.documentElement.dataset.colorTheme).toBe('nord')
    expect(document.documentElement.style.getPropertyValue('--bg')).toBe('#2e3440')
  })

  it('lists the person\'s own themes after the built-in ones and offers to edit the selected one', async () => {
    const mine = { label: 'Mine', dark: { bg: '#101018', fg: '#e8e8f0' }, light: { bg: '#fdf6e3', fg: '#2b2b2b' } }
    const own = { ...engine, custom_themes: { 'custom-mine': mine }, revision: 'r1' }
    applyAppearanceSettings(own)
    vi.spyOn(api, 'get').mockResolvedValue(own)
    const wrapper = mount(SettingsAppearance, { attachTo: document.body })
    await flushPromises()
    const buttons = themeRadios(wrapper)
    expect(buttons.map((b) => b.text())).toEqual([...COLOR_THEMES.map((theme) => theme.label), 'Mine'])
    const actions = () => wrapper.findAll('.colour-theme-actions button').map((b) => b.text())
    expect(actions()).toEqual(['New theme…'])
    applyAppearanceSettings({ ...own, color_theme: 'custom-mine', revision: 'r2' })
    await flushPromises()
    expect(themeRadios(wrapper).at(-1)!.attributes('aria-checked')).toBe('true')
    expect(document.documentElement.style.getPropertyValue('--bg')).toBe('#101018')
    expect(actions()).toEqual(['New theme…', 'Edit theme…'])
    await wrapper.findAll('.colour-theme-actions button')[1].trigger('click')
    await flushPromises()
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('Edit theme')
    wrapper.unmount()
    document.body.innerHTML = ''
    applyAppearanceSettings({ ...engine, revision: 'r3' })
  })

  it('stops offering a new theme at the limit and says why', async () => {
    const mine = { label: 'Mine', dark: { bg: '#101018', fg: '#e8e8f0' }, light: { bg: '#fdf6e3', fg: '#2b2b2b' } }
    const full = { ...engine, custom_themes: Object.fromEntries(Array.from({ length: 24 }, (_, n) => [`custom-t${n}`, mine])), revision: 'r1' }
    applyAppearanceSettings(full)
    vi.spyOn(api, 'get').mockResolvedValue(full)
    const wrapper = mount(SettingsAppearance)
    await flushPromises()
    expect(wrapper.find('.colour-theme-actions button').attributes('disabled')).toBeDefined()
    expect(wrapper.find('.colour-theme-actions').text()).toContain('up to 24 of your own themes')
    applyAppearanceSettings({ ...engine, revision: 'r2' })
  })

  it('shows a failed save in an alert and keeps the engine value', async () => {
    vi.spyOn(api, 'patch').mockRejectedValue(new Error('Appearance settings changed on another device. Reload and try again.'))
    const wrapper = mount(SettingsAppearance)
    await flushPromises()
    await themeRadios(wrapper)[2].trigger('click')
    await flushPromises()
    expect(wrapper.find('[role="alert"]').text()).toContain('another device')
    expect(themeRadios(wrapper)[0].attributes('aria-checked')).toBe('true')
  })
})
