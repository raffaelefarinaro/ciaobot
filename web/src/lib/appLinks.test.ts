// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'

const push = vi.hoisted(() => vi.fn(async (_href: string) => undefined))
const currentRoute = vi.hoisted(() => ({ value: { name: 'chat-detail' as string | undefined } }))
vi.mock('../router', () => ({ router: { push, currentRoute } }))
const openTask = vi.hoisted(() => vi.fn((_id: string) => undefined))
const openSchedule = vi.hoisted(() => vi.fn((_id: string) => undefined))
const openScheduleDraft = vi.hoisted(() => vi.fn((_id: string) => undefined))
vi.mock('../stores/itemPeek', () => ({ useItemPeekStore: () => ({ openTask, openSchedule, openScheduleDraft }) }))

import {
  handleAppLinkClick,
  isAppRouteHref,
  parseChatHref,
  parseTaskHref,
  parseScheduleHref,
  parseScheduleDraftHref,
} from './appLinks'

const ID = '0123456789abcdef0123456789abcdef'

// The pages an assistant may name in a reply. A link to any of them reads as a
// direction inside the app, so it must not open a second copy in a new tab.
const PAGES = [
  '/',
  '/tasks',
  '/schedules',
  '/automations',
  '/memory',
  '/memory/map',
  '/memory/categories',
  '/memory/unsure',
  '/settings',
  '/settings/home',
  '/settings/workspace',
  '/settings/devices',
  '/settings/providers',
  '/settings/extensions',
  '/settings/extensions#skills',
  '/settings/extensions#subagents',
  '/settings/extensions#commands',
  '/settings/extensions#mcp',
  // Retired pages: the router redirects them, and older chats link to them.
  '/settings/appearance',
  '/settings/access',
  '/settings/skills',
  '/settings/subagents',
  '/settings/commands',
  '/settings/mcp',
]

function anchor(href: string): HTMLAnchorElement {
  const a = document.createElement('a')
  a.setAttribute('href', href)
  a.innerHTML = '<strong>Reply to Ivo</strong>'
  document.body.appendChild(a)
  return a
}

function click(target: Element, init: MouseEventInit = {}): MouseEvent {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init })
  Object.defineProperty(event, 'target', { value: target })
  return event
}

afterEach(() => {
  document.body.innerHTML = ''
  push.mockClear()
  openTask.mockClear()
  openSchedule.mockClear()
  openScheduleDraft.mockClear()
  currentRoute.value = { name: 'chat-detail' }
})

describe('isAppRouteHref', () => {
  it('recognises only an exact draft address', () => {
    expect(parseScheduleDraftHref(`/automations/drafts/${ID}`)).toBe(ID)
    for (const suffix of [ID.slice(1), `${ID}0`, ID.toUpperCase(), `${ID}?x=1`, `${ID}%2fmore`]) {
      expect(parseScheduleDraftHref(`/automations/drafts/${suffix}`)).toBeNull()
    }
  })
  it('opens a draft over chat but leaves modified clicks to the browser', async () => {
    const a = anchor(`/automations/drafts/${ID}`)
    expect(handleAppLinkClick(click(a, { metaKey: true }))).toBe(false)
    expect(handleAppLinkClick(click(a))).toBe(true)
    await vi.waitFor(() => expect(openScheduleDraft).toHaveBeenCalledWith(ID))
  })
  it('recognises exact saved schedule addresses', () => {
    for (const id of ['sched-a1b2c3d4', 'alpha-daily-brief', 'loop-a1b2c3d4', 'a'.repeat(64)]) {
      expect(parseScheduleHref(`/schedules/${id}`)).toBe(id)
      expect(isAppRouteHref(`/schedules/${id}`)).toBe(true)
    }
    expect(parseScheduleHref('/schedules/system-memory-curation%40work')).toBe('system-memory-curation@work')
    for (const id of ['a'.repeat(65), 'a%2fb', 'abc?x=1', 'abc#x']) {
      expect(parseScheduleHref(`/schedules/${id}`)).toBeNull()
    }
  })
  it('opens a schedule in the peek except on its own pages and modified clicks', async () => {
    const a = anchor('/schedules/sched-abc')
    expect(handleAppLinkClick(click(a, { ctrlKey: true }))).toBe(false)
    expect(handleAppLinkClick(click(a))).toBe(true)
    await vi.waitFor(() => expect(openSchedule).toHaveBeenCalledWith('sched-abc'))
    currentRoute.value = { name: 'schedule-detail' }
    expect(handleAppLinkClick(click(a))).toBe(true)
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith('/schedules/sched-abc'))
  })
  it('knows every page an assistant may link to', () => {
    for (const href of PAGES) {
      expect(isAppRouteHref(href), href).toBe(true)
    }
  })

  it('knows the documented settings anchors', () => {
    for (const href of [
      '/settings/home#install-app',
      // The app's own "How to install" link (`HomeSetupCard.vue`) uses this
      // shorter spelling of the same destination.
      '/settings#install-app',
      '/settings/providers#chat-providers',
      '/settings/workspace#new-workspace',
    ]) {
      expect(isAppRouteHref(href), href).toBe(true)
    }
  })

  it('recognises the retired workspace registry address and its new-workspace link', () => {
    expect(isAppRouteHref('/settings/workspaces')).toBe(true)
    expect(isAppRouteHref('/settings/workspaces#new-workspace')).toBe(true)
  })

  it('knows a task address by its full record id only', () => {
    expect(isAppRouteHref(`/tasks/${ID}`)).toBe(true)
    // `9920898d` is how a chat abbreviated ids; it names no task.
    expect(isAppRouteHref('/tasks/9920898d')).toBe(false)
    expect(isAppRouteHref('/tasks')).toBe(true)
    expect(isAppRouteHref(`https://example.com/tasks/${ID}`)).toBe(false)
    expect(isAppRouteHref(`/tasks/${ID}/../../api/x`)).toBe(false)
  })

  it('rejects unsafe, unknown and ambiguous addresses', () => {
    for (const href of [
      '',
      'https://example.com',
      '//example.com/settings',
      '/api/settings',
      '/ws/events',
      '/tasks/0123456789abcdef0123456789abcde',
      '/tasks/0123456789ABCDEF0123456789ABCDEF',
      `/tasks/${ID}/extra`,
      '/tasks/',
      '/settings/',
      '/memory/',
      '/settings/unknown',
      '/settings/models',
      '/settings/models#chat-providers',
      '/settings?tab=models',
      '/settings/providers?effort=high',
      '/settings/workspace#install-app',
      '/settings/home#new-workspace',
      '/memory/unsure#top',
      '/settings/../api/x',
      '/tasks/../settings',
    ]) {
      expect(isAppRouteHref(href), href).toBe(false)
    }
  })
})

describe('a retired workspace File access link', () => {
  it('no longer treats a File access address as an app link', () => {
    expect(isAppRouteHref('/settings/workspace?workspace=beta#file-access')).toBe(false)
  })
})

describe('the memory sections', () => {
  it('lists the sections that exist', () => {
    for (const section of ['map', 'categories', 'unsure', 'queue', 'activity', 'queue?section=managed']) {
      expect(isAppRouteHref(`/memory/${section}`)).toBe(true)
    }
  })

  it('does not treat the removed review addresses as app links', () => {
    for (const gone of ['/memory/review', '/memory/retired', '/memory/history', '/memory/import', '/proposals']) {
      expect(isAppRouteHref(gone)).toBe(false)
    }
    expect(isAppRouteHref('/memory/review?show=suggested&workspace=work&proposal=prv_x')).toBe(false)
  })
})

describe('parseTaskHref', () => {
  it('names the id of an exact task address only', () => {
    expect(parseTaskHref(`/tasks/${ID}`)).toBe(ID)
    for (const href of [
      '/tasks',
      '/tasks/9920898d',
      '/tasks/0123456789ABCDEF0123456789ABCDEF',
      `/tasks/${ID}/extra`,
      `https://example.com/tasks/${ID}`,
    ]) {
      expect(parseTaskHref(href), href).toBeNull()
    }
  })
})

// A reference to another conversation is a link into the app: it opens the
// chat in this tab, in the same window the reader is already in.
describe('a chat address', () => {
  const CHAT = 'chat-0123abcd'

  it('knows a chat by its exact id', () => {
    expect(isAppRouteHref(`/chat/${CHAT}`)).toBe(true)
    expect(parseChatHref(`/chat/${CHAT}`)).toBe(CHAT)
  })

  it('rejects a malformed or extended chat address', () => {
    for (const href of [
      '/chat/chat-0123abcde',
      '/chat/chat-0123abcd1',
      '/chat/chat-0123ABCD',
      '/chat/chat-1',
      '/chat/chat-0123abcd/extra',
      '/chat/chat-0123abcd?tab=1',
      '/chat/chat-0123abcd#top',
      '/chat',
      '/chat/',
      `https://example.com/chat/${CHAT}`,
      `//example.com/chat/${CHAT}`,
    ]) {
      expect(parseChatHref(href), href).toBeNull()
      expect(isAppRouteHref(href), href).toBe(false)
    }
  })

  it('routes a plain click to the chat in place', async () => {
    const a = anchor(`/chat/${CHAT}`)
    const event = click(a.querySelector('strong')!)
    expect(handleAppLinkClick(event)).toBe(true)
    expect(event.defaultPrevented).toBe(true)
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith(`/chat/${CHAT}`))
    // A chat is not a task: no peek, just the conversation.
    expect(openTask).not.toHaveBeenCalled()
  })

  it('leaves a modified click and the middle button to the browser', () => {
    for (const init of [
      { metaKey: true },
      { ctrlKey: true },
      { shiftKey: true },
      { altKey: true },
      { button: 1 },
    ]) {
      const event = click(anchor(`/chat/${CHAT}`), init)
      expect(handleAppLinkClick(event), JSON.stringify(init)).toBe(false)
      expect(event.defaultPrevented).toBe(false)
    }
    expect(push).not.toHaveBeenCalled()
  })
})

describe('handleAppLinkClick', () => {
  it('opens a task link as a peek over the chat, from inside the label', async () => {
    const a = anchor(`/tasks/${ID}`)
    const event = click(a.querySelector('strong')!)
    expect(handleAppLinkClick(event)).toBe(true)
    expect(event.defaultPrevented).toBe(true)
    await vi.waitFor(() => expect(openTask).toHaveBeenCalledWith(ID))
    expect(push).not.toHaveBeenCalled()
  })

  it('sends a task link on the board to the board\'s own editor', async () => {
    for (const name of ['tasks', 'task-detail']) {
      currentRoute.value = { name }
      const a = anchor(`/tasks/${ID}`)
      expect(handleAppLinkClick(click(a.querySelector('strong')!)), name).toBe(true)
      await vi.waitFor(() => expect(push).toHaveBeenCalledWith(`/tasks/${ID}`))
    }
    expect(openTask).not.toHaveBeenCalled()
  })

  it.each([
    '/settings/workspace#new-workspace',
    '/settings/advanced#voice-models',
    '/settings#updates',
    '/settings/devices#password',
    '/settings/workspace#workspace-health',
  ])('routes a click on %s in place, anchor and all', async href => {
    const a = anchor(href)
    const event = click(a.querySelector('strong')!)
    expect(handleAppLinkClick(event)).toBe(true)
    expect(event.defaultPrevented).toBe(true)
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith(href))
  })

  it('handles the click an Enter press on a focused link produces', async () => {
    // A keyboard activation is a click with no pointer detail, not a modified
    // one, so it must route in place exactly like the mouse path.
    const event = click(anchor('/settings/home#install-app'), { detail: 0 })
    expect(handleAppLinkClick(event)).toBe(true)
    expect(event.defaultPrevented).toBe(true)
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith('/settings/home#install-app'))
  })

  it('leaves other links to the browser', () => {
    expect(handleAppLinkClick(click(anchor('https://example.com')))).toBe(false)
    expect(handleAppLinkClick(click(anchor('/settings/unknown')))).toBe(false)
    expect(push).not.toHaveBeenCalled()
  })

  it('leaves every modified click and the middle button to the browser', () => {
    for (const init of [
      { metaKey: true },
      { ctrlKey: true },
      { shiftKey: true },
      { altKey: true },
      { button: 1 },
    ]) {
      const event = click(anchor('/settings/workspace'), init)
      expect(handleAppLinkClick(event), JSON.stringify(init)).toBe(false)
      expect(event.defaultPrevented).toBe(false)
    }
    expect(push).not.toHaveBeenCalled()
  })

  it('stays put when the dialog in the way refuses to close', async () => {
    const before = vi.fn(async () => false)
    expect(handleAppLinkClick(click(anchor(`/tasks/${ID}`)), before)).toBe(true)
    await vi.waitFor(() => expect(before).toHaveBeenCalled())
    await Promise.resolve()
    expect(push).not.toHaveBeenCalled()
    expect(openTask).not.toHaveBeenCalled()
  })

  it('opens the peek only once the dialog in the way has closed', async () => {
    const order: string[] = []
    const before = vi.fn(async () => {
      order.push('closed')
      return true
    })
    openTask.mockImplementationOnce((id: string) => {
      order.push(`peek ${id}`)
    })
    expect(handleAppLinkClick(click(anchor(`/tasks/${ID}`)), before)).toBe(true)
    await vi.waitFor(() => expect(openTask).toHaveBeenCalledWith(ID))
    expect(order).toEqual(['closed', `peek ${ID}`])
  })

  it('navigates from a dialog only once it has closed', async () => {
    const order: string[] = []
    const before = vi.fn(async () => {
      order.push('closed')
      return true
    })
    push.mockImplementationOnce(async (href: string) => {
      order.push(href)
      return undefined
    })
    expect(handleAppLinkClick(click(anchor('/settings/workspace')), before)).toBe(true)
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith('/settings/workspace'))
    expect(order).toEqual(['closed', '/settings/workspace'])
  })
})
