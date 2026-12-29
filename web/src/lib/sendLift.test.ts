import { expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { rememberHomeLift, takeHomeLift } from './sendLift'

const lift = { x: 0, y: 0, draft: 'Same prompt', width: 200, font: '', whiteSpace: '', fontSize: 16, chips: [] }

it('hands the Home origin only to the original bubble and only once', () => {
  const pending = { content: 'Same prompt', send_id: '' }
  rememberHomeLift(pending, lift, () => true)
  expect(takeHomeLift({ ...pending })).toBeUndefined()
  pending.send_id = 'connected'
  expect(takeHomeLift(pending)).toBe(lift)
  expect(takeHomeLift(pending)).toBeUndefined()
})

it('drops a stale Home origin if the user opens the chat later', () => {
  vi.useFakeTimers()
  try {
    const message = {}
    rememberHomeLift(message, lift, () => false)
    vi.advanceTimersByTime(1000)
    expect(takeHomeLift(message)).toBeUndefined()
    const active = ref(true)
    rememberHomeLift(message, lift, () => active.value)
    vi.advanceTimersByTime(2000)
    expect(takeHomeLift(message)).toBe(lift)
    rememberHomeLift(message, lift, () => active.value)
    active.value = false
    expect(takeHomeLift(message)).toBeUndefined()
  } finally {
    vi.useRealTimers()
  }
})
