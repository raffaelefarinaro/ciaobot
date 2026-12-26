import { expect, it } from 'vitest'
import { languages } from './index'
import { SETTINGS_NAV } from '../lib/settingsNav'

const files = import.meta.glob<Record<string, string>>('./catalogs/*.ts', { eager: true, import: 'default' })
const sources = Object.keys(files['./catalogs/it.ts']).sort()

it('includes the dynamically translated Settings destinations', () => {
  for (const entry of SETTINGS_NAV) expect(sources).toContain(entry.label)
})

it('supplies complete translations for each supported language and preserves placeholders', () => {
  expect(Object.keys(files).sort()).toEqual(Object.keys(languages)
    .filter(language => language !== 'en').map(language => `./catalogs/${language}.ts`).sort())
  const placeholders = (s: string) => (s.match(/\{[\w]+\}/g) ?? []).sort()
  for (const [file, messages] of Object.entries(files)) {
    expect(Object.keys(messages).sort(), file).toEqual(sources)
    for (const [source, translation] of Object.entries(messages)) {
      const key = `${file}: ${source}`
      expect(translation.trim(), key).toBeTruthy()
      expect(placeholders(translation), key).toEqual(placeholders(source))
    }
  }
})

it('has a translation for every literal passed to t in interface source files', () => {
  const components = import.meta.glob<string>(
    ['../components/**/*.vue', '../lib/*.ts', '../composables/*.ts', '../stores/*.ts', '!../**/*.test.ts'],
    { query: '?raw', eager: true, import: 'default' },
  )
  const missing = new Set<string>()
  for (const source of Object.values(components)) {
    if (!source.includes('/i18n')) continue
    for (const match of source.matchAll(/(?<![\w.])t\(\s*(['"])((?:\\.|(?!\1)[^\\\n])*)\1\s*\)/g)) {
      const key = match[2].replace(/\\(['"\\])/g, '$1')
      if (!Object.hasOwn(files['./catalogs/it.ts'], key)) missing.add(key)
    }
  }
  expect([...missing].sort()).toEqual([])
})
