// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { useProjectStore } from '../../stores/projects'
import InAppToast from '../InAppToast.vue'
import { offerUndo, UNDO_WINDOW_MS } from '../../lib/listUndo'

const routerPush = vi.hoisted(() => vi.fn())
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: routerPush }),
}))

function mountToast() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useProjectStore()
  const wrapper = mount(InAppToast, { global: { plugins: [pinia] } })
  return { wrapper, store }
}

beforeEach(() => {
  routerPush.mockReset()
})

describe('workspace scope', () => {
  it('keeps the Undo control and its title in the workspace that issued it', async () => {
    const { wrapper, store } = mountToast()
    store.activeWorkspace = 'personal'
    const undo = vi.fn()
    offerUndo({ title: 'Archived', body: 'Private item', key: 'item', undo })
    const toast = store.toasts[0]
    store.activeWorkspace = 'work'
    await wrapper.vm.$nextTick()
    expect(wrapper.text()).not.toContain('Private item')
    toast.onAction?.()
    expect(undo).not.toHaveBeenCalled()
    store.activeWorkspace = 'personal'
    await wrapper.vm.$nextTick()
    await wrapper.get('.toast-action').trigger('click')
    expect(undo).toHaveBeenCalledOnce()
    wrapper.unmount()
  })
  it('shows chat popups only in their workspace and keeps global notices visible', async () => {
    const { wrapper, store } = mountToast()
    store.activeWorkspace = 'personal'
    store.projects = [
      { project_id: 'p1', workspace: 'personal' },
      { project_id: 'p2', workspace: 'work' },
    ] as typeof store.projects
    store.chats = [
      { chat_id: 'c1', project_id: 'p1' },
      { chat_id: 'c2', project_id: 'p2' },
    ] as typeof store.chats
    store.pushToast({ chat_id: 'c1', title: 'Personal result', body: 'personal' })
    store.pushToast({ chat_id: 'c2', title: 'Work result', body: 'work' })
    store.pushToast({ chat_id: 'unknown', title: 'Unknown result', body: 'unknown' })
    store.pushToast({ chat_id: 'new', project_id: 'p1', title: 'New chat result', body: 'new' })
    store.pushToast({ chat_id: '', title: 'Global notice', body: 'global' })
    await wrapper.vm.$nextTick()
    expect(wrapper.findAll('.toast-title').map(el => el.text())).toEqual(['Personal result', 'New chat result', 'Global notice'])

    store.activeWorkspace = 'work'
    await wrapper.vm.$nextTick()
    expect(wrapper.findAll('.toast-title').map(el => el.text())).toEqual(['Work result', 'Global notice'])
    wrapper.unmount()
  })
})

describe('info toast action', () => {
  it('supersedes only the same toggle and reports an unsuccessful Undo once', async () => {
    const { wrapper, store } = mountToast()
    const commit = vi.fn()
    const undo = vi.fn().mockRejectedValue(new Error('Revision changed'))
    offerUndo({ key: 'read:a', title: 'Read', body: 'A', undo, commit })
    offerUndo({ key: 'read:b', title: 'Read', body: 'B', undo })
    offerUndo({ key: 'read:a', title: 'Unread', body: 'A', undo })
    await wrapper.vm.$nextTick()
    expect(commit).toHaveBeenCalledOnce()
    expect(store.toasts.map(item => item.body)).toEqual(['B', 'A'])
    await wrapper.findAll('.toast-action')[1].trigger('click')
    await flushPromises()
    expect(undo).toHaveBeenCalledOnce()
    expect(wrapper.get('.toast-error').text()).toContain('Revision changed')
    expect(store.toasts[0].body).toBe('B')
    wrapper.unmount()
  })
  it('settles each operation once across Undo, explicit dismissal and timeout', async () => {
    vi.useFakeTimers()
    const { wrapper, store } = mountToast()
    try {
      const undo = vi.fn()
      const commit = vi.fn()
      for (const key of ['a', 'b', 'c']) offerUndo({ key, title: key, body: '', undo, commit })
      await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS - 1)
      expect(store.toasts).toHaveLength(3)
      await wrapper.get('.toast-action').trigger('click')
      expect(undo).toHaveBeenCalledOnce()
      expect(commit).not.toHaveBeenCalled()
      await wrapper.get('.toast-close').trigger('click')
      expect(commit).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(1)
      expect(commit).toHaveBeenCalledTimes(2)
      expect(store.toasts).toHaveLength(0)
    } finally {
      wrapper.unmount()
      vi.useRealTimers()
    }
  })
  it('pagehide settles deferred writes and keeps Undo for changes already saved', () => {
    const { wrapper, store } = mountToast()
    const commit = vi.fn()
    offerUndo({ key: 'a', title: 'Archived', body: 'A', undo: vi.fn(), commit })
    offerUndo({ key: 'b', title: 'Pinned', body: 'B', undo: vi.fn() })
    window.dispatchEvent(new Event('pagehide'))
    expect(commit).toHaveBeenCalledOnce()
    expect(store.toasts.map(item => item.body)).toEqual(['B'])
    wrapper.unmount()
  })
  it('settles an overdue toast when the page returns from the background', async () => {
    vi.useFakeTimers()
    const { wrapper, store } = mountToast()
    try {
      const commit = vi.fn()
      offerUndo({ key: 'a', title: 'Archived', body: 'A', undo: vi.fn(), commit })
      store.pushErrorToast('Failed', 'boom', { noFix: true })
      // The wall clock moves while iOS holds the page's timers.
      vi.setSystemTime(Date.now() + UNDO_WINDOW_MS - 1)
      document.dispatchEvent(new Event('visibilitychange'))
      expect(commit).not.toHaveBeenCalled()
      vi.setSystemTime(Date.now() + 1)
      document.dispatchEvent(new Event('visibilitychange'))
      expect(commit).toHaveBeenCalledOnce()
      expect(store.toasts.map(item => item.title)).toEqual(['Failed'])
      await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS)
      expect(commit).toHaveBeenCalledOnce()
    } finally {
      wrapper.unmount()
      vi.useRealTimers()
    }
  })
  it('runs and dismisses an info toast action', async () => {
    const { wrapper, store } = mountToast()
    const spy = vi.fn()
    store.pushToast({ chat_id: '', title: 't', body: 'b', actionLabel: 'Show question', onAction: spy })
    await wrapper.vm.$nextTick()

    const action = wrapper.find('.toast-action')
    expect(action.text()).toBe('Show question')
    expect(wrapper.find('.toast-fix').exists()).toBe(false)
    await action.trigger('click')

    expect(spy).toHaveBeenCalledOnce()
    expect(store.toasts).toHaveLength(0)
  })
})

describe('error toast Fix action', () => {
  it('routes to the configured settings page instead of seeding a fix chat', async () => {
    const { wrapper, store } = mountToast()
    const fixError = vi.spyOn(store, 'fixError')
    store.pushErrorToast('Settings need attention', 're-auth', {
      fixRoute: '/settings/workspace',
      fixLabel: 'Fix in Settings',
    })
    await wrapper.vm.$nextTick()

    const fixBtn = wrapper.find('.toast-fix')
    expect(fixBtn.text()).toBe('Fix in Settings')
    await fixBtn.trigger('click')

    expect(routerPush).toHaveBeenCalledWith('/settings/workspace')
    expect(fixError).not.toHaveBeenCalled()
    expect(store.toasts).toHaveLength(0)
  })

  it('does not capture the pointer when the press starts on the toast link', async () => {
    // Capturing on the toast div retargets the compatibility click, so the
    // update toast's "What's new" anchor would never open its release notes.
    const { wrapper, store } = mountToast()
    store.pushToast({
      chat_id: '',
      title: 'Update available',
      body: 'v1.2.3 is ready to install.',
      linkUrl: 'https://github.com/raffaelefarinaro/ciaobot/releases/latest',
      linkLabel: 'What’s new',
    })
    await wrapper.vm.$nextTick()

    const toast = wrapper.find('.toast')
    const capture = vi.fn()
    ;(toast.element as HTMLElement).setPointerCapture = capture

    await wrapper.find('a.toast-link').trigger('pointerdown')
    expect(capture).not.toHaveBeenCalled()
    expect(wrapper.find('.toast-swiping').exists()).toBe(false)

    // The toast body itself still starts a swipe.
    await wrapper.find('.toast-body').trigger('pointerdown')
    expect(capture).toHaveBeenCalled()
    expect(wrapper.find('.toast-swiping').exists()).toBe(true)
  })

  it('still seeds a fix chat for errors without a settings route', async () => {
    const { wrapper, store } = mountToast()
    const fixError = vi.spyOn(store, 'fixError').mockResolvedValue(undefined)
    history.replaceState({}, '', '/settings/extensions?token=private#mcp')
    store.pushErrorToast('Could not save connection', 'boom')
    history.replaceState({}, '', '/')
    await wrapper.vm.$nextTick()

    expect(wrapper.find('.toast-fix').text()).toBe('Fix this error')
    await wrapper.find('.toast-fix').trigger('click')

    expect(fixError).toHaveBeenCalledWith({ errorText: 'boom', title: 'Fix error',
      source: expect.objectContaining({ page: '/settings/extensions#mcp', action: 'Could not save connection' }) })
    expect(routerPush).not.toHaveBeenCalled()
  })
})

describe('error toast without a fix', () => {
  it('shows a user-input error as an alert with no Fix action', async () => {
    const { wrapper, store } = mountToast()
    store.pushErrorToast('Could not attach huge.png', 'Larger than the 10 MB image limit.', { noFix: true })
    await wrapper.vm.$nextTick()

    const toast = wrapper.get('.toast')
    expect(toast.classes()).toContain('toast-error')
    expect(toast.attributes('role')).toBe('alert')
    expect(toast.find('.toast-fix').exists()).toBe(false)
    expect(toast.find('.toast-close').exists()).toBe(true)
    wrapper.unmount()
  })
})

describe('modal layering', () => {
  it('toasts drop under an open modal dialog', async () => {
    const { wrapper, store } = mountToast()
    store.pushToast({ chat_id: '', title: 't', body: 'b' })
    await flushPromises()
    expect(wrapper.find('.toast-stack').classes()).not.toContain('toast-stack--under-modal')

    const dialog = document.createElement('div')
    dialog.setAttribute('aria-modal', 'true')
    document.body.appendChild(dialog)
    try {
      await flushPromises()
      expect(wrapper.find('.toast-stack').classes()).toContain('toast-stack--under-modal')
    } finally {
      dialog.remove()
    }
    await flushPromises()
    expect(wrapper.find('.toast-stack').classes()).not.toContain('toast-stack--under-modal')
    wrapper.unmount()
  })
})


describe('iOS haptics', () => {
  it('taps once per toast that shows, with the error haptic for errors, and stays silent for hidden ones', async () => {
    const haptic = vi.fn()
    ;(globalThis as { ciaobotNative?: unknown }).ciaobotNative = { platform: 'ios', haptic }
    vi.useFakeTimers()
    try {
      const { wrapper, store } = mountToast()
      store.activeWorkspace = 'personal'
      store.projects = [{ project_id: 'p2', workspace: 'work' }] as typeof store.projects
      store.chats = [{ chat_id: 'c2', project_id: 'p2' }] as typeof store.chats
      store.pushToast({ chat_id: 'c2', title: 'Work result', body: 'work' })
      await wrapper.vm.$nextTick()
      expect(haptic).not.toHaveBeenCalled()

      store.pushToast({ chat_id: '', title: 'Done', body: 'ok' })
      await wrapper.vm.$nextTick()
      expect(haptic.mock.calls).toEqual([['tap']])

      vi.advanceTimersByTime(400)
      store.pushErrorToast('Could not archive chat', 'boom')
      await wrapper.vm.$nextTick()
      expect(haptic.mock.calls).toEqual([['tap'], ['error']])
      wrapper.unmount()
    } finally {
      vi.useRealTimers()
      delete (globalThis as { ciaobotNative?: unknown }).ciaobotNative
    }
  })
})
