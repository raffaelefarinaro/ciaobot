/**
 * Engine-wide appearance preferences, applied to <html>.
 *
 * The engine owns the values (`/api/settings/appearance`); localStorage holds
 * paint caches only, so a device repaints its last known look before the first
 * fetch finishes. No read path prefers a cache over the engine once loaded.
 */

import { checkCustomPair, type ColorPair, type CustomTokens, type ThemeMode } from './contrast'
import {
  DEFAULT_COLOR_THEME,
  PAINTED_TOKEN_NAMES,
  colorThemePair,
  colorThemeTokens,
  isColorTheme,
  type UserThemes,
} from './colorThemes'

export type TextContrast = 'normal' | 'soft'
export type BodyFont = 'system' | 'serif' | 'mono'
export type Theme = 'dark' | 'light' | 'system'

export interface AppearancePayload {
  text_contrast: TextContrast
  body_font: BodyFont
  /** `null` until a browser first stores one on the engine. */
  theme: Theme | null
  /** A built-in palette from `lib/colorThemes.ts` or a key of `custom_themes`; `default` is the stylesheet's own. */
  color_theme: string
  /** The person's own themes, by id. */
  custom_themes: UserThemes
  /** `null` until a browser first stores one on the engine. */
  font_scale: number | null
  /** A background and text colour per theme; a mode without a pair is unset. */
  custom_colors: Partial<Record<ThemeMode, ColorPair>>
  revision: string
}

export const DEFAULT_APPEARANCE: AppearancePayload = {
  text_contrast: 'normal',
  body_font: 'system',
  theme: null,
  color_theme: DEFAULT_COLOR_THEME,
  custom_themes: {},
  font_scale: null,
  custom_colors: {},
  revision: '',
}

/** The `--bg`/`--fg` of the default colour theme, as the stylesheet paints it. */
export const DEFAULT_PAIRS: Record<ThemeMode, ColorPair> = {
  dark: colorThemePair(DEFAULT_COLOR_THEME, 'dark'),
  light: colorThemePair(DEFAULT_COLOR_THEME, 'light'),
}

export const CUSTOM_TOKEN_NAMES: (keyof CustomTokens)[] = [
  '--bg', '--bg2', '--bg3', '--bg-elev', '--fg', '--fg2', '--fg3', '--border', '--border-strong',
]

export const APPEARANCE_CACHE_KEY = 'ciao-appearance'
/** Paint cache of the engine theme; main.ts restores it before mount. */
export const THEME_STORAGE_KEY = 'ciao-theme'

export function isTheme(value: unknown): value is Theme {
  return value === 'dark' || value === 'light' || value === 'system'
}

export function isTextContrast(value: unknown): value is TextContrast {
  return value === 'normal' || value === 'soft'
}

export function isBodyFont(value: unknown): value is BodyFont {
  return value === 'system' || value === 'serif' || value === 'mono'
}

/** The person's own themes as last applied, so a partial change can still resolve one. */
let userThemes: UserThemes = {}

/** Sets the data attributes and inline properties the engine value drives. */
export function applyAppearanceToRoot(value: Partial<AppearancePayload>, root: HTMLElement): void {
  if (value.text_contrast === 'soft') root.dataset.textContrast = 'soft'
  else if (value.text_contrast === 'normal') delete root.dataset.textContrast
  if (value.body_font === 'serif' || value.body_font === 'mono') root.dataset.bodyFont = value.body_font
  else if (value.body_font === 'system') delete root.dataset.bodyFont
  if (value.custom_themes !== undefined) userThemes = value.custom_themes ?? {}
  if (isColorTheme(value.color_theme, userThemes)) {
    if (value.color_theme === DEFAULT_COLOR_THEME) delete root.dataset.colorTheme
    else root.dataset.colorTheme = value.color_theme
  }
  if (value.color_theme !== undefined || value.custom_themes !== undefined
    || value.text_contrast !== undefined || value.custom_colors !== undefined) {
    paintColors(value.custom_colors, root)
  }
}

/**
 * Writes the colour tokens of the showing mode inline on `root`: the user's
 * custom pair when it has one, else the named theme's palette, else nothing
 * (the stylesheet's default). A theme of the person's own that is deleted or
 * unreadable paints nothing either. A pair that does not pass the readability check
 * (a hand-edited file or request) is ignored rather than applied.
 *
 * `colors` is `undefined` when the caller did not say: a pair already painted
 * then stays, since it outranks the theme.
 */
function paintColors(colors: AppearancePayload['custom_colors'] | undefined, root: HTMLElement): void {
  if (colors === undefined && root.dataset.customColors) return
  for (const name of PAINTED_TOKEN_NAMES) root.style.removeProperty(name)
  delete root.dataset.customColors
  const mode: ThemeMode = root.classList.contains('theme-light') ? 'light' : 'dark'
  const pair = colors?.[mode]
  const result = pair ? checkCustomPair(pair) : null
  if (result?.ok) {
    for (const name of CUSTOM_TOKEN_NAMES) root.style.setProperty(name, result.tokens[name])
    root.dataset.customColors = mode
    return
  }
  const palette = colorThemeTokens(root.dataset.colorTheme, mode, root.dataset.textContrast === 'soft', userThemes)
  if (!palette) return
  for (const [name, value] of Object.entries(palette)) root.style.setProperty(name, value)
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
  document.documentElement.classList.toggle('theme-light', light)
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
