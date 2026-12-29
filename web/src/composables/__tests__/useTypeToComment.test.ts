// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, nextTick, ref, type Ref } from 'vue'
import { useTypeToComment } from '../useTypeToComment'

type Harness = {
  opened: string[]
  images: File[][]
  ready: Ref<boolean>
  draft: Ref<object | null>
  active: ReturnType<typeof ref<boolean>>
}

let harness: Harness
let wrapper: ReturnType<typeof mount> | null = null

function mountHarness(): void {
  const active = ref(true)
  harness = { opened: [], active, images: [], ready: ref(true), draft: ref<object | null>(null) }
  const Host = defineComponent({
    setup() {
      useTypeToComment({
        isActive: () => !!active.value,
        open: (text: string) => {
          harness.opened.push(text)
          harness.draft.value = { text }
        },
        draft: () => harness.draft.value,
        popover: () => harness.ready.value ? { attach(files) { harness.images.push(files) } } : null,
      })
      return () => null
    },
  })
  wrapper = mount(Host, { attachTo: document.body })
}

function press(key: string, init: KeyboardEventInit = {}, target?: EventTarget): boolean {
  const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  ;(target ?? document.body).dispatchEvent(e)
  return e.defaultPrevented
}

function paste(text: string, files: File[] = [], target?: EventTarget): boolean {
  const e = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(e, 'clipboardData', {
    value: { getData: () => text, files },
  })
  ;(target ?? document.body).dispatchEvent(e)
  return e.defaultPrevented
}

describe('useTypeToComment', () => {
  beforeEach(() => { mountHarness() })
  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    document.body.innerHTML = ''
  })

  it('opens the composer seeded with the typed character', () => {
    expect(press('h')).toBe(true)
    expect(harness.opened).toEqual(['h'])
  })

  it('ignores keys that are not a single printable character', () => {
    press('Enter')
    press('ArrowDown')
    press('Escape')
    press('Shift')
    expect(harness.opened).toEqual([])
  })

  it('leaves space alone so it still scrolls', () => {
    expect(press(' ')).toBe(false)
    expect(harness.opened).toEqual([])
  })

  it('ignores an IME composition keystroke', () => {
    press('a', { })
    harness.opened.length = 0
    const e = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true })
    Object.defineProperty(e, 'isComposing', { value: true })
    document.body.dispatchEvent(e)
    expect(harness.opened).toEqual([])
  })

  it('ignores Safari\'s keyCode 229 composition keystroke', () => {
    // Safari starts IME composition with keyCode 229 and isComposing unset.
    const e = new KeyboardEvent('keydown', { key: 'n', bubbles: true, cancelable: true })
    Object.defineProperty(e, 'keyCode', { value: 229 })
    document.body.dispatchEvent(e)
    expect(e.defaultPrevented).toBe(false)
    expect(harness.opened).toEqual([])
  })

  it('does not steal typing aimed at a field', () => {
    const input = document.createElement('textarea')
    document.body.appendChild(input)
    expect(press('h', {}, input)).toBe(false)
    expect(harness.opened).toEqual([])
  })

  it('does nothing when no selection is anchored', async () => {
    harness.active.value = false
    await nextTick()
    press('h')
    paste('hello')
    expect(harness.opened).toEqual([])
  })

  it('opens with the pasted text', () => {
    expect(paste('pasted note')).toBe(true)
    expect(harness.opened).toEqual(['pasted note'])
  })

  it('passes pasted images to the newly opened popover after render', async () => {
    const png = new File(['x'], 'shot.png', { type: 'image/png' })
    const txt = new File(['x'], 'notes.txt', { type: 'text/plain' })
    expect(paste('', [png, txt])).toBe(true)
    expect(harness.opened).toEqual([''])
    expect(harness.images).toEqual([])
    await nextTick()
    expect(harness.images).toEqual([[png]])
  })

  it('waits for a lazy popover and attaches exactly once', async () => {
    harness.ready.value = false
    const png = new File(['x'], 'shot.png', { type: 'image/png' })
    expect(paste('caption', [png])).toBe(true)
    await nextTick()
    expect(harness.opened).toEqual(['caption'])
    expect(harness.images).toEqual([])
    harness.ready.value = true
    await nextTick()
    harness.draft.value = {}
    await nextTick()
    expect(harness.images).toEqual([[png]])
  })

  it('never sends a cancelled seed into a replacement draft', async () => {
    harness.ready.value = false
    paste('', [new File(['x'], 'shot.png', { type: 'image/png' })])
    await nextTick()
    harness.draft.value = {}
    harness.ready.value = true
    await nextTick()
    expect(harness.images).toEqual([])
  })

  it('ignores an empty paste', () => {
    expect(paste('   ')).toBe(false)
    expect(harness.opened).toEqual([])
  })

  it('leaves other shortcuts to the browser', () => {
    expect(press('c', { metaKey: true })).toBe(false)
    expect(press('a', { ctrlKey: true })).toBe(false)
    expect(harness.opened).toEqual([])
  })

  it('stops listening once the component unmounts', () => {
    wrapper?.unmount()
    wrapper = null
    press('h')
    expect(harness.opened).toEqual([])
  })
})
