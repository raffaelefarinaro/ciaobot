// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { defineComponent, nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import ChatHeaderMoreMenu from '../ChatHeaderMoreMenu.vue'
import { useProjectStore } from '../../stores/projects'
import { useTaskSignalsStore } from '../../stores/taskSignals'
import { useHousekeepingStore } from '../../stores/housekeeping'
import { useTaskStore } from '../../stores/tasks'
import { useNotificationInboxStore } from '../../stores/notificationInbox'
import { api } from '../../lib/api'
import { readyHealth } from '../../lib/sourceHealth'

const nav = vi.hoisted(() => ({
  canBack: { value: false },
  backLabel: { value: 'Back to Home' },
  back: vi.fn(),
}))
vi.mock('../../composables/useHistoryNav', () => ({ useHistoryNav: () => nav }))

vi.mock('../../lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))

const Empty = defineComponent({ template: '<div />' })

function chat(id: string) {
  return {
    chat_id: id,
    project_id: 'p1',
    title: `Chat ${id}`,
    archived: false,
    local: true,
    last_activity_at: '2026-10-26T09:30:00Z',
    last_read_at: '2026-10-26T09:00:00Z',
  }
}

// One unread chat is one notification: the same seeding the bell's own tests use.
function seedUnread(count: number) {
  const projects = useProjectStore()
  const taskSignals = useTaskSignalsStore()
  projects.projects = [{ project_id: 'p1', name: 'General', workspace: 'personal' }] as never
  projects.activeWorkspace = 'personal'
  projects.activeChatId = null
  projects.chats = Array.from({ length: count }, (_, i) => chat(`c${i}`)) as never
  projects.chatsHealth = readyHealth()
  taskSignals.healthWorkspace = 'personal'
  taskSignals.loadedWorkspace = 'personal'
  taskSignals.health = readyHealth()
  const housekeeping = useHousekeepingStore()
  housekeeping.actionsHealth = readyHealth()
  useTaskStore().schedulesLoaded = true
  vi.mocked(api.get).mockReset()
  vi.mocked(api.get).mockImplementation(async (url: string) => {
    if (url.startsWith('/api/chats')) return projects.chats
    if (url.startsWith('/api/tasks')) return { workspace: 'personal', tasks: [] }
    if (url.startsWith('/api/artifacts')) return { artifacts: [] }
    return []
  })
}

let wrapper: VueWrapper | null = null

async function mountMenu(opts: { unread?: number } = {}) {
  setActivePinia(createPinia())
  seedUnread(opts.unread ?? 0)
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/chat/:chatId', component: Empty }, { path: '/', component: Empty }],
  })
  await router.push('/')
  wrapper = mount(ChatHeaderMoreMenu, {
    attachTo: document.body,
    global: { plugins: [router] },
  })
  await flushPromises()
  return { wrapper, router }
}

const trigger = () => wrapper!.get<HTMLButtonElement>('button.chat-more-btn').element
const items = () => Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))
const itemNamed = (name: string) => items().find(el => el.textContent?.trim().startsWith(name))
const sheet = () => document.body.querySelector('[role="dialog"][aria-label="Notifications"]')

async function openMenu() {
  trigger().click()
  await flushPromises()
  await nextTick()
}

async function settle() {
  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 0))
  await flushPromises()
}

describe('ChatHeaderMoreMenu', () => {
  beforeEach(() => {
    nav.canBack.value = false
    nav.back.mockReset()
  })
  afterEach(() => {
    wrapper?.unmount()
    localStorage.removeItem('ciao.home.personal.pins')
    wrapper = null
    document.body.innerHTML = ''
  })

  it('toggles the pane chat first and preserves unavailable pins and mixed order', async () => {
    const { wrapper, router } = await mountMenu({ unread: 2 })
    const store = useProjectStore()
    store.activeChatId = 'c0'
    const key = 'ciao.home.personal.pins'
    const before = ['task:t', 'chat:missing', 'artifact:a', 'chat:c0']
    localStorage.setItem(key, JSON.stringify(before))
    await wrapper.setProps({ chat: store.chats[1] })
    for (const [label, expected] of [
      ['Pin to Home', [...before, 'chat:c1']],
      ['Unpin from Home', before],
    ] as const) {
      await openMenu()
      expect(items()[0].textContent?.trim()).toBe(label)
      items()[0].click()
      await settle()
      expect(items()).toHaveLength(0)
      expect(localStorage.getItem(key)).toBe(JSON.stringify(expected))
      expect(store.activeChatId).toBe('c0')
      expect(router.currentRoute.value.path).toBe('/')
    }
  })

  it.each([{ archived: true }, { local: false }, { last_activity_at: '' }, { project_id: 'unknown' }])(
    'omits Home pinning for an unsupported chat %o', async patch => {
      const { wrapper } = await mountMenu({ unread: 1 })
      const store = useProjectStore()
      Object.assign(store.chats[0], patch)
      await wrapper.setProps({ chat: store.chats[0] })
      await openMenu()
      expect(items()[0].textContent?.trim()).toBe('Chat details')
    },
  )

  it('discards a late artifact index after switching workspaces', async () => {
    const { wrapper } = await mountMenu({ unread: 1 })
    const store = useProjectStore()
    await wrapper.setProps({ chat: store.chats[0] })
    await openMenu()
    let finish!: (value: unknown) => void
    vi.mocked(api.get).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    items()[0].click()
    await settle()
    expect(api.get).toHaveBeenCalledWith('/api/artifacts?workspace=personal')
    store.activeWorkspace = 'other'
    finish({ artifacts: [{ id: 'weekly', saved: true }] })
    await settle()
    expect(localStorage.getItem('ciao.home.personal.pins')).toBeNull()
    expect(localStorage.getItem('ciao.home.other.pins')).toBeNull()
  })

  it('preserves the existing order when the cold artifact read fails', async () => {
    const { wrapper } = await mountMenu({ unread: 1 })
    const store = useProjectStore()
    const key = 'ciao.home.personal.pins'
    localStorage.setItem(key, '["task:t"]')
    await wrapper.setProps({ chat: store.chats[0] })
    await openMenu()
    vi.mocked(api.get).mockRejectedValueOnce(new Error('Offline'))
    items()[0].click()
    await settle()
    expect(localStorage.getItem(key)).toBe('["task:t"]')
    expect(store.toasts.at(-1)?.title).toBe('Could not load artifacts.')
  })

  it('lists Chat details and Notifications, and Back only with history', async () => {
    await mountMenu()
    await openMenu()
    expect(items().map(el => el.textContent?.trim())).toEqual(['Chat details', 'Notifications'])
    wrapper!.unmount()
    wrapper = null
    document.body.innerHTML = ''

    nav.canBack.value = true
    await mountMenu()
    await openMenu()
    expect(items().map(el => el.textContent?.trim())).toEqual(['Chat details', 'Notifications', 'Back to Home'])
  })

  it('gives a long Back label a truncating label box and its full text as the title', async () => {
    const long = 'Back to Ciaobot codebase improvements from development review and follow-up fixes'
    nav.canBack.value = true
    nav.backLabel.value = long
    try {
      await mountMenu()
      await openMenu()
      const back = itemNamed('Back to')!
      expect(back.getAttribute('title')).toBe(long)
      expect(back.querySelector('.chat-more-label')?.textContent).toBe(long)
      // Every item's text sits in the box that truncates, never bare in the row.
      for (const item of items()) expect(item.querySelector('.chat-more-label')).not.toBeNull()
    } finally {
      nav.backLabel.value = 'Back to Home'
    }
  })

  it('shows the unread dot and names the count', async () => {
    await mountMenu({ unread: 3 })
    expect(wrapper!.find('.chat-more-dot').exists()).toBe(true)
    expect(trigger().getAttribute('aria-label')).toBe('More chat actions, 3 unread notifications')
    wrapper!.unmount()
    wrapper = null
    document.body.innerHTML = ''

    await mountMenu({ unread: 0 })
    expect(wrapper!.find('.chat-more-dot').exists()).toBe(false)
    expect(trigger().getAttribute('aria-label')).toBe('More chat actions')
  })

  it.each([
    { unread: 0, label: 'More chat actions', dot: false },
    { unread: 3, label: 'More chat actions, 3 unread notifications', dot: true },
  ])('labels the trigger for $unread unread', async ({ unread, label, dot }) => {
    await mountMenu({ unread })
    expect(trigger().getAttribute('aria-label')).toBe(label)
    expect(wrapper!.find('.chat-more-dot').exists()).toBe(dot)
    expect(useNotificationInboxStore().count).toBe(unread)
    await openMenu()
    const details = itemNamed('Chat details')!
    expect(details.querySelector('span')?.textContent).toBe('Chat details')
    expect(details.getAttribute('aria-describedby')).toBeNull()
  })

  it('Chat details emits details and returns menu focus', async () => {
    const { wrapper: w } = await mountMenu()
    await openMenu()
    const details = itemNamed('Chat details')!
    expect(details.getAttribute('aria-label')).toBeNull()
    details.click()
    await settle()
    expect(w.emitted('details')).toHaveLength(1)
    expect(document.activeElement).toBe(trigger())
  })

  it('Back goes back in app history', async () => {
    nav.canBack.value = true
    await mountMenu()
    await openMenu()
    itemNamed('Back to Home')!.click()
    await settle()
    expect(nav.back).toHaveBeenCalledTimes(1)
  })

  it('the Notifications row shows the unread count', async () => {
    await mountMenu({ unread: 3 })
    await openMenu()
    expect(itemNamed('Notifications')!.querySelector('.chat-more-count')?.textContent?.trim()).toBe('3')
  })

  it('Notifications opens the inbox sheet', async () => {
    await mountMenu({ unread: 2 })
    await openMenu()
    itemNamed('Notifications')!.click()
    await settle()
    expect(sheet()).not.toBeNull()
    expect(document.body.querySelector('.notif-backdrop')).not.toBeNull()
    expect(useNotificationInboxStore().count).toBe(2)
  })
})
