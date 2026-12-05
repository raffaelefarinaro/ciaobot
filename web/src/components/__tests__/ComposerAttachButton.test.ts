// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { flushPromises } from '@vue/test-utils'
import ComposerAttachButton from '../ComposerAttachButton.vue'

let wrapper: VueWrapper | null = null

function mountButton(inPlaceAvailable: boolean) {
  wrapper = mount(ComposerAttachButton, {
    props: { inPlaceAvailable },
    attachTo: document.body,
  })
  return wrapper
}

const trigger = () => wrapper!.get<HTMLButtonElement>('.composer-attach-btn').element
const items = () => Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))

async function openMenu() {
  trigger().focus()
  trigger().click()
  await flushPromises()
  await nextTick()
}

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

describe('ComposerAttachButton', () => {
  it('opens one Attach control with a copy and a path choice in the app', async () => {
    const w = mountButton(true)
    await vi.dynamicImportSettled()
    expect(trigger().getAttribute('aria-haspopup')).toBe('menu')
    expect(trigger().getAttribute('aria-label')).toBe('Attach')

    await openMenu()

    expect(items().map(el => el.textContent)).toEqual([
      'Attach a copyCopies the file into the project and attaches it. Images go in as images.',
      'Use in placeNothing is copied. The agent gets the path of the file or folder on this Mac and reads it there.',
    ])

    items()[1].click()
    await flushPromises()
    expect(w.emitted('in-place')).toHaveLength(1)

    await openMenu()
    items()[0].click()
    await flushPromises()
    expect(w.emitted('copy')).toHaveLength(1)
  })

  it('keeps a browser tab on the copy picker alone', async () => {
    const w = mountButton(false)
    expect(trigger().getAttribute('aria-label')).toBe('Attach files')
    expect(trigger().getAttribute('aria-haspopup')).toBeNull()

    trigger().click()
    await flushPromises()

    expect(items()).toEqual([])
    expect(w.emitted('copy')).toHaveLength(1)
  })

  it('closes on Escape', async () => {
    mountButton(true)
    await vi.dynamicImportSettled()
    expect(trigger().getAttribute('aria-haspopup')).toBe('menu')
    await openMenu()
    expect(items()).toHaveLength(2)

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushPromises()
    await nextTick()

    expect(items()).toEqual([])
  })
})
