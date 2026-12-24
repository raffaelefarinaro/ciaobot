/**
 * Engine-wide appearance preferences, applied to <html>.
 *
 * The engine owns the values (`/api/settings/appearance`); localStorage holds
 * paint caches only, so a device repaints its last known look before the first
 * fetch finishes. No read path prefers a cache over the engine once loaded.
 */

import type { ColorPair, ThemeMode } from './contrast'
import {
  DEFAULT_COLOR_THEME,
  PAINTED_TOKEN_NAMES,
  colorThemePair,
  colorThemeTokens,
  findColorTheme,
  isColorTheme,
  type UserThemes,
} from './colorThemes'

export type Theme = 'dark' | 'light' | 'system'

export interface AppearancePayload {
  /** `null` until a browser first stores one on the engine. */
  theme: Theme | null
  /** A built-in palette from `lib/colorThemes.ts` or a key of `custom_themes`; `default` is the stylesheet's own. */
  color_theme: string
  /** The person's own themes, by id. */
  custom_themes: UserThemes
  /** `null` until a browser first stores one on the engine. */
  font_scale: number | null
  revision: string
}

export const DEFAULT_APPEARANCE: AppearancePayload = {
  theme: null,
  color_theme: DEFAULT_COLOR_THEME,
  custom_themes: {},
  font_scale: null,
  revision: '',
}

/** The `--bg`/`--fg` of the default colour theme, as the stylesheet paints it. */
export const DEFAULT_PAIRS: Record<ThemeMode, ColorPair> = {
  dark: colorThemePair(DEFAULT_COLOR_THEME, 'dark'),
  light: colorThemePair(DEFAULT_COLOR_THEME, 'light'),
}

export const APPEARANCE_CACHE_KEY = 'ciao-appearance'
/** Paint cache of the engine theme; main.ts restores it before mount. */
export const THEME_STORAGE_KEY = 'ciao-theme'

export function isTheme(value: unknown): value is Theme {
  return value === 'dark' || value === 'light' || value === 'system'
}

/** The person's own themes as last applied, so a partial change can still resolve one. */
let userThemes: UserThemes = {}

/** Sets the data attributes and inline properties the engine value drives. */
export function applyAppearanceToRoot(value: Partial<AppearancePayload>, root: HTMLElement): void {
  if (value.custom_themes !== undefined) userThemes = value.custom_themes ?? {}
  if (isColorTheme(value.color_theme, userThemes)) {
    if (value.color_theme === DEFAULT_COLOR_THEME) delete root.dataset.colorTheme
    else root.dataset.colorTheme = value.color_theme
  }
  if (value.color_theme !== undefined || value.custom_themes !== undefined) {
    paintColorTheme(root)
  }
}

/**
 * Sets the theme's body font on `root` and writes the colour tokens of the
 * showing mode inline: the theme's palette, or nothing for the default (the stylesheet's own). A theme
 * of the person's own that is deleted or unreadable paints nothing either.
 */
function paintColorTheme(root: HTMLElement): void {
  for (const name of PAINTED_TOKEN_NAMES) root.style.removeProperty(name)
  const mode: ThemeMode = root.classList.contains('theme-light') ? 'light' : 'dark'
  const font = findColorTheme(root.dataset.colorTheme, userThemes)?.font
  if (font === 'serif' || font === 'mono') root.dataset.bodyFont = font
  else delete root.dataset.bodyFont
  const palette = colorThemeTokens(root.dataset.colorTheme, mode, userThemes)
  if (palette) {
    for (const [name, value] of Object.entries(palette)) root.style.setProperty(name, value)
  }
  syncBrowserColor(root)
}

/** Gives the browser's own bars the page colour through `theme-color`. */
function syncBrowserColor(root: HTMLElement): void {
  const canvas = getComputedStyle(root).getPropertyValue('--bg').trim()
  if (canvas) document.querySelector('meta[name="theme-color"]')?.setAttribute('content', canvas)
}

/** This browser's stored theme choice, `system` when it has none. */
export function readLocalTheme(): Theme {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY)
    return isTheme(stored) ? stored : 'system'
  } catch {
    return 'system'
  }
}

const DARK_SCHEME = '(prefers-color-scheme: dark)'

function paintTheme(theme: Theme, scheme?: MediaQueryList): void {
  const light = theme === 'light' || (theme === 'system' && !(scheme ?? window.matchMedia(DARK_SCHEME)).matches)
  const root = document.documentElement
  root.classList.toggle('theme-light', light)
  // The iOS app reads the choice to pick its own light or dark appearance.
  root.dataset.themeChoice = theme
  syncBrowserColor(root)
}

/** Restore before mount without writing the paint cache. */
export function installTheme(): void {
  const scheme = window.matchMedia(DARK_SCHEME)
  paintTheme(readLocalTheme(), scheme)
  scheme.addEventListener('change', () => {
    try {
      const choice = localStorage.getItem(THEME_STORAGE_KEY)
      if (!isTheme(choice) || choice === 'system') paintTheme('system', scheme)
    } catch { /* blocked storage: keep the engine's current choice */ }
  })
}

/** Applies a theme choice: toggles `theme-light` and keeps the local cache. */
export function applyTheme(theme: Theme): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme)
  } catch { /* localStorage blocked */ }
  paintTheme(theme)
}

export function writeAppearanceCache(value: AppearancePayload): void {
  try {
    localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify(value))
  } catch { /* localStorage blocked */ }
}

export function restoreAppearanceFromCache(root: HTMLElement): void {
  try {
    const raw = localStorage.getItem(APPEARANCE_CACHE_KEY)
    if (!raw) return
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') {
      applyAppearanceToRoot(parsed as Partial<AppearancePayload>, root)
    }
  } catch { /* blocked storage or malformed JSON: paint the defaults */ }
}
