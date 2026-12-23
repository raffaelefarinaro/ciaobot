import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { AA_BODY, contrastRatio, type ThemeMode } from './contrast'
import {
  COLOR_THEMES,
  DEFAULT_COLOR_THEME,
  INK_TOKEN_NAMES,
  THEME_TOKEN_NAMES,
  bodyText,
  USER_THEME_ID,
  colorThemePair,
  colorThemeTokens,
  findColorTheme,
  isColorTheme,
  newUserThemeId,
  userPaletteTokens,
  userThemeDef,
  userThemeFrom,
  type UserTheme,
} from './colorThemes'

const appCss = readFileSync(fileURLToPath(new URL('../styles/app.css', import.meta.url)), 'utf8')
const MODES: ThemeMode[] = ['dark', 'light']
/** The lowest ratio an accent may have as a control or large label on the page (WCAG 1.4.11). */
const AA_NON_TEXT = 3

function rootBlock(mode: ThemeMode): string {
  const match = (mode === 'dark' ? /^:root \{([^}]*)\}/m : /^:root\.theme-light \{([^}]*)\}/m).exec(appCss)
  expect(match).not.toBeNull()
  return match![1]
}

function accents(mode: ThemeMode): string[] {
  const blocks = [...appCss.matchAll(/^(:root\.theme-light )?\[data-workspace-color="[a-z]+"\]\s*\{([^}]*)\}/gm)]
    .filter((match) => Boolean(match[1]) === (mode === 'light'))
  expect(blocks.length).toBeGreaterThanOrEqual(9)
  return blocks.map((match) => /--accent:\s*(#[0-9a-fA-F]{6})/.exec(match[2])![1])
}

describe('colour theme catalogue', () => {
  it('lists the default first and gives every theme a unique slug and a name', () => {
    expect(COLOR_THEMES[0].id).toBe(DEFAULT_COLOR_THEME)
    const ids = COLOR_THEMES.map((theme) => theme.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const theme of COLOR_THEMES) {
      expect(theme.id).toMatch(/^[a-z]+(-[a-z]+)*$/)
      expect(theme.label.trim()).toBeTruthy()
    }
  })

  it('gives every palette every token as a lowercase #rrggbb', () => {
    for (const theme of COLOR_THEMES) {
      for (const mode of MODES) {
        expect(Object.keys(theme.modes[mode]).sort(), `${theme.id} ${mode}`).toEqual([...THEME_TOKEN_NAMES].sort())
        for (const name of THEME_TOKEN_NAMES) {
          expect(theme.modes[mode][name], `${theme.id} ${mode} ${name}`).toMatch(/^#[0-9a-f]{6}$/)
        }
      }
    }
  })

  it('gives every theme but the default one ink per kind of information, on both sides', () => {
    expect(COLOR_THEMES[0].inks).toBeUndefined()
    for (const theme of COLOR_THEMES.slice(1)) {
      for (const mode of MODES) {
        const inks = theme.inks![mode]
        expect(Object.keys(inks).sort(), `${theme.id} ${mode}`).toEqual([...INK_TOKEN_NAMES].sort())
        for (const name of INK_TOKEN_NAMES) expect(inks[name], `${theme.id} ${mode} ${name}`).toMatch(/^#[0-9a-f]{6}$/)
        // The point of inks is telling kinds apart: no two share a colour.
        expect(new Set(Object.values(inks)).size, `${theme.id} ${mode}`).toBe(INK_TOKEN_NAMES.length)
      }
    }
  })

  it('declares every ink in the stylesheet, unset, so fallbacks apply by default', () => {
    const css = rootBlock('dark')
    for (const name of INK_TOKEN_NAMES) expect(css, name).toMatch(new RegExp(`${name}:\\s*initial;`))
  })

  it('mirrors the stylesheet for the default theme', () => {
    for (const mode of MODES) {
      const css = rootBlock(mode)
      for (const name of THEME_TOKEN_NAMES) {
        const match = new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`).exec(css)
        expect(match, `${mode} ${name}`).not.toBeNull()
        expect(COLOR_THEMES[0].modes[mode][name], `${mode} ${name}`).toBe(match![1].toLowerCase())
      }
    }
  })
})

describe('colour theme readability', () => {
  const cases = COLOR_THEMES.flatMap((theme) => MODES.map((mode) => ({ theme, mode })))

  it.each(cases)('$theme.id $mode keeps text at AA on every surface it sits on', ({ theme, mode }) => {
    const p = theme.modes[mode]
    const surfaces = [p['--bg'], p['--bg2'], p['--bg-elev']]
    for (const surface of [...surfaces, p['--bg3']]) {
      expect(contrastRatio(p['--fg'], surface), `--fg on ${surface}`).toBeGreaterThanOrEqual(AA_BODY)
      expect(contrastRatio(p['--fg2'], surface), `--fg2 on ${surface}`).toBeGreaterThanOrEqual(AA_BODY)
      expect(contrastRatio(p['--error-text'], surface), `--error-text on ${surface}`).toBeGreaterThanOrEqual(AA_BODY)
    }
    // Metadata text is not drawn on hovered rows.
    for (const surface of surfaces) {
      expect(contrastRatio(p['--fg3'], surface), `--fg3 on ${surface}`).toBeGreaterThanOrEqual(AA_BODY)
    }
  })

  it.each(cases.filter(({ theme }) => theme.inks))('$theme.id $mode keeps every ink at AA where it is drawn', ({ theme, mode }) => {
    const p = theme.modes[mode]
    for (const [name, ink] of Object.entries(theme.inks![mode])) {
      for (const surface of [p['--bg'], p['--bg2'], p['--bg-elev']]) {
        expect(contrastRatio(ink, surface), `${name} on ${surface}`).toBeGreaterThanOrEqual(AA_BODY)
      }
    }
  })

  it.each(cases)('a Soft copy of $theme.id $mode keeps text at AA, hover included', ({ theme, mode }) => {
    const soft = { 'custom-soft': { ...userThemeFrom(theme.id, 'Soft'), contrast: 'soft' as const } }
    const p = colorThemeTokens('custom-soft', mode, soft)!
    for (const surface of [p['--bg'], p['--bg2'], p['--bg3'], p['--bg-elev']]) {
      expect(contrastRatio(p['--fg'], surface), `soft --fg on ${surface}`).toBeGreaterThanOrEqual(AA_BODY)
    }
  })

  it('does not dim text that Soft would make hard to read', () => {
    expect(bodyText({ bg: '#1a1a2e', fg: '#e8e8f0' }, 'soft')).toBe('#d3d3dd')
    expect(bodyText({ bg: '#ffffff', fg: '#666666' }, 'soft')).toBe('#666666')
  })

  it.each(cases)('$theme.id $mode keeps every workspace accent distinguishable on the page', ({ theme, mode }) => {
    const p = theme.modes[mode]
    for (const accent of accents(mode)) {
      expect(contrastRatio(accent, p['--bg']), `${accent} on --bg`).toBeGreaterThanOrEqual(AA_NON_TEXT)
      expect(contrastRatio(accent, p['--bg2']), `${accent} on --bg2`).toBeGreaterThanOrEqual(AA_NON_TEXT)
    }
  })

  it('keeps each side on its side: dark palettes are dark, light ones light', () => {
    for (const theme of COLOR_THEMES) {
      expect(contrastRatio(theme.modes.dark['--bg'], '#000000'), theme.id).toBeLessThan(3)
      expect(contrastRatio(theme.modes.light['--bg'], '#ffffff'), theme.id).toBeLessThan(1.5)
    }
  })
})

describe('colour theme lookups', () => {
  it('knows its ids and nothing else', () => {
    expect(isColorTheme('nord')).toBe(true)
    expect(isColorTheme('default')).toBe(true)
    expect(isColorTheme('no-such-theme')).toBe(false)
    expect(isColorTheme(undefined)).toBe(false)
    expect(isColorTheme(['nord'])).toBe(false)
  })

  it('paints nothing inline for the default or an unknown id', () => {
    expect(colorThemeTokens('default', 'dark')).toBeNull()
    expect(colorThemeTokens(undefined, 'dark')).toBeNull()
    expect(colorThemeTokens('no-such-theme', 'light')).toBeNull()
  })

  it('returns the palette of the mode, with only --fg moved by a Soft theme', () => {
    const normal = colorThemeTokens('gruvbox', 'dark')!
    expect(normal['--bg']).toBe('#282828')
    expect(colorThemeTokens('gruvbox', 'light')!['--bg']).toBe('#fbf1c7')
    expect(normal['--ink-link']).toBe(COLOR_THEMES.find((theme) => theme.id === 'gruvbox')!.inks!.dark['--ink-link'])
    const plain = userThemeFrom('gruvbox', 'Copy')
    const themes = { 'custom-plain': plain, 'custom-soft': { ...plain, contrast: 'soft' as const } }
    const own = colorThemeTokens('custom-plain', 'dark', themes)!
    const soft = colorThemeTokens('custom-soft', 'dark', themes)!
    expect(soft['--fg']).not.toBe(own['--fg'])
    expect({ ...soft, '--fg': own['--fg'] }).toEqual(own)
  })

  it('falls back to the default pair for an unknown id', () => {
    expect(colorThemePair('nord', 'dark')).toEqual({ bg: '#2e3440', fg: '#eceff4' })
    expect(colorThemePair('no-such-theme', 'light')).toEqual(colorThemePair('default', 'light'))
  })
})

describe('a person\'s own themes', () => {
  const mine: UserTheme = {
    label: 'Mine',
    dark: { bg: '#101018', fg: '#e8e8f0', heading: '#ffcc00', link: '#101019' },
    light: { bg: '#fdf6e3', fg: '#2b2b2b', code: '#fdf6e4' },
  }

  it('derives a full palette from the pair and keeps the person\'s readable inks', () => {
    const dark = userPaletteTokens(mine.dark, 'dark')!
    expect(dark['--bg']).toBe('#101018')
    expect(dark['--fg']).toBe('#e8e8f0')
    expect(dark['--ink-heading']).toBe('#ffcc00')
    // A role the person left out is not set, so the stylesheet's fallback shows.
    expect(Object.keys(dark)).not.toContain('--ink-project')
    for (const name of THEME_TOKEN_NAMES) expect(dark[name], name).toMatch(/^#[0-9a-f]{6}$/)
  })

  it('paints the default pair as the stock palette, so an untouched side looks as before', () => {
    for (const mode of ['dark', 'light'] as const) {
      expect(userPaletteTokens(colorThemePair('default', mode), mode)).toEqual(COLOR_THEMES[0].modes[mode])
    }
  })

  it('moves an unreadable ink toward the text colour until it reads at AA', () => {
    const dark = userPaletteTokens(mine.dark, 'dark')!
    expect(dark['--ink-link']).not.toBe('#101019')
    const light = userPaletteTokens(mine.light, 'light')!
    for (const palette of [dark, light]) {
      for (const name of [...INK_TOKEN_NAMES, '--error-text'] as const) {
        const color = palette[name]
        if (!color) continue
        for (const surface of [palette['--bg'], palette['--bg2'], palette['--bg-elev']]) {
          expect(contrastRatio(color, surface), `${name} on ${surface}`).toBeGreaterThanOrEqual(AA_BODY)
        }
      }
    }
  })

  it('paints nothing for a side whose text cannot be read on its background', () => {
    const unreadable = { ...mine, light: { bg: '#ffffff', fg: '#eeeeee' } }
    expect(userPaletteTokens(unreadable.light, 'light')).toBeNull()
    expect(userThemeDef('custom-bad', unreadable)).toBeNull()
    expect(colorThemeTokens('custom-bad', 'dark', { 'custom-bad': unreadable })).toBeNull()
  })

  it('resolves by id next to the built-in themes, which win a clash', () => {
    const themes = { 'custom-mine': mine, nord: mine }
    expect(findColorTheme('custom-mine', themes)!.label).toBe('Mine')
    expect(findColorTheme('nord', themes)!.label).toBe('Nord')
    expect(findColorTheme('custom-gone', themes)).toBeNull()
    expect(isColorTheme('custom-mine', themes)).toBe(true)
    expect(isColorTheme('custom-mine')).toBe(false)
    expect(isColorTheme('toString', themes)).toBe(false)
    expect(colorThemeTokens('custom-mine', 'light', themes)!['--bg']).toBe('#fdf6e3')
    expect(colorThemePair('custom-mine', 'dark', themes)).toEqual({ bg: '#101018', fg: '#e8e8f0' })
  })

  it('starts a new theme from an existing one, inks included', () => {
    const copy = userThemeFrom('synthwave', 'Copy')
    const synthwave = COLOR_THEMES.find((theme) => theme.id === 'synthwave')!
    expect(copy.label).toBe('Copy')
    expect(copy.dark.bg).toBe(synthwave.modes.dark['--bg'])
    expect(copy.light.link).toBe(synthwave.inks!.light['--ink-link'])
    // The default has no inks, so neither does its copy.
    expect(userThemeFrom('default', 'Plain').dark).toEqual({ bg: '#1a1a2e', fg: '#e8e8f0' })
    const again = userThemeFrom('custom-mine', 'Again', { 'custom-mine': mine })
    expect(again.dark).toEqual(mine.dark)
    expect(again.dark).not.toBe(mine.dark)
    const styled = { ...mine, font: 'serif' as const, contrast: 'soft' as const }
    expect(userThemeFrom('custom-mine', 'Again', { 'custom-mine': styled })).toEqual({ ...styled, label: 'Again' })
  })

  it('makes ids the engine accepts and never reuses one', () => {
    expect(newUserThemeId('Rosé & Gold!')).toBe('custom-rose-gold')
    expect(newUserThemeId('   ')).toBe('custom-theme')
    expect(newUserThemeId('Mine', { 'custom-mine': mine })).toBe('custom-mine-2')
    for (const label of ['Rosé & Gold!', '主题', 'x'.repeat(80), '-- a --']) {
      const id = newUserThemeId(label)
      expect(id).toMatch(USER_THEME_ID)
      expect(id.length).toBeLessThanOrEqual(48)
    }
  })
})
