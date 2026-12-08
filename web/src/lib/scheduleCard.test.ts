import { describe, expect, it } from 'vitest'
import {
  scheduleCardFromHistory,
  scheduleCardFromResult,
  scheduleCardState,
  scheduleCardTitle,
} from './scheduleCard'

const saved = { id: 'sch_1', action: 'create', title: 'Morning digest' }

describe('schedule card from a tool result', () => {
  it('derives a card from a saved create or update', () => {
    expect(scheduleCardFromResult({ schedule: saved })).toEqual({ id: 'sch_1', action: 'create', title: 'Morning digest' })
    expect(scheduleCardFromResult({ schedule: { id: 'sch_1', action: 'update' } }))
      .toEqual({ id: 'sch_1', action: 'update', title: '' })
  })

  it('never derives one from an error, a subagent call or a result without a saved schedule', () => {
    expect(scheduleCardFromResult({ is_error: true, schedule: saved })).toBeNull()
    expect(scheduleCardFromResult({ parent_tool_use_id: 'p', schedule: saved })).toBeNull()
    expect(scheduleCardFromResult({})).toBeNull()
  })

  it('refuses a preview, a draft or a schedule without an id', () => {
    expect(scheduleCardFromResult({ schedule: { id: 'preview', action: 'preview' } })).toBeNull()
    expect(scheduleCardFromResult({ schedule: { id: 'd1', action: 'draft' } })).toBeNull()
    expect(scheduleCardFromResult({ schedule: { id: '', action: 'create' } })).toBeNull()
    expect(scheduleCardFromResult({ schedule: 'sch_1' })).toBeNull()
  })

  it('reads history rows the same way', () => {
    expect(scheduleCardFromHistory(saved)).toEqual({ id: 'sch_1', action: 'create', title: 'Morning digest' })
    expect(scheduleCardFromHistory({ id: 'sch_1', action: 'update', title: 3 })).toEqual({ id: 'sch_1', action: 'update', title: '' })
    expect(scheduleCardFromHistory(undefined)).toBeNull()
    expect(scheduleCardFromHistory({ action: 'create' })).toBeNull()
  })
})

describe('schedule card state', () => {
  it('reads a listed schedule as active or paused', () => {
    expect(scheduleCardState({ schedule: { enabled: true }, confirmed: false, failed: false })).toBe('active')
    expect(scheduleCardState({ schedule: { enabled: false }, confirmed: true, failed: true })).toBe('paused')
  })

  it('keeps loading apart from removed until a read has settled', () => {
    expect(scheduleCardState({ schedule: undefined, confirmed: false, failed: false })).toBe('loading')
    expect(scheduleCardState({ schedule: undefined, confirmed: true, failed: false })).toBe('removed')
  })

  it('does not call a schedule removed when the read failed', () => {
    expect(scheduleCardState({ schedule: undefined, confirmed: true, failed: true })).toBe('unavailable')
  })
})

describe('schedule card title', () => {
  const card = { id: 'sch_1', action: 'create' as const, title: 'From result' }
  it('prefers the live title, then the result title, then the prompt', () => {
    expect(scheduleCardTitle(card, { title: 'Live', prompt: 'p' })).toBe('Live')
    expect(scheduleCardTitle(card, { title: '', prompt: 'p' })).toBe('From result')
    expect(scheduleCardTitle({ ...card, title: '' }, { title: '', prompt: 'Check inbox\nmore' })).toBe('Check inbox')
    expect(scheduleCardTitle({ ...card, title: '' }, undefined)).toBe('Schedule')
  })
})
