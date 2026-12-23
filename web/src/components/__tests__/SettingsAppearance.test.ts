// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import SettingsAppearance from '../settings/SettingsAppearance.vue'
import { api } from '../../lib/api'
import { applyAppearanceSettings } from '../../composables/useAppearanceSettings'
import { COLOR_THEMES } from '../../lib/colorThemes'

const engine = { text_contrast: 'normal' as const, body_font: 'system' as const, theme: 'dark' as const, color_theme: 'default', custom_themes: {}, font_scale: 1.2, custom_colors: {}, revision: 'r0' }

beforeEach(() => {
  applyAppearanceSettings(engine)
  vi.spyOn(api, 'get').mockResolvedValue(engine)
})

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
  document.documentElement.removeAttribute('data-text-contrast')
  document.documentElement.removeAttribute('data-body-font')
  document.documentElement.removeAttribute('data-color-theme')
  document.documentElement.removeAttribute('style')
  document.documentElement.classList.remove('theme-light')
})

function radios(wrapper: ReturnType<typeof mount>) {
  return wrapper.findAll('[role="radiogroup"][aria-label="Text contrast"] [role="radio"]')
}

describe('SettingsAppearance', () => {
  it('renders Text contrast radios with the engine value checked', async () => {
    const wrapper = mount(SettingsAppearance)
    await flushPromises()
    const buttons = radios(wrapper)
    expect(buttons.map((b) => b.text())).toEqual(['Normal', 'Soft'])
    expect(buttons.map((b) => b.attributes('aria-checked'))).toEqual(['true', 'false'])
  })

  it('patches text_contrast with the current revision when Soft is clicked', async () => {
    const patch = vi.spyOn(api, 'patch').mockResolvedValue({ ...engine, text_contrast: 'soft', revision: 'r1' })
    const wrapper = mount(SettingsAppearance)
    await flushPromises()
    await radios(wrapper)[1].trigger('click')
    await flushPromises()
    expect(patch).toHaveBeenCalledWith('/api/settings/appearance', { text_contrast: 'soft', revision: 'r0' })
    expect(radios(wrapper).map((b) => b.attributes('aria-checked'))).toEqual(['false', 'true'])
  })

  it('saves the last choice made while a save is pending and keeps focus on it', async () => {
    let resolveFirst!: (value: unknown) => void
    const patch = vi.spyOn(api, 'patch')
      .mockReturnValueOnce(new Promise((r) => { resolveFirst = r }))
      .mockResolvedValue({ ...engine, text_contrast: 'normal', revision: 'r2' })
    const wrapper = mount(SettingsAppearance, { attachTo: document.body })
    await flushPromises()
    await radios(wrapper)[1].trigger('click')
    await radios(wrapper)[0].trigger('keydown', { key: 'ArrowLeft' })
    expect(patch).toHaveBeenCalledTimes(1)
    resolveFirst({ ...engine, text_contrast: 'soft', revision: 'r1' })
    await flushPromises()
    expect(patch).toHaveBeenCalledTimes(2)
    expect(patch).toHaveBeenLastCalledWith('/api/settings/appearance', { text_contrast: 'normal', revision: 'r1' })
    expect(radios(wrapper)[0].attributes('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(radios(wrapper)[0].element)
    wrapper.unmount()
  })

  it('follows the radio keyboard pattern: one tab stop, arrows select, Home/End jump', async () => {
    const patch = vi.spyOn(api, 'patch').mockResolvedValue({ ...engine, text_contrast: 'soft', revision: 'r1' })
    const wrapper = mount(SettingsAppearance, { attachTo: document.body })
    await flushPromises()
    expect(radios(wrapper).map((b) => b.attributes('tabindex'))).toEqual(['0', '-1'])
    await radios(wrapper)[0].trigger('keydown', { key: 'ArrowRight' })
    await flushPromises()
    expect(patch).toHaveBeenCalledWith('/api/settings/appearance', { text_contrast: 'soft', revision: 'r0' })
    expect(document.activeElement).toBe(radios(wrapper)[1].element)
    expect(radios(wrapper).map((b) => b.attributes('tabindex'))).toEqual(['-1', '0'])
    await radios(wrapper)[1].trigger('keydown', { key: 'Home' })
    expect(document.activeElement).toBe(radios(wrapper)[0].element)
    await radios(wrapper)[0].trigger('keydown', { key: 'End' })
    expect(document.activeElement).toBe(radios(wrapper)[1].element)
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

describe('SettingsAppearance body font', () => {
  const fontRadios = (wrapper: ReturnType<typeof mount>) =>
    wrapper.findAll('[role="radiogroup"][aria-label="Body font"] [role="radio"]')

  it('renders System, Serif and Mono with the engine value checked, each in its own face', async () => {
    const wrapper = mount(SettingsAppearance)
    await flushPromises()
    const buttons = fontRadios(wrapper)
    expect(buttons.map((b) => b.text())).toEqual(['System', 'Serif', 'Mono'])
    expect(buttons.map((b) => b.attributes('aria-checked'))).toEqual(['true', 'false', 'false'])
    expect(buttons.map((b) => b.attributes('style') ?? '')).toEqual([
      expect.stringContaining('--font-sans'),
      expect.stringContaining('--font-serif'),
      expect.stringContaining('--font-mono'),
    ])
  })

  it('patches body_font with the current revision when Serif is clicked', async () => {
    const patch = vi.spyOn(api, 'patch').mockResolvedValue({ ...engine, body_font: 'serif', revision: 'r1' })
    const wrapper = mount(SettingsAppearance)
    await flushPromises()
    await fontRadios(wrapper)[1].trigger('click')
    await flushPromises()
    expect(patch).toHaveBeenCalledWith('/api/settings/appearance', { body_font: 'serif', revision: 'r0' })
    expect(fontRadios(wrapper).map((b) => b.attributes('aria-checked'))).toEqual(['false', 'true', 'false'])
    expect(document.documentElement.dataset.bodyFont).toBe('serif')
  })

  it('shows a failed save in an alert', async () => {
    vi.spyOn(api, 'patch').mockRejectedValue(new Error('Appearance settings changed on another device. Reload and try again.'))
    const wrapper = mount(SettingsAppearance)
    await flushPromises()
    await fontRadios(wrapper)[2].trigger('click')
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

  it('says when custom colours replace the theme in the showing mode', async () => {
    const both = { ...engine, color_theme: 'nord', custom_colors: { dark: { bg: '#101018', fg: '#e8e8f0' } }, revision: 'r1' }
    applyAppearanceSettings(both)
    vi.spyOn(api, 'get').mockResolvedValue(both)
    const wrapper = mount(SettingsAppearance)
    await flushPromises()
    expect(wrapper.text()).toContain('Your custom colours replace the colour theme while they are on.')
    applyAppearanceSettings({ ...both, custom_colors: {}, revision: 'r2' })
    await flushPromises()
    expect(wrapper.text()).not.toContain('replace the colour theme')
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

describe('SettingsAppearance custom colours', () => {
  const customRow = (wrapper: ReturnType<typeof mount>) =>
    wrapper.findAll('.setting-row').find((row) => row.text().includes('Custom colours'))!

  it('opens the dialog from Customise… and hides Reset without custom colours', async () => {
    const wrapper = mount(SettingsAppearance, { attachTo: document.body })
    await flushPromises()
    const row = customRow(wrapper)
    expect(row.text()).toContain('Choose your own background and text colours.')
    expect(row.findAll('button').map((b) => b.text())).toEqual(['Customise…'])
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    await row.find('button').trigger('click')
    await flushPromises()
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
    wrapper.unmount()
    document.body.innerHTML = ''
  })

  it('shows Reset only with custom colours and patches an empty map', async () => {
    const withColors = { ...engine, custom_colors: { dark: { bg: '#101018', fg: '#e8e8f0' } }, revision: 'r1' }
    applyAppearanceSettings(withColors)
    vi.spyOn(api, 'get').mockResolvedValue(withColors)
    const patch = vi.spyOn(api, 'patch').mockResolvedValue({ ...engine, revision: 'r2' })
    const wrapper = mount(SettingsAppearance)
    await flushPromises()
    const row = customRow(wrapper)
    expect(row.text()).toContain('Using your own colours for the dark theme.')
    await row.findAll('button')[1].trigger('click')
    await flushPromises()
    expect(patch).toHaveBeenCalledWith('/api/settings/appearance', { custom_colors: {}, revision: 'r1' })
    expect(customRow(wrapper).findAll('button').map((b) => b.text())).toEqual(['Customise…'])
  })

  it('explains that Soft has no effect while custom colours are on for this theme', async () => {
    const withColors = { ...engine, text_contrast: 'soft' as const, custom_colors: { dark: { bg: '#101018', fg: '#e8e8f0' } }, revision: 'r1' }
    applyAppearanceSettings(withColors)
    vi.spyOn(api, 'get').mockResolvedValue(withColors)
    const wrapper = mount(SettingsAppearance)
    await flushPromises()
    expect(wrapper.text()).toContain('Soft text contrast has no effect while custom colours are on for this theme.')
    applyAppearanceSettings({ ...withColors, custom_colors: {}, revision: 'r2' })
    await flushPromises()
    expect(wrapper.text()).not.toContain('has no effect')
  })

  it('ignores a stored pair that fails the readability check', async () => {
    const failing = { ...engine, text_contrast: 'soft' as const, custom_colors: { dark: { bg: '#1a1a2e', fg: '#5a5a70' } }, revision: 'r1' }
    applyAppearanceSettings(failing)
    vi.spyOn(api, 'get').mockResolvedValue(failing)
    const wrapper = mount(SettingsAppearance)
    await flushPromises()
    expect(customRow(wrapper).text()).toContain('Choose your own background and text colours.')
    expect(wrapper.text()).not.toContain('has no effect')
    applyAppearanceSettings({ ...failing, text_contrast: 'normal', custom_colors: {}, revision: 'r2' })
  })
})
