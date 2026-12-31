// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { h } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import ListRow from '../ListRow.vue'
import SwipeRow from '../SwipeRow.vue'

function fixture(extra: { longPressMenu?: boolean } = {}) {
  const open = vi.fn()
  const wrapper = mount(SwipeRow, {
    attachTo: document.body,
    props: {
      label: 'Daily', rightLabel: 'Pause', rightIcon: 'pause', leftLabel: 'Delete', destructive: true, ...extra,
    },
    slots: { default: () => h(ListRow, { text: 'Daily', onClick: open }) },
  })
  const row = wrapper.get('.list-row')
  async function drag(from: number, to: number, dy = 0, cancel = false) {
    const touch = { clientX: to, clientY: 80 + dy }
    await row.trigger('touchstart', { touches: [{ clientX: from, clientY: 80 }] })
    await row.trigger('touchmove', { touches: [touch] })
    await row.trigger(cancel ? 'touchcancel' : 'touchend', { touches: [], changedTouches: [touch] })
  }
  return { wrapper, row, drag, open }
}

describe('SwipeRow', () => {
  it('reserves the Android menu swipe without firing the row action', async () => {
    vi.stubGlobal('ciaobotNative', { platform: 'android' })
    const { wrapper, drag } = fixture()
    try {
      await drag(48, 160)
      expect(wrapper.emitted('right')).toBeUndefined()
      await drag(110, 230)
      expect(wrapper.emitted('right')).toHaveLength(1)
    } finally {
      wrapper.unmount()
      vi.unstubAllGlobals()
    }
  })

  it('commits only on release, swallows a trailing click and still accepts keyboard activation', async () => {
    const { wrapper, row, drag, open } = fixture()
    await drag(60, 160)
    expect(wrapper.emitted('right')).toHaveLength(1)
    await row.trigger('click', { detail: 1 })
    expect(open).not.toHaveBeenCalled()
    await row.trigger('click', { detail: 0 })
    expect(open).toHaveBeenCalledOnce()
    await drag(300, 190)
    expect(wrapper.emitted('left')).toHaveLength(1)
    wrapper.unmount()
  })

  it('leaves edge navigation, scrolling, short and cancelled drags alone', async () => {
    const { wrapper, drag } = fixture()
    await drag(24, 165)
    await drag(window.innerWidth - 10, 180)
    await drag(220, 110, 120)
    await drag(220, 170)
    await drag(220, 100, 0, true)
    expect(wrapper.emitted('left')).toBeUndefined()
    expect(wrapper.emitted('right')).toBeUndefined()
    expect(wrapper.find('.swipe-hint').exists()).toBe(false)
    wrapper.unmount()
  })

  it('omits unavailable commands from gestures and the row menu', async () => {
    const { wrapper, drag } = fixture()
    await wrapper.setProps({ leftLabel: '' })
    await drag(300, 180)
    expect(wrapper.emitted('left')).toBeUndefined()
    await vi.dynamicImportSettled()
    await wrapper.get('[aria-label="More actions for Daily"]').trigger('click')
    await flushPromises()
    const items = document.querySelectorAll<HTMLElement>('[role="menuitem"]')
    expect(Array.from(items, item => item.textContent)).toEqual(['Pause'])
    items[0].click()
    await flushPromises()
    expect(wrapper.emitted('right')).toHaveLength(1)
    await wrapper.setProps({ disabled: true })
    await drag(60, 180)
    expect(wrapper.emitted('right')).toHaveLength(1)
    expect(wrapper.find('.item-menu-trigger').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([['ios', 100], ['android', 48]] as const)('opens the hidden menu on %s long press and swallows the trailing click', async (platform, clientX) => {
    vi.stubGlobal('ciaobotNative', { platform })
    try {
      const { wrapper, row, open } = fixture({ longPressMenu: true })
      await vi.dynamicImportSettled()
      expect(wrapper.get('.swipe-row').classes()).toContain('swipe-row--long-press-menu')
      expect(wrapper.get('.swipe-content').classes()).not.toContain('swipe-content--menu')
      expect(wrapper.get('button.item-menu-trigger').attributes('aria-label')).toBe('More actions for Daily')

      vi.useFakeTimers()
      await row.trigger('touchstart', { touches: [{ clientX, clientY: 80 }] })
      await vi.advanceTimersByTimeAsync(499)
      expect(document.querySelector('[role="menuitem"]')).toBeNull()
      await vi.advanceTimersByTimeAsync(1)
      await flushPromises()
      expect(Array.from(document.querySelectorAll('[role="menuitem"]'), item => item.textContent))
        .toEqual(['Pause', 'Delete'])

      const touch = { clientX, clientY: 80 }
      await row.trigger('touchend', { touches: [], changedTouches: [touch] })
      await row.trigger('click', { detail: 1 })
      expect(open).not.toHaveBeenCalled()
      wrapper.unmount()
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
      document.body.innerHTML = ''
    }
  })

  it('cancels the long press once a swipe or scroll starts', async () => {
    vi.stubGlobal('ciaobotNative', { platform: 'ios' })
    try {
      const { wrapper, row } = fixture({ longPressMenu: true })
      await vi.dynamicImportSettled()
      vi.useFakeTimers()
      await row.trigger('touchstart', { touches: [{ clientX: 60, clientY: 80 }] })
      await row.trigger('touchmove', { touches: [{ clientX: 160, clientY: 80 }] })
      await vi.advanceTimersByTimeAsync(600)
      await flushPromises()
      expect(document.querySelector('[role="menuitem"]')).toBeNull()
      await row.trigger('touchend', { touches: [], changedTouches: [{ clientX: 160, clientY: 80 }] })
      expect(wrapper.emitted('right')).toHaveLength(1)
      expect(document.querySelector('[role="menuitem"]')).toBeNull()

      await row.trigger('touchstart', { touches: [{ clientX: 100, clientY: 80 }] })
      await row.trigger('touchmove', { touches: [{ clientX: 100, clientY: 220 }] })
      await vi.advanceTimersByTimeAsync(600)
      await flushPromises()
      expect(document.querySelector('[role="menuitem"]')).toBeNull()
      await row.trigger('touchcancel')
      wrapper.unmount()
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
      document.body.innerHTML = ''
    }
  })
})
