// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import ThemeEditorDialog from '../settings/ThemeEditorDialog.vue'
import { api } from '../../lib/api'
import { applyAppearanceSettings } from '../../composables/useAppearanceSettings'
import { COLOR_THEMES } from '../../lib/colorThemes'

const mine = {
  label: 'Mine',
  dark: { bg: '#101018', fg: '#e8e8f0', heading: '#ffcc00', emphasis: '#e8e8f0', code: '#e8e8f0', link: '#e8e8f0', project: '#e8e8f0', workspace: '#e8e8f0' },
  light: { bg: '#fdf6e3', fg: '#2b2b2b', heading: '#2b2b2b', emphasis: '#2b2b2b', code: '#2b2b2b', link: '#2b2b2b', project: '#2b2b2b', workspace: '#2b2b2b' },
}
const engine = {
  text_contrast: 'normal' as const, body_font: 'system' as const, theme: 'dark' as const,
  color_theme: 'synthwave', custom_themes: {}, font_scale: 1.2, custom_colors: {}, revision: 'r0',
}

beforeEach(() => applyAppearanceSettings(engine))

afterEach(() => {
  vi.restoreAllMocks()
  applyAppearanceSettings({ ...engine, color_theme: 'default', revision: 'reset' })
  localStorage.clear()
  document.body.innerHTML = ''
  document.documentElement.removeAttribute('style')
  document.documentElement.removeAttribute('data-color-theme')
})

const field = (label: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
  .find((candidate) => candidate.textContent?.trim() === text)!

async function type(input: HTMLInputElement, value: string) {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await flushPromises()
}

async function open(props: { themeId: string | null; base: string }) {
  const wrapper = mount(ThemeEditorDialog, { props: { open: true, ...props }, attachTo: document.body })
  await flushPromises()
  return wrapper
}

describe('ThemeEditorDialog', () => {
  it('starts a new theme as a copy of the selected one, inks included', async () => {
    const wrapper = await open({ themeId: null, base: 'synthwave' })
    const synthwave = COLOR_THEMES.find((theme) => theme.id === 'synthwave')!
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('New theme')
    expect(document.querySelector<HTMLInputElement>('#theme-editor-name')!.value).toBe('My theme')
    expect(field('Dark theme background hex').value).toBe(synthwave.modes.dark['--bg'])
    expect(field('Light theme links hex').value).toBe(synthwave.inks!.light['--ink-link'])
    expect(button('Delete theme')).toBeUndefined()
    expect(button('Save theme').disabled).toBe(false)
    wrapper.unmount()
  })

  it('saves the normalised theme under a fresh id and wears it', async () => {
    const saved = { ...engine, color_theme: 'custom-neon', custom_themes: { 'custom-neon': mine }, revision: 'r1' }
    const patch = vi.spyOn(api, 'patch').mockResolvedValue(saved)
    const wrapper = await open({ themeId: null, base: 'default' })
    await type(document.querySelector<HTMLInputElement>('#theme-editor-name')!, '  Neon  ')
    await type(field('Dark theme headings hex'), '#FC0')
    button('Save theme').click()
    await flushPromises()
    const body = patch.mock.calls[0][1] as { color_theme: string; custom_themes: Record<string, typeof mine>; revision: string }
    expect(body.color_theme).toBe('custom-neon')
    expect(body.revision).toBe('r0')
    expect(body.custom_themes['custom-neon'].label).toBe('Neon')
    expect(body.custom_themes['custom-neon'].dark.heading).toBe('#ffcc00')
    expect(Object.keys(body.custom_themes['custom-neon'].light).sort())
      .toEqual(['bg', 'code', 'emphasis', 'fg', 'heading', 'link', 'project', 'workspace'])
    expect(wrapper.emitted('update:open')).toEqual([[false]])
    wrapper.unmount()
  })

  it('refuses to save while a side is unreadable, a colour is not one, or the name is empty', async () => {
    const wrapper = await open({ themeId: null, base: 'default' })
    await type(field('Dark theme text hex'), '#2a2a3a')
    expect(button('Save theme').disabled).toBe(true)
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('body text needs at least 4.5:1')
    await type(field('Dark theme text hex'), '#e8e8f0')
    expect(button('Save theme').disabled).toBe(false)
    await type(field('Light theme code hex'), 'teal')
    expect(button('Save theme').disabled).toBe(true)
    await type(field('Light theme code hex'), '#006060')
    await type(document.querySelector<HTMLInputElement>('#theme-editor-name')!, '   ')
    expect(button('Save theme').disabled).toBe(true)
    wrapper.unmount()
  })

  it('edits an existing theme in place and keeps the others', async () => {
    const themes = { 'custom-mine': mine, 'custom-other': { ...mine, label: 'Other' } }
    applyAppearanceSettings({ ...engine, color_theme: 'custom-mine', custom_themes: themes, revision: 'r3' })
    const patch = vi.spyOn(api, 'patch').mockResolvedValue({ ...engine, custom_themes: themes, color_theme: 'custom-mine', revision: 'r4' })
    const wrapper = await open({ themeId: 'custom-mine', base: 'custom-mine' })
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('Edit theme')
    expect(field('Dark theme headings hex').value).toBe('#ffcc00')
    await type(field('Dark theme background hex'), '#000000')
    button('Save theme').click()
    await flushPromises()
    const body = patch.mock.calls[0][1] as { color_theme: string; custom_themes: Record<string, typeof mine> }
    expect(Object.keys(body.custom_themes).sort()).toEqual(['custom-mine', 'custom-other'])
    expect(body.custom_themes['custom-mine'].dark.bg).toBe('#000000')
    expect(body.custom_themes['custom-other']).toEqual(themes['custom-other'])
    expect(body.color_theme).toBe('custom-mine')
    wrapper.unmount()
  })

  it('deletes only the edited theme and leaves the colour theme to the engine', async () => {
    const themes = { 'custom-mine': mine, 'custom-other': { ...mine, label: 'Other' } }
    applyAppearanceSettings({ ...engine, color_theme: 'custom-mine', custom_themes: themes, revision: 'r3' })
    const patch = vi.spyOn(api, 'patch').mockResolvedValue({ ...engine, color_theme: 'default', custom_themes: { 'custom-other': themes['custom-other'] }, revision: 'r4' })
    const wrapper = await open({ themeId: 'custom-mine', base: 'custom-mine' })
    button('Delete theme').click()
    await flushPromises()
    expect(patch).toHaveBeenCalledWith('/api/settings/appearance', {
      custom_themes: { 'custom-other': themes['custom-other'] },
      revision: 'r3',
    })
    expect(document.documentElement.dataset.colorTheme).toBeUndefined()
    wrapper.unmount()
  })

  it('shows a failed save and stays open', async () => {
    vi.spyOn(api, 'patch').mockRejectedValue(new Error('Appearance settings changed on another device. Reload and try again.'))
    const wrapper = await open({ themeId: null, base: 'default' })
    button('Save theme').click()
    await flushPromises()
    expect(document.querySelector('[role="alert"]')!.textContent).toContain('another device')
    expect(wrapper.emitted('update:open')).toBeUndefined()
    wrapper.unmount()
  })
})
