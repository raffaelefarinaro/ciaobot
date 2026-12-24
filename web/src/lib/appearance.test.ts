// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  APPEARANCE_CACHE_KEY,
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

  it('no component uses var(--font-sans) outside the global stylesheet and the theme editor', () => {
    // ThemeEditorDialog.vue is the one exception: its System button must draw
    // itself in the system face even while Serif or Mono is active.
    const offenders = Object.entries(sources)
      .filter(([path, text]) => !path.endsWith('/styles/app.css') && !path.endsWith('/ThemeEditorDialog.vue')
        && text.includes('var(--font-sans)'))
      .map(([path]) => path)
    expect(offenders).toEqual([])
    const picker = Object.entries(sources).find(([path]) => path.endsWith('/ThemeEditorDialog.vue'))
    expect(picker?.[1].split('var(--font-sans)').length).toBe(2)
    expect(Object.keys(sources).some((path) => path.endsWith('/styles/app.css'))).toBe(true)
    expect(Object.keys(sources).some((path) => path.endsWith('settingsPanels.css'))).toBe(true)
    expect(sources[Object.keys(sources).find((p) => p.endsWith('settingsPanels.css'))!]).toContain('{')
  })
})

describe('surrounding bars', () => {
  const meta = () => document.querySelector('meta[name="theme-color"]')?.getAttribute('content')

  it('gives theme-color the page colour and publishes the theme choice', () => {
    document.head.innerHTML = '<meta name="theme-color" content="#1a1a2e">'
      + '<style>:root { --bg: #111111 } :root.theme-light { --bg: #eeeeee }</style>'
    const root = document.documentElement
    const user = { label: 'Teal', dark: { bg: '#0b3b3c', fg: '#ffffff' }, light: { bg: '#d8f3f0', fg: '#102020' } }
    applyTheme('dark')
    expect(meta()).toBe('#111111')
    expect(root.dataset.themeChoice).toBe('dark')
    applyAppearanceToRoot({ color_theme: 'teal-test', custom_themes: { 'teal-test': user } }, root)
    expect(meta()).toBe('#0b3b3c')
    applyTheme('light')
    applyAppearanceToRoot({ color_theme: 'teal-test' }, root)
    expect(meta()).toBe('#d8f3f0')
    applyAppearanceToRoot({ color_theme: 'default', custom_themes: {} }, root)
    expect(meta()).toBe('#eeeeee')
    document.head.innerHTML = ''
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
    writeAppearanceCache({ ...DEFAULT_APPEARANCE, color_theme: 'nord', revision: 'r' })
    const root = document.createElement('html')
    restoreAppearanceFromCache(root)
    expect(root.dataset.colorTheme).toBe('nord')
  })

  it('ignores malformed JSON', () => {
    localStorage.setItem(APPEARANCE_CACHE_KEY, '{nope')
    const root = document.createElement('html')
    expect(() => restoreAppearanceFromCache(root)).not.toThrow()
    expect(root.dataset.colorTheme).toBeUndefined()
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

describe('applyAppearanceToRoot colour theme', () => {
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

  it('wears the body font and Soft contrast of a theme and drops both with it', () => {
    const sides = { dark: { bg: '#101018', fg: '#e8e8f0' }, light: { bg: '#fdf6e3', fg: '#2b2b2b' } }
    const custom_themes = {
      'custom-soft': { label: 'Soft', ...sides, font: 'serif' as const, contrast: 'soft' as const },
      'custom-mono': { label: 'Mono', ...sides, font: 'mono' as const },
    }
    const root = document.createElement('html')
    applyAppearanceToRoot({ custom_themes, color_theme: 'custom-soft' }, root)
    expect(root.dataset.bodyFont).toBe('serif')
    expect(root.style.getPropertyValue('--bg')).toBe('#101018')
    expect(root.style.getPropertyValue('--fg')).toBe('#d2d2da')
    applyAppearanceToRoot({ color_theme: 'custom-mono' }, root)
    expect(root.dataset.bodyFont).toBe('mono')
    expect(root.style.getPropertyValue('--fg')).toBe('#e8e8f0')
    applyAppearanceToRoot({ color_theme: 'nord' }, root)
    expect(root.dataset.bodyFont).toBeUndefined()
    applyAppearanceToRoot({ color_theme: 'default', custom_themes: {} }, root)
  })

  it('paints the inks with the palette and clears them with it', () => {
    const root = document.createElement('html')
    applyAppearanceToRoot({ color_theme: 'synthwave' }, root)
    expect(root.style.getPropertyValue('--ink-heading')).toMatch(/^#[0-9a-f]{6}$/)
    expect(root.style.getPropertyValue('--ink-workspace')).not.toBe(root.style.getPropertyValue('--ink-project'))
    applyAppearanceToRoot({ color_theme: 'default' }, root)
    expect(root.getAttribute('style') ?? '').toBe('')
  })

  it('wears a theme of the person\'s own and drops it when it is deleted', () => {
    const mine = { label: 'Mine', dark: { bg: '#101018', fg: '#e8e8f0', heading: '#ffcc00' }, light: { bg: '#fdf6e3', fg: '#2b2b2b' } }
    const root = document.createElement('html')
    applyAppearanceToRoot({ custom_themes: { 'custom-mine': mine }, color_theme: 'custom-mine' }, root)
    expect(root.dataset.colorTheme).toBe('custom-mine')
    expect(root.style.getPropertyValue('--bg')).toBe('#101018')
    expect(root.style.getPropertyValue('--ink-heading')).toBe('#ffcc00')
    // An ink the person left out stays unset, so links keep the accent.
    expect(root.style.getPropertyValue('--ink-link')).toBe('')
    // A later change that says nothing about the themes still resolves it.
    applyAppearanceToRoot({ color_theme: 'custom-mine' }, root)
    expect(root.style.getPropertyValue('--bg')).toBe('#101018')
    applyAppearanceToRoot({ custom_themes: {} }, root)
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
