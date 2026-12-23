// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  APPEARANCE_CACHE_KEY,
  CUSTOM_TOKEN_NAMES,
  DEFAULT_PAIRS,
  DEFAULT_APPEARANCE,
  applyAppearanceToRoot,
  applyTheme,
  installTheme,
  readLocalTheme,
  restoreAppearanceFromCache,
  writeAppearanceCache,
} from './appearance'

const cssPath = '../styles/app.css'
const appCss = readFileSync(fileURLToPath(new URL(cssPath, import.meta.url)), 'utf8')

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  document.documentElement.classList.remove('theme-light')
})

describe('applyAppearanceToRoot', () => {
  it('sets data-text-contrast for soft and removes it for normal', () => {
    const root = document.createElement('html')
    applyAppearanceToRoot({ text_contrast: 'soft' }, root)
    expect(root.dataset.textContrast).toBe('soft')
    applyAppearanceToRoot({ text_contrast: 'normal' }, root)
    expect(root.dataset.textContrast).toBeUndefined()
  })

  it('ignores an unknown value', () => {
    const root = document.createElement('html')
    applyAppearanceToRoot({ text_contrast: 'soft' }, root)
    applyAppearanceToRoot({ text_contrast: 'loud' as never }, root)
    expect(root.dataset.textContrast).toBe('soft')
  })
})

describe('applyAppearanceToRoot body font', () => {
  it('sets data-body-font for serif and mono and removes it for system', () => {
    const root = document.createElement('html')
    applyAppearanceToRoot({ body_font: 'serif' }, root)
    expect(root.dataset.bodyFont).toBe('serif')
    applyAppearanceToRoot({ body_font: 'mono' }, root)
    expect(root.dataset.bodyFont).toBe('mono')
    applyAppearanceToRoot({ body_font: 'system' }, root)
    expect(root.dataset.bodyFont).toBeUndefined()
  })

  it('ignores an unknown value', () => {
    const root = document.createElement('html')
    applyAppearanceToRoot({ body_font: 'serif' }, root)
    applyAppearanceToRoot({ body_font: 'comic' as never }, root)
    expect(root.dataset.bodyFont).toBe('serif')
  })

  it('restores the body font from the paint cache', () => {
    writeAppearanceCache({ ...DEFAULT_APPEARANCE, body_font: 'mono', revision: 'r' })
    const root = document.createElement('html')
    restoreAppearanceFromCache(root)
    expect(root.dataset.bodyFont).toBe('mono')
  })
})

describe('font tokens', () => {
  // Read from disk: under vitest a `?raw` glob returns '' for every .css file
  // (vitest's CSS handling), which silently turned off the .css half of this
  // guard (#2788). The glob only lists the files; nothing is imported.
  const sources = Object.fromEntries(
    Object.keys(import.meta.glob('../**/*.{vue,css}')).map((path) => [
      path,
      readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'),
    ]),
  ) as Record<string, string>

  it('no component uses var(--font-sans) outside the global stylesheet and the Body font picker', () => {
    // SettingsAppearance.vue is the one exception: its System button must draw
    // itself in the system face even while Serif or Mono is active.
    const offenders = Object.entries(sources)
      .filter(([path, text]) => !path.endsWith('/styles/app.css') && !path.endsWith('/SettingsAppearance.vue')
        && text.includes('var(--font-sans)'))
      .map(([path]) => path)
    expect(offenders).toEqual([])
    const picker = Object.entries(sources).find(([path]) => path.endsWith('/SettingsAppearance.vue'))
    expect(picker?.[1].split('var(--font-sans)').length).toBe(2)
    expect(Object.keys(sources).some((path) => path.endsWith('/styles/app.css'))).toBe(true)
    expect(Object.keys(sources).some((path) => path.endsWith('settingsPanels.css'))).toBe(true)
    expect(sources[Object.keys(sources).find((p) => p.endsWith('settingsPanels.css'))!]).toContain('{')
  })
})

describe('theme', () => {
  it('applies explicit choices and caches them', () => {
    applyTheme('light')
    expect(document.documentElement.classList.contains('theme-light')).toBe(true)
    expect(readLocalTheme()).toBe('light')
    applyTheme('dark')
    expect(document.documentElement.classList.contains('theme-light')).toBe(false)
    expect(readLocalTheme()).toBe('dark')
  })

  it('resolves system from the OS scheme per device', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
    applyTheme('system')
    expect(document.documentElement.classList.contains('theme-light')).toBe(true)
    expect(readLocalTheme()).toBe('system')
  })

  it('reads system when nothing valid is stored', () => {
    expect(readLocalTheme()).toBe('system')
    localStorage.setItem('ciao-theme', 'bogus')
    expect(readLocalTheme()).toBe('system')
  })

  it('follows the system from first paint until an explicit choice takes over', () => {
    const scheme = Object.assign(new EventTarget(), { matches: false })
    vi.stubGlobal('matchMedia', () => scheme)
    installTheme()
    const classes = document.documentElement.classList
    expect(classes.contains('theme-light')).toBe(true)
    expect(localStorage.getItem('ciao-theme')).toBeNull()
    scheme.matches = true
    scheme.dispatchEvent(new Event('change'))
    expect(classes.contains('theme-light')).toBe(false)
    applyTheme('dark')
    scheme.matches = false
    scheme.dispatchEvent(new Event('change'))
    expect(classes.contains('theme-light')).toBe(false)
  })
})

describe('appearance paint cache', () => {
  it('round-trips through localStorage', () => {
    writeAppearanceCache({ ...DEFAULT_APPEARANCE, text_contrast: 'soft', revision: 'r' })
    const root = document.createElement('html')
    restoreAppearanceFromCache(root)
    expect(root.dataset.textContrast).toBe('soft')
  })

  it('ignores malformed JSON', () => {
    localStorage.setItem(APPEARANCE_CACHE_KEY, '{nope')
    const root = document.createElement('html')
    expect(() => restoreAppearanceFromCache(root)).not.toThrow()
    expect(root.dataset.textContrast).toBeUndefined()
  })

  it('does not throw when localStorage throws', () => {
    const blocked = () => { throw new Error('blocked') }
    vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked })
    const root = document.createElement('html')
    expect(() => writeAppearanceCache(DEFAULT_APPEARANCE)).not.toThrow()
    expect(() => restoreAppearanceFromCache(root)).not.toThrow()
    expect(() => applyTheme('dark')).not.toThrow()
    expect(readLocalTheme()).toBe('system')
  })
})

describe('applyAppearanceToRoot custom colours', () => {
  const dark = { bg: '#101018', fg: '#e8e8f0' }
  const light = { bg: '#fdf6e3', fg: '#2b2b2b' }

  it('applies the active mode pair as inline tokens and marks the root', () => {
    const root = document.createElement('html')
    applyAppearanceToRoot({ custom_colors: { dark } }, root)
    expect(root.style.getPropertyValue('--bg')).toBe('#101018')
    expect(root.style.getPropertyValue('--fg')).toBe('#e8e8f0')
    expect(root.dataset.customColors).toBe('dark')
  })

  it('removes the tokens when the other mode has no pair, and applies it when it has', () => {
    const root = document.createElement('html')
    applyAppearanceToRoot({ custom_colors: { dark } }, root)
    root.classList.add('theme-light')
    applyAppearanceToRoot({ custom_colors: { dark } }, root)
    for (const name of CUSTOM_TOKEN_NAMES) expect(root.style.getPropertyValue(name)).toBe('')
    expect(root.dataset.customColors).toBeUndefined()
    applyAppearanceToRoot({ custom_colors: { dark, light } }, root)
    expect(root.style.getPropertyValue('--bg')).toBe('#fdf6e3')
    expect(root.dataset.customColors).toBe('light')
  })

  it('ignores a stored pair that fails the readability check', () => {
    const root = document.createElement('html')
    applyAppearanceToRoot({ custom_colors: { dark: { bg: '#1a1a2e', fg: '#5a5a70' } } }, root)
    expect(root.style.getPropertyValue('--bg')).toBe('')
    expect(root.dataset.customColors).toBeUndefined()
  })

  it('clears the tokens when custom colours are reset, and restores them from the cache', () => {
    const root = document.createElement('html')
    applyAppearanceToRoot({ custom_colors: { dark } }, root)
    applyAppearanceToRoot({ custom_colors: {} }, root)
    expect(root.style.getPropertyValue('--bg')).toBe('')
    writeAppearanceCache({ ...DEFAULT_APPEARANCE, custom_colors: { dark }, revision: 'r' })
    restoreAppearanceFromCache(root)
    expect(root.style.getPropertyValue('--bg')).toBe('#101018')
  })
})

describe('applyAppearanceToRoot colour theme', () => {
  const custom = { bg: '#101018', fg: '#e8e8f0' }

  it('paints the palette of the showing mode inline and marks the root', () => {
    const root = document.createElement('html')
    applyAppearanceToRoot({ color_theme: 'nord' }, root)
    expect(root.dataset.colorTheme).toBe('nord')
    expect(root.style.getPropertyValue('--bg')).toBe('#2e3440')
    expect(root.style.getPropertyValue('--error-text')).toBe('#ffaca5')
    root.classList.add('theme-light')
    applyAppearanceToRoot({ color_theme: 'nord' }, root)
    expect(root.style.getPropertyValue('--bg')).toBe('#eceff4')
  })

  it('removes every token again for the default', () => {
    const root = document.createElement('html')
    applyAppearanceToRoot({ color_theme: 'dracula' }, root)
    applyAppearanceToRoot({ color_theme: 'default' }, root)
    expect(root.dataset.colorTheme).toBeUndefined()
    expect(root.getAttribute('style') ?? '').toBe('')
  })

  it('keeps the current theme when the value is not one this build knows', () => {
    const root = document.createElement('html')
    applyAppearanceToRoot({ color_theme: 'dracula' }, root)
    applyAppearanceToRoot({ color_theme: 'no-such-theme' }, root)
    expect(root.dataset.colorTheme).toBe('dracula')
    expect(root.style.getPropertyValue('--bg')).toBe('#282a36')
  })

  it('dims only --fg for Soft text contrast', () => {
    const root = document.createElement('html')
    applyAppearanceToRoot({ color_theme: 'solarized', text_contrast: 'soft' }, root)
    expect(root.style.getPropertyValue('--bg')).toBe('#002b36')
    expect(root.style.getPropertyValue('--fg')).not.toBe('#eee8d5')
    applyAppearanceToRoot({ text_contrast: 'normal' }, root)
    expect(root.style.getPropertyValue('--fg')).toBe('#eee8d5')
  })

  it('yields to a custom pair for its mode and returns when the pair is reset', () => {
    const root = document.createElement('html')
    applyAppearanceToRoot({ color_theme: 'nord', custom_colors: { dark: custom } }, root)
    expect(root.style.getPropertyValue('--bg')).toBe('#101018')
    expect(root.style.getPropertyValue('--error-text')).toBe('')
    expect(root.dataset.customColors).toBe('dark')
    // A change that says nothing about custom colours leaves the painted pair.
    applyAppearanceToRoot({ text_contrast: 'soft' }, root)
    expect(root.style.getPropertyValue('--bg')).toBe('#101018')
    root.classList.add('theme-light')
    applyAppearanceToRoot({ color_theme: 'nord', custom_colors: { dark: custom } }, root)
    expect(root.style.getPropertyValue('--bg')).toBe('#eceff4')
    root.classList.remove('theme-light')
    applyAppearanceToRoot({ text_contrast: 'normal', custom_colors: {} }, root)
    expect(root.style.getPropertyValue('--bg')).toBe('#2e3440')
    expect(root.dataset.customColors).toBeUndefined()
  })

  it('paints the inks with the palette and clears them with it', () => {
    const root = document.createElement('html')
    applyAppearanceToRoot({ color_theme: 'synthwave' }, root)
    expect(root.style.getPropertyValue('--ink-heading')).toMatch(/^#[0-9a-f]{6}$/)
    expect(root.style.getPropertyValue('--ink-workspace')).not.toBe(root.style.getPropertyValue('--ink-project'))
    applyAppearanceToRoot({ custom_colors: { dark: custom } }, root)
    expect(root.style.getPropertyValue('--ink-heading')).toBe('')
    applyAppearanceToRoot({ color_theme: 'default', custom_colors: {} }, root)
    expect(root.getAttribute('style') ?? '').toBe('')
  })

  it('wears a theme of the person\'s own and drops it when it is deleted', () => {
    const mine = { label: 'Mine', dark: { bg: '#101018', fg: '#e8e8f0', heading: '#ffcc00' }, light: { bg: '#fdf6e3', fg: '#2b2b2b' } }
    const root = document.createElement('html')
    applyAppearanceToRoot({ custom_themes: { 'custom-mine': mine }, color_theme: 'custom-mine' }, root)
    expect(root.dataset.colorTheme).toBe('custom-mine')
    expect(root.style.getPropertyValue('--bg')).toBe('#101018')
    expect(root.style.getPropertyValue('--ink-heading')).toBe('#ffcc00')
    // A later change that says nothing about the themes still resolves it.
    applyAppearanceToRoot({ text_contrast: 'soft' }, root)
    expect(root.style.getPropertyValue('--bg')).toBe('#101018')
    applyAppearanceToRoot({ text_contrast: 'normal', custom_themes: {} }, root)
    expect(root.style.getPropertyValue('--bg')).toBe('')
    applyAppearanceToRoot({ color_theme: 'default' }, root)
  })

  it('restores the theme from the paint cache', () => {
    writeAppearanceCache({ ...DEFAULT_APPEARANCE, color_theme: 'rose-pine', revision: 'r' })
    const root = document.createElement('html')
    restoreAppearanceFromCache(root)
    expect(root.dataset.colorTheme).toBe('rose-pine')
    expect(root.style.getPropertyValue('--bg')).toBe('#191724')
  })
})

describe('DEFAULT_PAIRS', () => {
  it('equals the --bg and --fg of the dark and light blocks in the global stylesheet', () => {
    const block = (selector: RegExp): string => {
      const match = selector.exec(appCss)
      expect(match).not.toBeNull()
      return match![1]
    }
    const read = (css: string, name: string): string => {
      const match = new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`).exec(css)
      expect(match).not.toBeNull()
      return match![1].toLowerCase()
    }
    const dark = block(/^:root \{([^}]*)\}/m)
    const light = block(/^:root\.theme-light \{([^}]*)\}/m)
    expect({ bg: read(dark, '--bg'), fg: read(dark, '--fg') }).toEqual(DEFAULT_PAIRS.dark)
    expect({ bg: read(light, '--bg'), fg: read(light, '--fg') }).toEqual(DEFAULT_PAIRS.light)
  })
})
