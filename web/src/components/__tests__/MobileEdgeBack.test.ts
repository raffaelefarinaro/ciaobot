// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { flushPromises, mount } from '@vue/test-utils'
import { h } from 'vue'
import { api } from '../../lib/api'
import { useProjectStore } from '../../stores/projects'
import ChatLayout from '../ChatLayout.vue'
import PaneHeader from '../PaneHeader.vue'
import SettingsView from '../SettingsView.vue'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '')
})

async function setup(path: string) {
  vi.stubGlobal('innerWidth', 390)
  window.history.replaceState({ back: '/' }, '')
  setActivePinia(createPinia())
  const store = useProjectStore()
  store.bootstrapped = true
  vi.spyOn(store, 'fetchAll').mockResolvedValue()
  vi.spyOn(api, 'get').mockImplementation(async url => {
    if (url === '/api/settings/routines') return { app_repo: '/original' } as never
    if (url === '/api/agent-assets') return { subagents: [], commands: [], health: {} } as never
    return {} as never
  })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:pathMatch(.*)*', component: {} }],
  })
  await router.push(path)
  const wrapper = mount(ChatLayout, {
    attachTo: document.body,
    global: {
      plugins: [router],
      stubs: {
        ProjectSidebar: { render: () => h('div', { class: 'sidebar' }) },
        UsageView: { render: () => h(PaneHeader) },
        SettingsView, NotificationBell: true,
      },
    },
  })
  await vi.dynamicImportSettled()
  await flushPromises()
  // jsdom has no layout; only the explicitly shown arrow has a box.
  function showArrow(selector: string) {
    vi.spyOn(wrapper.get(selector).element, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList)
  }
  return { wrapper, router, showArrow }
}

function swipe(target: Element, x = 10, end = 100, dy = 0, cancel = false) {
  target.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [{ clientX: x, clientY: 0 } as Touch] }))
  target.dispatchEvent(new TouchEvent(cancel ? 'touchcancel' : 'touchend', {
    bubbles: true, changedTouches: [{ clientX: end, clientY: dy } as Touch],
  }))
}

it('leaves Android Back the edge and closes the drawer before navigating', async () => {
  const setDrawerOpen = vi.fn()
  vi.stubGlobal('ciaobotNative', { platform: 'android', setDrawerOpen })
  const { wrapper, router } = await setup('/settings')
  try {
    swipe(wrapper.element)
    swipe(wrapper.element, 110, 220)
    await flushPromises()
    expect(wrapper.classes()).not.toContain('sidebar-open')
    swipe(wrapper.element, 48, 150)
    await flushPromises()
    expect(wrapper.classes()).toContain('sidebar-open')
    expect(setDrawerOpen).toHaveBeenLastCalledWith(true, expect.any(Function))
    setDrawerOpen.mock.lastCall![1]()
    await flushPromises()
    expect(wrapper.classes()).not.toContain('sidebar-open')
    expect(setDrawerOpen).toHaveBeenLastCalledWith(false)
    expect(router.currentRoute.value.fullPath).toBe('/settings')
  } finally { wrapper.unmount() }
})

it('releases Android Back when a drawer becomes a desktop sidebar or unmounts', async () => {
  const setDrawerOpen = vi.fn()
  vi.stubGlobal('ciaobotNative', { platform: 'android', setDrawerOpen })
  const { wrapper } = await setup('/settings')
  try {
    swipe(wrapper.element, 52, 170)
    await flushPromises()
    expect(setDrawerOpen).toHaveBeenLastCalledWith(true, expect.any(Function))
    vi.stubGlobal('innerWidth', 960)
    window.dispatchEvent(new Event('resize'))
    await flushPromises()
    expect(setDrawerOpen).toHaveBeenLastCalledWith(false)
    vi.stubGlobal('innerWidth', 390)
    window.dispatchEvent(new Event('resize'))
    await flushPromises()
    swipe(wrapper.element, 52, 170)
    await flushPromises()
    expect(setDrawerOpen).toHaveBeenLastCalledWith(true, expect.any(Function))
  } finally { wrapper.unmount() }
  expect(setDrawerOpen).toHaveBeenLastCalledWith(false)
})

it('returns from Subagents to the same scrolled index, then opens and closes the drawer', async () => {
  const { wrapper, router, showArrow } = await setup('/settings')
  try {
    const index = wrapper.get('.settings-nav-list').element
    index.scrollTop = 250
    const row = wrapper.findAll('.settings-nav-item').find(row => row.text().includes('Subagents'))!
    await row.trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.hash).toBe('#subagents')
    showArrow('.settings-back')
    swipe(wrapper.element)
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/settings')
    expect(wrapper.get('.settings-nav-list').element.scrollTop).toBe(250)
    expect(document.activeElement).toBe(row.element)
    expect(wrapper.classes()).not.toContain('sidebar-open')
    showArrow('.header-back')
    swipe(wrapper.element)
    await flushPromises()
    expect(wrapper.classes()).toContain('sidebar-open')
    swipe(wrapper.get('.sidebar').element, 140, 30)
    await flushPromises()
    expect(wrapper.classes()).not.toContain('sidebar-open')
  } finally { wrapper.unmount() }
})

it('uses the direct-link fallback and keeps an unsaved Settings draft', async () => {
  const { wrapper, router, showArrow } = await setup('/settings/advanced')
  try {
    await wrapper.get('.developer-toggle').trigger('click')
    await wrapper.get('.checkout-field input').setValue('/edited')
    showArrow('.settings-back')
    swipe(wrapper.element)
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/settings')
    await router.push('/settings/advanced')
    expect((wrapper.get('.checkout-field input').element as HTMLInputElement).value).toBe('/edited')
  } finally { wrapper.unmount() }
})

it('follows visible header history only for an unclaimed horizontal edge swipe', async () => {
  const { wrapper, router, showArrow } = await setup('/stats')
  try {
    const back = vi.spyOn(router, 'back')
    showArrow('.header-back')
    swipe(wrapper.element, 25)
    swipe(wrapper.element, 10, 55)
    swipe(wrapper.element, 10, 100, 120)
    swipe(wrapper.element, 10, 100, 0, true)
    wrapper.element.setAttribute('aria-modal', 'true')
    swipe(wrapper.element)
    wrapper.element.removeAttribute('aria-modal')
    wrapper.element.setAttribute('data-dismissable-layer', '')
    swipe(wrapper.element)
    wrapper.element.removeAttribute('data-dismissable-layer')
    const finger = { clientX: 10, clientY: 0 } as Touch
    const board = document.createElement('div')
    const column = board.appendChild(document.createElement('div'))
    wrapper.element.appendChild(board)
    board.scrollLeft = 90
    column.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [finger] }))
    board.scrollLeft = 0
    column.dispatchEvent(new TouchEvent('touchend', { bubbles: true, changedTouches: [{ clientX: 100, clientY: 0 } as Touch] }))
    expect(back).not.toHaveBeenCalled()
    window.dispatchEvent(new TouchEvent('touchstart', { touches: [finger] }))
    window.dispatchEvent(new TouchEvent('touchstart', { touches: [finger, finger] }))
    window.dispatchEvent(new TouchEvent('touchend', { changedTouches: [{ clientX: 100, clientY: 0 } as Touch] }))
    expect(back).not.toHaveBeenCalled()
    swipe(wrapper.element)
    expect(back).toHaveBeenCalledTimes(1)
    await flushPromises()
    expect(wrapper.classes()).not.toContain('sidebar-open')
  } finally { wrapper.unmount() }
})

it('opens the drawer when the history arrow is hidden', async () => {
  const { wrapper, router } = await setup('/stats')
  try {
    const back = vi.spyOn(router, 'back')
    expect(wrapper.find('.header-back').exists()).toBe(true)
    swipe(wrapper.element)
    await flushPromises()
    expect(back).not.toHaveBeenCalled()
    expect(wrapper.classes()).toContain('sidebar-open')
  } finally { wrapper.unmount() }
})
