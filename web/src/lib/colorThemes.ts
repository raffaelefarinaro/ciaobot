/**
 * Named colour themes: a catalogue of palettes the whole app can wear, plus
 * the themes a person defines themselves.
 *
 * A theme is a family with a dark and a light palette, so the Theme choice
 * (Dark, Light, System) keeps working whichever family is active. A palette
 * sets the surface, text and border tokens plus `--error-text`, and a set of
 * inks: one colour per kind of information (headings, emphasis, code, links,
 * project names, workspace names), so a reader can tell them apart at a
 * glance. The workspace accent and the other status colours stay the
 * stylesheet's.
 *
 * The first families follow the published colours of well-known editor
 * themes; the later ones (Matrix onwards) are Ciaobot's own, louder takes:
 * there the text itself carries the colour. All are adjusted where needed so
 * text clears WCAG AA (4.5:1). `colorThemes.test.ts` holds every palette to
 * the same rule, and the engine's `COLOR_THEMES` to these ids.
 */

import { AA_BODY, checkCustomPair, contrastRatio, mix, parseHex, toHex, type ColorPair, type ThemeMode } from './contrast'

export const THEME_TOKEN_NAMES = [
  '--bg', '--bg2', '--bg3', '--bg-elev', '--fg', '--fg2', '--fg3', '--border', '--border-strong',
  '--error-text',
] as const
export type ThemeTokenName = typeof THEME_TOKEN_NAMES[number]
export type ThemeTokens = Record<ThemeTokenName, string>

/** One colour per kind of information; the stylesheet falls back to plain text without them. */
export const INK_ROLES = ['heading', 'emphasis', 'code', 'link', 'project', 'workspace'] as const
export type InkRole = typeof INK_ROLES[number]
export const INK_TOKEN_NAMES = INK_ROLES.map((role) => `--ink-${role}`) as `--ink-${InkRole}`[]
export type InkTokens = Record<`--ink-${InkRole}`, string>

/** Every token a theme may write inline, so a repaint can clear them all. */
export const PAINTED_TOKEN_NAMES: string[] = [...THEME_TOKEN_NAMES, ...INK_TOKEN_NAMES]

export type TextContrast = 'normal' | 'soft'
export type BodyFont = 'system' | 'serif' | 'mono'

export interface ColorThemeDef {
  id: string
  /** A proper name, shown untranslated. */
  label: string
  modes: Record<ThemeMode, ThemeTokens>
  /** Absent for the default theme, which keeps the stylesheet's plain text. */
  inks?: Record<ThemeMode, Partial<InkTokens>>
  /** Absent for the system face. */
  font?: BodyFont
  /** Absent for normal contrast. */
  contrast?: TextContrast
}

function tokens(...values: string[]): ThemeTokens {
  return Object.fromEntries(THEME_TOKEN_NAMES.map((name, index) => [name, values[index]])) as ThemeTokens
}

function inks(...values: string[]): InkTokens {
  return Object.fromEntries(INK_TOKEN_NAMES.map((name, index) => [name, values[index]])) as InkTokens
}

export const DEFAULT_COLOR_THEME = 'default'

/** How far Soft text contrast moves `--fg` toward the page. */
const SOFT_FADE = 0.1

/**
 * `default` mirrors the stylesheet (a test locks it to app.css) and is never
 * written inline: it is here for previews and for seeding a new theme.
 */
export const COLOR_THEMES: ColorThemeDef[] = [
  {
    id: DEFAULT_COLOR_THEME,
    label: 'Ciaobot',
    modes: {
      dark: tokens('#1a1a2e', '#1f2240', '#2a2e54', '#23264a', '#e8e8f0', '#b4b4c4', '#8f90a8', '#2e3258', '#3a3f70', '#ff7f75'),
      light: tokens('#f4f4fa', '#ffffff', '#e6e8f4', '#fcfcfd', '#1a1a2e', '#5f607d', '#66687f', '#d2d4e3', '#b6b8cf', '#b3201f'),
    },
  },
  {
    id: 'solarized',
    label: 'Solarized',
    modes: {
      dark: tokens('#002b36', '#073642', '#104552', '#0a3c49', '#eee8d5', '#a1aca9', '#98a5a3', '#1a4f5c', '#2a6373', '#ff8c83'),
      light: tokens('#fdf6e3', '#fffbf0', '#eee8d5', '#fffdf6', '#073642', '#546b72', '#5c747d', '#e0d9c3', '#c9c2ab', '#b3201f'),
    },
    inks: {
      dark: inks('#c3a135', '#db926c', '#5bb3a7', '#6cacd3', '#9aa92b', '#df86a7'),
      light: inks('#786c17', '#b7491a', '#1e7c7a', '#1d72a7', '#597617', '#bf367c'),
    },
  },
  {
    id: 'gruvbox',
    label: 'Gruvbox',
    modes: {
      dark: tokens('#282828', '#32302f', '#45403d', '#3c3836', '#ebdbb2', '#d5c4a1', '#afa089', '#504945', '#665c54', '#ff928a'),
      light: tokens('#fbf1c7', '#f9f5d7', '#ebdbb2', '#fdf9e0', '#3c3836', '#504945', '#665c54', '#d5c4a1', '#bdae93', '#b3201f'),
    },
    inks: {
      dark: inks('#fabd2f', '#fd8521', '#8ec07c', '#8daa9b', '#b8bb26', '#d7939e'),
      light: inks('#91631e', '#af3a03', '#417455', '#076678', '#736e12', '#8f3f71'),
    },
  },
  {
    id: 'dracula',
    label: 'Dracula',
    modes: {
      dark: tokens('#282a36', '#2f3241', '#44475a', '#343746', '#f8f8f2', '#c9cbdb', '#97a1bf', '#44475a', '#565a72', '#ff9f98'),
      light: tokens('#fffbeb', '#fffdf5', '#efead3', '#fffef9', '#1f1f1f', '#524f3e', '#6c664b', '#ddd8c0', '#c4bfa6', '#b3201f'),
    },
    inks: {
      dark: inks('#bd93f9', '#ffb86c', '#50fa7b', '#8be9fd', '#f1fa8c', '#ff79c6'),
      light: inks('#644ac9', '#a34d14', '#14710a', '#036a96', '#846e15', '#a3144d'),
    },
  },
  {
    id: 'nord',
    label: 'Nord',
    modes: {
      dark: tokens('#2e3440', '#353c4a', '#434c5e', '#3b4252', '#eceff4', '#d8dee9', '#a7b0c2', '#434c5e', '#4c566a', '#ffaca5'),
      light: tokens('#eceff4', '#f8f9fb', '#d8dee9', '#ffffff', '#2e3440', '#434c5e', '#4c566a', '#cfd6e2', '#b4bdcc', '#b3201f'),
    },
    inks: {
      dark: inks('#88c0d0', '#ebcb8b', '#a3be8c', '#9cb5ce', '#8fbcbb', '#c5abc2'),
      light: inks('#3b6ea5', '#856718', '#4c733b', '#506a8c', '#2f7471', '#8a5a80'),
    },
  },
  {
    id: 'catppuccin',
    label: 'Catppuccin',
    modes: {
      dark: tokens('#1e1e2e', '#262637', '#313244', '#2a2a3d', '#cdd6f4', '#bac2de', '#9399b2', '#45475a', '#585b70', '#ff7f75'),
      light: tokens('#eff1f5', '#f8f9fc', '#dce0e8', '#ffffff', '#4c4f69', '#5c5f77', '#696c82', '#ccd0da', '#bcc0cc', '#b3201f'),
    },
    inks: {
      dark: inks('#cba6f7', '#fab387', '#a6e3a1', '#89b4fa', '#f9e2af', '#f5c2e7'),
      light: inks('#8839ef', '#9c583f', '#47734d', '#2563e0', '#7f654e', '#835d8b'),
    },
  },
  {
    id: 'tokyo-night',
    label: 'Tokyo Night',
    modes: {
      dark: tokens('#1a1b26', '#1f2335', '#292e42', '#24283b', '#c0caf5', '#a9b1d6', '#8a90b0', '#2f354b', '#3b4261', '#ff7f75'),
      light: tokens('#e1e2e7', '#f0f1f5', '#d0d3e0', '#f7f8fa', '#343b58', '#4c505e', '#546296', '#c4c8da', '#a8aecb', '#aa1e1d'),
    },
    inks: {
      dark: inks('#bb9af7', '#ff9e64', '#9ece6a', '#7aa2f7', '#e0af68', '#7dcfff'),
      light: inks('#7847bd', '#925416', '#51693f', '#315fa8', '#725d46', '#08698e'),
    },
  },
  {
    id: 'rose-pine',
    label: 'Rosé Pine',
    modes: {
      dark: tokens('#191724', '#1f1d2e', '#2f2b47', '#26233a', '#e0def4', '#b9b4d3', '#908caa', '#2e2a44', '#524f67', '#ff7f75'),
      light: tokens('#faf4ed', '#fffaf3', '#f2e9e1', '#fffcf8', '#575279', '#6a6590', '#716c8d', '#dfdad9', '#cecacd', '#b3201f'),
    },
    inks: {
      dark: inks('#c4a7e7', '#f6c177', '#9ccfd8', '#4e97b7', '#ebbcba', '#eb6f92'),
      light: inks('#766893', '#836964', '#57708a', '#286983', '#84637b', '#935d7a'),
    },
  },
  {
    id: 'one',
    label: 'One',
    modes: {
      dark: tokens('#282c34', '#2f343d', '#3a404b', '#333842', '#d7dae0', '#abb2bf', '#9ca3af', '#3e4451', '#4b5263', '#ff8c83'),
      light: tokens('#fafafa', '#ffffff', '#eaeaeb', '#ffffff', '#383a42', '#50525c', '#696c77', '#dbdbdc', '#c4c4c6', '#b3201f'),
    },
    inks: {
      dark: inks('#e5c07b', '#d19a66', '#98c379', '#61afef', '#56b6c2', '#c98cde'),
      light: inks('#916a18', '#986801', '#487d4a', '#3e6ccf', '#0979aa', '#a626a4'),
    },
  },
  {
    id: 'matrix',
    label: 'Matrix',
    modes: {
      dark: tokens('#000000', '#03140a', '#0a2a14', '#051c0d', '#00ff41', '#00c832', '#00a32a', '#0f3d1c', '#1a5c2c', '#ff7f75'),
      light: tokens('#e9ffe9', '#f6fff6', '#cdf5cd', '#fbfffb', '#003b0f', '#0a5c1f', '#1a6b2c', '#b0e0b0', '#8fcc8f', '#b3201f'),
    },
    inks: {
      dark: inks('#ccff00', '#ffffff', '#00ffd0', '#66e0ff', '#a8ff60', '#ffe600'),
      light: inks('#1f5c00', '#000000', '#00594d', '#005f8a', '#3d6600', '#665c00'),
    },
  },
  {
    id: 'amber',
    label: 'Amber Terminal',
    modes: {
      dark: tokens('#0d0800', '#1a1000', '#2e1d00', '#211500', '#ffb000', '#d99500', '#b37a00', '#3d2800', '#5c3d00', '#ff7f75'),
      light: tokens('#fff4d6', '#fffaea', '#f5e3b0', '#fffdf5', '#3d2600', '#5c3d0a', '#6b4a14', '#e6d09a', '#ccb478', '#b3201f'),
    },
    inks: {
      dark: inks('#ffe066', '#fff4d6', '#ff7a33', '#ffc94d', '#ff9d00', '#ff5c38'),
      light: inks('#7a4a00', '#1f1300', '#a33b00', '#8a5a00', '#995200', '#a32a0a'),
    },
  },
  {
    id: 'synthwave',
    label: 'Synthwave',
    modes: {
      dark: tokens('#241b2f', '#2a2139', '#3b2d52', '#34294a', '#ff7edb', '#c8b6e8', '#b893ce', '#4a3a66', '#6d4f99', '#ff7f75'),
      light: tokens('#ffe6f7', '#fff3fb', '#f9cdea', '#fff9fd', '#5a1a7a', '#7a2a8f', '#8a3a9a', '#f0b3dc', '#dc8fc4', '#b3201f'),
    },
    inks: {
      dark: inks('#fede5d', '#ff8b39', '#72f1b8', '#36f9f6', '#f97e72', '#fe5e8f'),
      light: inks('#9a5b00', '#b53d00', '#0e755a', '#00757a', '#b03a30', '#c2185b'),
    },
  },
  {
    id: 'cyberpunk',
    label: 'Cyberpunk',
    modes: {
      dark: tokens('#0b0c1a', '#12142b', '#1f2247', '#171a36', '#fcee0a', '#d6d08a', '#c8bd3c', '#2a2e5e', '#b3245a', '#ff7f75'),
      light: tokens('#fcee0a', '#fff75e', '#e6d800', '#fffa8a', '#0b0c1a', '#2a1a4a', '#3d2d5c', '#c9bd00', '#8a8200', '#aa1e1d'),
    },
    inks: {
      dark: inks('#ff2a6d', '#ffffff', '#05ffa1', '#00f0ff', '#ff9f1c', '#d16bff'),
      light: inks('#a8003d', '#000000', '#005c3a', '#004f8a', '#7a3500', '#5c0099'),
    },
  },
  {
    id: 'hot-dog-stand',
    label: 'Hot Dog Stand',
    modes: {
      dark: tokens('#7a0000', '#8f0000', '#a81400', '#990a00', '#ffff00', '#ffe680', '#ffd0a0', '#b33000', '#d98000', '#ffb9b3'),
      light: tokens('#ffff00', '#fff799', '#ffd400', '#fffccc', '#000000', '#5c0000', '#7a0000', '#ff0000', '#b30000', '#b3201f'),
    },
    inks: {
      dark: inks('#ffffff', '#ffb380', '#b8ffb8', '#9fe8ff', '#ffc9f0', '#c8ffe0'),
      light: inks('#b30000', '#5c2e00', '#004d1a', '#0000cc', '#7a0052', '#003d66'),
    },
  },
  {
    id: 'eight-bit',
    label: 'Eight-Bit',
    modes: {
      dark: tokens('#352879', '#40318d', '#4e3fa6', '#4a3a9e', '#f0edff', '#c3bcf7', '#bdb6ef', '#6c5eb5', '#8a7dd6', '#ffb2ac'),
      light: tokens('#e4e0ff', '#f3f1ff', '#cfc8fa', '#faf9ff', '#352879', '#40318d', '#5546b0', '#b9b0ee', '#9a8fe0', '#a11d1c'),
    },
    inks: {
      dark: inks('#edf171', '#ffffff', '#a9ff9f', '#85d4dc', '#ffb3b8', '#ffc27a'),
      light: inks('#5c5a00', '#1a1247', '#1f6b17', '#0f5f69', '#8a2f35', '#7a4a10'),
    },
  },
]

const BY_ID = new Map(COLOR_THEMES.map((theme) => [theme.id, theme]))

/** What a person stores for one side of their own theme: `#rrggbb` each. */
export type UserPalette = ColorPair & Partial<Record<InkRole, string>>
export interface UserTheme {
  label: string
  dark: UserPalette
  light: UserPalette
  /** Body font of the whole app; code stays monospace. Absent is the system face. */
  font?: BodyFont
  /** `soft` dims body text a little. Absent is normal. */
  contrast?: TextContrast
}
export type UserThemes = Record<string, UserTheme>

/** The id shape the engine accepts for a person's own theme. */
export const USER_THEME_ID = /^custom-[a-z0-9]+(?:-[a-z0-9]+)*$/
export const USER_THEME_ID_MAX = 48
export const USER_THEME_LABEL_MAX = 40
export const USER_THEMES_MAX = 24

const ERROR_TEXT: Record<ThemeMode, string> = {
  dark: COLOR_THEMES[0].modes.dark['--error-text'],
  light: COLOR_THEMES[0].modes.light['--error-text'],
}

/** `color` moved toward `toward` just far enough to read at AA on every surface. */
export function readableOn(color: string, toward: string, surfaces: string[]): string {
  for (let step = 0; step <= 20; step++) {
    const candidate = mix(color, toward, step / 20)
    if (surfaces.every((surface) => contrastRatio(candidate, surface) >= AA_BODY)) return candidate
  }
  return toward
}

/**
 * The full palette of one side of a person's theme, or `null` when its text
 * is not readable on its background. Surfaces and borders are derived from the
 * pair, except that the default theme's own pair keeps its stock palette. An ink
 * the person left out is not set, so the stylesheet's fallback shows; one that would be hard
 * to read is moved toward the text colour until it is not.
 */
export function userPaletteTokens(palette: UserPalette, mode: ThemeMode): (ThemeTokens & Partial<InkTokens>) | null {
  const check = checkCustomPair(palette)
  if (!check.ok) return null
  const stock = COLOR_THEMES[0].modes[mode]
  const isStock = check.tokens['--bg'] === stock['--bg'] && check.tokens['--fg'] === stock['--fg']
  const base = isStock ? stock : check.tokens
  const surfaces = [base['--bg'], base['--bg2'], base['--bg-elev']]
  const result: Record<string, string> = {
    ...base,
    '--error-text': readableOn(ERROR_TEXT[mode], mode === 'dark' ? '#ffffff' : '#000000', [...surfaces, base['--bg3']]),
  }
  for (const role of INK_ROLES) {
    const rgb = parseHex(palette[role] ?? '')
    if (rgb) result[`--ink-${role}`] = readableOn(toHex(rgb), base['--fg'], surfaces)
  }
  return result as ThemeTokens & Partial<InkTokens>
}

function split(all: ThemeTokens & Partial<InkTokens>): { modes: ThemeTokens; inks: Partial<InkTokens> } {
  return {
    modes: Object.fromEntries(THEME_TOKEN_NAMES.map((name) => [name, all[name]])) as ThemeTokens,
    inks: Object.fromEntries(INK_TOKEN_NAMES.filter((name) => all[name]).map((name) => [name, all[name]])),
  }
}

/** A person's theme as a catalogue entry, or `null` when either side is unreadable. */
export function userThemeDef(id: string, theme: UserTheme): ColorThemeDef | null {
  const dark = userPaletteTokens(theme.dark, 'dark')
  const light = userPaletteTokens(theme.light, 'light')
  if (!dark || !light) return null
  const sides = { dark: split(dark), light: split(light) }
  return {
    id,
    label: theme.label,
    modes: { dark: sides.dark.modes, light: sides.light.modes },
    inks: { dark: sides.dark.inks, light: sides.light.inks },
    font: theme.font,
    contrast: theme.contrast,
  }
}

/** The body text of a theme, dimmed when its contrast is Soft, unless that would leave it hard to read. */
export function bodyText(pair: ColorPair, contrast: TextContrast | undefined): string {
  if (contrast !== 'soft') return pair.fg
  const dimmed = mix(pair.fg, pair.bg, SOFT_FADE)
  return checkCustomPair({ bg: pair.bg, fg: dimmed }).ok ? dimmed : pair.fg
}

/** The theme with this id: a built-in one, else one of the person's own. */
export function findColorTheme(id: string | undefined, userThemes: UserThemes = {}): ColorThemeDef | null {
  if (!id) return null
  const builtin = BY_ID.get(id)
  if (builtin) return builtin
  return Object.hasOwn(userThemes, id) ? userThemeDef(id, userThemes[id]) : null
}

export function isBuiltinColorTheme(value: unknown): value is string {
  return typeof value === 'string' && BY_ID.has(value)
}

export function isColorTheme(value: unknown, userThemes: UserThemes = {}): value is string {
  return isBuiltinColorTheme(value) || (typeof value === 'string' && Object.hasOwn(userThemes, value))
}

/** The background and text of a theme's palette, for previews and seeds. */
export function colorThemePair(id: string, mode: ThemeMode, userThemes: UserThemes = {}): ColorPair {
  const palette = (findColorTheme(id, userThemes) ?? COLOR_THEMES[0]).modes[mode]
  return { bg: palette['--bg'], fg: palette['--fg'] }
}

/**
 * The tokens to write inline for a theme, or `null` for the default (and for
 * an id this build does not know), which the stylesheet already paints.
 */
export function colorThemeTokens(
  id: string | undefined,
  mode: ThemeMode,
  userThemes: UserThemes = {},
): Record<string, string> | null {
  if (!id || id === DEFAULT_COLOR_THEME) return null
  const theme = findColorTheme(id, userThemes)
  if (!theme) return null
  const palette = theme.modes[mode]
  return {
    ...palette,
    ...theme.inks?.[mode],
    '--fg': bodyText({ bg: palette['--bg'], fg: palette['--fg'] }, theme.contrast),
  }
}

/** A starting point for a person's own theme: a copy of an existing one. */
export function userThemeFrom(id: string, label: string, userThemes: UserThemes = {}): UserTheme {
  if (Object.hasOwn(userThemes, id)) {
    const own = userThemes[id]
    return { ...own, label, dark: { ...own.dark }, light: { ...own.light } }
  }
  const theme = BY_ID.get(id) ?? COLOR_THEMES[0]
  const side = (mode: ThemeMode): UserPalette => {
    const palette: UserPalette = { bg: theme.modes[mode]['--bg'], fg: theme.modes[mode]['--fg'] }
    for (const role of INK_ROLES) {
      const ink = theme.inks?.[mode][`--ink-${role}`]
      if (ink) palette[role] = ink
    }
    return palette
  }
  return { label, dark: side('dark'), light: side('light') }
}

/** A fresh id for a theme of this name that no existing theme has. */
export function newUserThemeId(label: string, userThemes: UserThemes = {}): string {
  const slug = label.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 24).replace(/-+$/, '') || 'theme'
  let id = `custom-${slug}`
  for (let n = 2; Object.hasOwn(userThemes, id); n++) id = `custom-${slug}-${n}`
  return id
}
