// @vitest-environment jsdom
import { createApp } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { installI18n, languagePreference, t } from './index'
import catalog from './catalogs/it'
import { classifyError } from '../lib/errorAttribution'
import { SYSTEM_SETTING_TITLES } from '../lib/chatActions'
import { entrySentence, undoSeed, type ChangeEntry } from '../lib/changesFeed'
import { cadenceSummary } from '../lib/scheduleClock'
import { settingsControls } from '../lib/settingsSearch'
import { SHARED_BRAIN_PRIVACY } from '../lib/sharedBrain'
import { MEMORY_TYPE_META } from '../stores/memoryMap'
import type { Schedule } from '../lib/types'

const app = createApp({ render: () => null })

beforeEach(async () => {
  installI18n(app)
  languagePreference.value = 'it'
  await vi.waitFor(() => expect(t('Settings')).toBe('Impostazioni'))
})
afterEach(() => { languagePreference.value = 'auto' })

it('finds Settings controls by their translated aliases and by the English ones', () => {
  const [, , aliases] = settingsControls(null).appearance.find(row => row[0] === 'Theme')!
  expect(aliases).toContain('Dark')
  expect(aliases).toContain('Scuro')
})

it('has a translation for the labels that reach t() through a table', () => {
  const samples = ['login expired', 'out of credits', 'usage limit', 'failed to fetch', 'timed out', 'forbidden', 'http 500', 'model', '']
  const words = [
    ...samples.flatMap(text => { const { label, copy } = classifyError(text); return [label, copy] }),
    ...Object.values(SYSTEM_SETTING_TITLES),
    ...Object.values(MEMORY_TYPE_META).map(meta => meta.label),
    SHARED_BRAIN_PRIVACY,
  ]
  expect(words.filter(word => !Object.hasOwn(catalog, word))).toEqual([])
})

it('composes sentences in the interface language', () => {
  const schedule = { frequency: 'daily', daily_time_utc: '08:00' } as Schedule
  expect(cadenceSummary(schedule)).toMatch(/^Ogni giorno/)
})

it('keeps the undo message for the model in English', () => {
  const entry = { id: 'x', kind: 'memory-remove', quote: 'A line', path: '', by: { kind: 'chat' } } as unknown as ChangeEntry
  expect(entrySentence(entry)).toMatch(/^Sostituito o rimosso/)
  expect(undoSeed(entry, { pinned: 'log.md', undoLogPath: 'log.md' })).toContain('Changed by: A chat, with you')
})
