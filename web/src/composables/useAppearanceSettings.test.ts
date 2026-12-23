// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { api } from '../lib/api'
import { applyAppearanceSettings, useAppearanceSettings } from './useAppearanceSettings'
import { useFontScale } from './useFontScale'

const base = { color_theme: 'default', custom_themes: {}, theme: 'dark' as const, font_scale: 1.2, revision: 'r0' }

beforeEach(() => {
  applyAppearanceSettings(base)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  localStorage.clear()
  document.documentElement.removeAttribute('data-color-theme')
  document.documentElement.removeAttribute('data-body-font')
  document.documentElement.classList.remove('theme-light')
})

describe('applyAppearanceSettings', () => {
  it('applies to <html> and writes the paint cache', () => {
    applyAppearanceSettings({ ...base, color_theme: 'nord', revision: 'r1' })
    expect(document.documentElement.dataset.colorTheme).toBe('nord')
    expect(JSON.parse(localStorage.getItem('ciao-appearance') || '{}').color_theme).toBe('nord')
    expect(useAppearanceSettings().settings.value.revision).toBe('r1')
  })

  it('applies the body font of a theme to <html>', () => {
    const theme = { label: 'Mine', dark: { bg: '#101018', fg: '#e8e8f0' }, light: { bg: '#fdf6e3', fg: '#2b2b2b' }, font: 'serif' as const }
    applyAppearanceSettings({ ...base, custom_themes: { 'custom-mine': theme }, color_theme: 'custom-mine', revision: 'r1' })
    expect(document.documentElement.dataset.bodyFont).toBe('serif')
    applyAppearanceSettings({ ...base, revision: 'r2' })
    expect(document.documentElement.dataset.bodyFont).toBeUndefined()
  })

  it('ignores bogus values', () => {
    applyAppearanceSettings({ ...base, color_theme: 'nord', revision: 'r1' })
    applyAppearanceSettings({ color_theme: 'loud', theme: 'blue' as never, font_scale: 9 })
    const { settings } = useAppearanceSettings()
    expect(settings.value.color_theme).toBe('nord')
    expect(settings.value.theme).toBe('dark')
    expect(settings.value.font_scale).toBe(1.2)
  })

  it('applies the engine theme and font scale to this browser', () => {
    applyAppearanceSettings({ ...base, theme: 'light', font_scale: 1.35, revision: 'r2' })
    expect(document.documentElement.classList.contains('theme-light')).toBe(true)
    expect(localStorage.getItem('ciao-theme')).toBe('light')
    expect(useFontScale().fontScale.value).toBe(1.35)
    expect(document.documentElement.style.getPropertyValue('--font-scale')).toBe('1.35')
  })

  it('seeds an engine that never stored a theme, once, and not the font scale', async () => {
    localStorage.setItem('ciao-theme', 'light')
    const patch = vi.spyOn(api, 'patch').mockResolvedValue({ ...base, theme: 'light', revision: 'r3' })
    applyAppearanceSettings({ color_theme: 'default', theme: null, font_scale: null, revision: 'r2' })
    await vi.waitFor(() => expect(patch).toHaveBeenCalledTimes(1))
    expect(patch).toHaveBeenCalledWith('/api/settings/appearance', { theme: 'light', revision: 'r2' })
    applyAppearanceSettings({ color_theme: 'default', theme: null, font_scale: null, revision: 'r2' })
    await nextTick()
    expect(patch).toHaveBeenCalledTimes(1)
  })

  it('an engine reset to unset brings the default back', () => {
    applyAppearanceSettings({ font_scale: null, revision: 'r3' })
    expect(useFontScale().fontScale.value).toBe(1.15)
    expect(useAppearanceSettings().settings.value.font_scale).toBeNull()
  })
})

describe('save', () => {
  it('PATCHes with the current revision and applies the result', async () => {
    const patch = vi.spyOn(api, 'patch').mockResolvedValue({ ...base, color_theme: 'nord', revision: 'r9' })
    await useAppearanceSettings().save({ color_theme: 'nord' })
    expect(patch).toHaveBeenCalledWith('/api/settings/appearance', { color_theme: 'nord', revision: 'r0' })
    expect(useAppearanceSettings().settings.value.revision).toBe('r9')
  })

  it('reloads and rethrows on a 409', async () => {
    const conflict = Object.assign(new Error('changed on another device'), { status: 409 })
    vi.spyOn(api, 'patch').mockRejectedValue(conflict)
    const get = vi.spyOn(api, 'get').mockResolvedValue({ ...base, color_theme: 'nord', revision: 'r7' })
    await expect(useAppearanceSettings().save({ color_theme: 'default' })).rejects.toBe(conflict)
    expect(get).toHaveBeenCalledWith('/api/settings/appearance')
    expect(useAppearanceSettings().settings.value.color_theme).toBe('nord')
  })
})

describe('a theme of the person\'s own', () => {
  const theme = { label: 'Mine', dark: { bg: '#101018', fg: '#e8e8f0' }, light: { bg: '#fdf6e3', fg: '#2b2b2b' } }
  const worn = { color_theme: 'custom-mine', custom_themes: { 'custom-mine': theme } }
  const bare = { color_theme: 'default', custom_themes: {} }

  it('applies the active mode side and the cache keeps it', () => {
    applyAppearanceSettings({ ...base, ...worn, revision: 'r1' })
    expect(document.documentElement.style.getPropertyValue('--bg')).toBe('#101018')
    expect(JSON.parse(localStorage.getItem('ciao-appearance') || '{}').custom_themes['custom-mine'].dark.bg).toBe('#101018')
    applyAppearanceSettings({ custom_themes: 'red' as never })
    expect(useAppearanceSettings().settings.value.custom_themes).toEqual(worn.custom_themes)
    applyAppearanceSettings({ ...bare, revision: 'r2' })
    expect(document.documentElement.style.getPropertyValue('--bg')).toBe('')
  })

  it('re-applies the other side when the theme class flips', async () => {
    applyAppearanceSettings({ ...base, ...worn, revision: 'r1' })
    document.documentElement.classList.add('theme-light')
    await new Promise((resolve) => setTimeout(resolve, 0))
    await nextTick()
    expect(document.documentElement.style.getPropertyValue('--bg')).toBe('#fdf6e3')
    document.documentElement.classList.remove('theme-light')
    await new Promise((resolve) => setTimeout(resolve, 0))
    await nextTick()
    expect(document.documentElement.style.getPropertyValue('--bg')).toBe('#101018')
    applyAppearanceSettings({ ...bare, revision: 'r2' })
  })
})

describe('font scale persistence', () => {
  it('saves a locally changed font scale to the engine, debounced', async () => {
    vi.useFakeTimers()
    const patch = vi.spyOn(api, 'patch').mockResolvedValue({ ...base, font_scale: 1.3, revision: 'r4' })
    useFontScale().set(1.25)
    useFontScale().set(1.3)
    await nextTick()
    expect(patch).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(400)
    expect(patch).toHaveBeenCalledTimes(1)
    expect(patch).toHaveBeenCalledWith('/api/settings/appearance', { font_scale: 1.3, revision: 'r0' })
  })

  it('keeps a local change that an engine value overtakes before the save', async () => {
    vi.useFakeTimers()
    const patch = vi.spyOn(api, 'patch').mockResolvedValue({ ...base, font_scale: 1.4, revision: 'r5' })
    useFontScale().set(1.4)
    await nextTick()
    // An engine event (another device, or the first load) arrives inside the debounce.
    applyAppearanceSettings({ ...base, font_scale: 1.2, revision: 'r0b' })
    expect(useFontScale().fontScale.value).toBe(1.4)
    await vi.advanceTimersByTimeAsync(400)
    expect(patch).toHaveBeenCalledWith('/api/settings/appearance', { font_scale: 1.4, revision: 'r0b' })
  })

  it('keeps a local change made while a save is in flight and saves it next', async () => {
    vi.useFakeTimers()
    let resolveFirst!: (value: unknown) => void
    const patch = vi.spyOn(api, 'patch')
      .mockReturnValueOnce(new Promise((r) => { resolveFirst = r }))
      .mockResolvedValue({ ...base, font_scale: 1.45, revision: 'r7' })
    useFontScale().set(1.3)
    await vi.advanceTimersByTimeAsync(400)
    expect(patch).toHaveBeenCalledTimes(1)
    useFontScale().set(1.45)
    resolveFirst({ ...base, font_scale: 1.3, revision: 'r6' })
    await vi.advanceTimersByTimeAsync(1000)
    expect(useFontScale().fontScale.value).toBe(1.45)
    expect(patch).toHaveBeenLastCalledWith('/api/settings/appearance', { font_scale: 1.45, revision: 'r6' })
  })

  it('lets the engine win when the font scale save fails', async () => {
    vi.useFakeTimers()
    vi.spyOn(api, 'patch').mockRejectedValue(new Error('boom'))
    useFontScale().set(1.5)
    await vi.advanceTimersByTimeAsync(400)
    expect(useFontScale().fontScale.value).toBe(1.2)
  })

  it('saves a change away from the unset default', async () => {
    vi.useFakeTimers()
    const patch = vi.spyOn(api, 'patch').mockResolvedValue({ ...base, font_scale: 1.2, revision: 'r2' })
    applyAppearanceSettings({ ...base, font_scale: null, revision: 'r1' })
    await nextTick()
    expect(useFontScale().fontScale.value).toBe(1.15)
    useFontScale().set(1.2)
    await vi.advanceTimersByTimeAsync(400)
    expect(patch).toHaveBeenCalledTimes(1)
    expect(patch).toHaveBeenCalledWith('/api/settings/appearance', { font_scale: 1.2, revision: 'r1' })
  })

  it('never writes the font scale back when nobody changed it', async () => {
    // seeding is once per page life, so this needs a fresh module
    vi.resetModules()
    vi.useFakeTimers()
    // the stale paint cache of a browser that ran before the default moved
    localStorage.setItem('ciao-font-scale', '1.2')
    localStorage.setItem('ciao-theme', 'dark')
    const freshApi = (await import('../lib/api')).api
    const fresh = await import('./useAppearanceSettings')
    const freshScale = (await import('./useFontScale')).useFontScale()
    const patch = vi.spyOn(freshApi, 'patch').mockResolvedValue({ ...base, revision: 'r8' })
    fresh.applyAppearanceSettings({ color_theme: 'default', theme: 'dark', font_scale: null, revision: 'r0' })
    await vi.advanceTimersByTimeAsync(1000)
    expect(patch).not.toHaveBeenCalled()
    expect(freshScale.fontScale.value).toBe(1.15)
    expect(document.documentElement.style.getPropertyValue('--font-scale')).toBe('1.15')
  })
})

describe('boot before the engine value loads', () => {
  it('keeps the restored paint cache when the theme class flips', async () => {
    vi.resetModules()
    localStorage.setItem('ciao-appearance', JSON.stringify({
      color_theme: 'custom-mine',
      custom_themes: { 'custom-mine': { label: 'Mine', dark: { bg: '#101018', fg: '#e8e8f0' }, light: { bg: '#fdf6e3', fg: '#2b2b2b' }, font: 'serif' } },
    }))
    const root = document.documentElement
    root.classList.remove('theme-light')
    await import('./useAppearanceSettings')
    const { restoreAppearanceFromCache } = await import('../lib/appearance')
    try {
      // main.ts: theme class, then the cache, both after the module graph loaded.
      root.classList.add('theme-light')
      restoreAppearanceFromCache(root)
      await new Promise((resolve) => setTimeout(resolve, 0))
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(root.style.getPropertyValue('--bg')).toBe('#fdf6e3')
      expect(root.dataset.bodyFont).toBe('serif')
    } finally {
      root.classList.remove('theme-light')
      root.removeAttribute('style')
      root.removeAttribute('data-color-theme')
      root.removeAttribute('data-body-font')
    }
  })
})
