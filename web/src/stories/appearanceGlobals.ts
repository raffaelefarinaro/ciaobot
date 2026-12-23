/**
 * The workshop's appearance toolbar, applied through the same root hooks the
 * engine uses. Pure: the preview decorator owns when this runs, so nothing
 * here imports Vue.
 *
 * It never calls `applyTheme` (`lib/appearance.ts`): that writes `ciao-theme`
 * to localStorage, and a toolbar click in the workshop must not leave a
 * preference behind for the app on the same origin.
 */

import type { BodyFont } from '../lib/colorThemes'

export type StoryTheme = 'dark' | 'light'

export interface StoryAppearanceGlobals {
  /** Toolbar global; anything but `light` reads as the app's dark default. */
  theme?: StoryTheme
  font?: BodyFont
}

const LIGHT_CLASS = 'theme-light'

/** Applies the globals to `root` and returns a restore of its prior state. */
export function applyStoryAppearance(globals: StoryAppearanceGlobals, root: HTMLElement): () => void {
  const priorClass = root.getAttribute('class')
  const priorDataset = Object.entries(root.dataset) as [string, string][]
  apply(globals, root)
  return () => {
    if (priorClass === null) root.removeAttribute('class')
    else root.setAttribute('class', priorClass)
    for (const name of Object.keys(root.dataset)) delete root.dataset[name]
    for (const [name, value] of priorDataset) root.dataset[name] = value
  }
}

/**
 * The app's own hooks: the light class is a class, a theme's body font is a
 * `data-*` attribute that the stylesheet reads. The default removes it, so
 * re-applying is idempotent.
 */
function apply(globals: StoryAppearanceGlobals, root: HTMLElement): void {
  root.classList.toggle(LIGHT_CLASS, globals.theme === 'light')
  if (globals.font === 'serif' || globals.font === 'mono') root.dataset.bodyFont = globals.font
  else delete root.dataset.bodyFont
}
