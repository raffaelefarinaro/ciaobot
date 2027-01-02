// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { disclosure } from '../disclosureMotion'

afterEach(() => vi.unstubAllGlobals())

it('folds the whole outgoing section at its measured height, disabling input immediately', async () => {
  const section = document.createElement('section')
  const done = vi.fn()
  const animate = vi.fn(() => ({ finished: Promise.resolve() }))
  Object.defineProperties(section, { offsetHeight: { value: 143 }, animate: { value: animate } })
  disclosure.onLeave(section, done)
  expect(section.inert).toBe(true)
  expect(done).not.toHaveBeenCalled()
  expect(animate).toHaveBeenCalledWith([
    expect.objectContaining({ height: '0px' }), expect.objectContaining({ height: '143px' }),
  ], expect.objectContaining({ duration: 145, direction: 'reverse' }))
  await Promise.resolve()
  expect(done).toHaveBeenCalledOnce()
})

it('finishes both directions synchronously under reduced motion', () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  const section = document.createElement('section')
  const done = vi.fn()
  const animate = vi.fn()
  Object.defineProperties(section, { offsetHeight: { value: 143 }, animate: { value: animate } })
  disclosure.onEnter(section, done)
  disclosure.onLeave(section, done)
  expect(done).toHaveBeenCalledTimes(2)
  expect(animate).not.toHaveBeenCalled()
})
