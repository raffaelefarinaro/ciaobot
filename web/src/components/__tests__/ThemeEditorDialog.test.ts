// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import ThemeEditorDialog from '../settings/ThemeEditorDialog.vue'
import { api } from '../../lib/api'
import { applyAppearanceSettings } from '../../composables/useAppearanceSettings'
import { COLOR_THEMES } from '../../lib/colorThemes'
import { AA_BODY, contrastRatio } from '../../lib/contrast'

const mine = {
  label: 'Mine',
  dark: { bg: '#101018', fg: '#e8e8f0', heading: '#ffcc00', emphasis: '#e8e8f0', code: '#e8e8f0', link: '#e8e8f0', project: '#e8e8f0', workspace: '#e8e8f0' },
  light: { bg: '#fdf6e3', fg: '#2b2b2b', heading: '#2b2b2b', emphasis: '#2b2b2b', code: '#2b2b2b', link: '#2b2b2b', project: '#2b2b2b', workspace: '#2b2b2b' },
}
const engine = {
  theme: 'dark' as const,
  color_theme: 'synthwave', custom_themes: {}, font_scale: 1.2, revision: 'r0',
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
    // Inks nobody picked are not stored, so they stay automatic.
    expect(body.custom_themes['custom-neon'].light).toEqual({ bg: '#f4f4fa', fg: '#1a1a2e' })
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

  it('shows an unset ink as automatic and lets a set one be cleared', async () => {
    const migrated = { label: 'My theme', dark: { bg: '#101018', fg: '#e8e8f0', heading: '#ffcc00' }, light: { bg: '#f4f4fa', fg: '#1a1a2e' } }
    const themes = { 'custom-my-theme': migrated }
    applyAppearanceSettings({ ...engine, color_theme: 'custom-my-theme', custom_themes: themes, revision: 'r3' })
    const patch = vi.spyOn(api, 'patch').mockResolvedValue({ ...engine, custom_themes: themes, color_theme: 'custom-my-theme', revision: 'r4' })
    const wrapper = await open({ themeId: 'custom-my-theme', base: 'custom-my-theme' })
    expect(field('Dark theme links hex').value).toBe('')
    expect(field('Dark theme links hex').placeholder).toBe('Automatic')
    expect(field('Dark theme links colour').value).toBe('#e8e8f0')
    await type(field('Dark theme headings hex'), '')
    expect(button('Save theme').disabled).toBe(false)
    button('Save theme').click()
    await flushPromises()
    const body = patch.mock.calls[0][1] as { custom_themes: Record<string, unknown> }
    expect(body.custom_themes['custom-my-theme']).toEqual({
      label: 'My theme', dark: { bg: '#101018', fg: '#e8e8f0' }, light: { bg: '#f4f4fa', fg: '#1a1a2e' },
    })
    wrapper.unmount()
  })

  it('sets the body font and text contrast in the theme and stores only what differs', async () => {
    const styled = { ...mine, font: 'serif' as const }
    applyAppearanceSettings({ ...engine, color_theme: 'custom-mine', custom_themes: { 'custom-mine': styled }, revision: 'r3' })
    const patch = vi.spyOn(api, 'patch').mockResolvedValue({ ...engine, revision: 'r4' })
    const wrapper = await open({ themeId: 'custom-mine', base: 'custom-mine' })
    const radio = (group: string, name: string) => [...document.querySelectorAll<HTMLButtonElement>(`[role="radiogroup"][aria-label="${group}"] [role="radio"]`)]
      .find((candidate) => candidate.textContent?.trim() === name)!
    expect(radio('Body font', 'Serif').getAttribute('aria-checked')).toBe('true')
    expect(radio('Text contrast', 'Normal').getAttribute('aria-checked')).toBe('true')
    expect(radio('Body font', 'System').getAttribute('style')).toContain('--font-sans')
    radio('Body font', 'System').click()
    radio('Text contrast', 'Soft').click()
    await flushPromises()
    expect(document.querySelector<HTMLElement>('.colors-preview')!.style.getPropertyValue('--preview-fg')).toBe('#d2d2da')
    button('Save theme').click()
    await flushPromises()
    const body = patch.mock.calls[0][1] as { custom_themes: Record<string, unknown> }
    expect(body.custom_themes['custom-mine']).toEqual({ ...mine, contrast: 'soft' })
    wrapper.unmount()
  })

  it('previews automatic links in an accent that reads on each side', async () => {
    document.documentElement.style.setProperty('--accent', '#fb923c')
    const wrapper = await open({ themeId: null, base: 'default' })
    expect(field('Dark theme links colour').value).toBe('#fb923c')
    const light = field('Light theme links colour').value
    expect(contrastRatio(light, '#f4f4fa')).toBeGreaterThanOrEqual(AA_BODY)
    expect(light).not.toBe('#1a1a2e')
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
