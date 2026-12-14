// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import SettingsMacDevice from '../settings/SettingsMacDevice.vue'

const g = globalThis as Record<string, unknown>

type Shortcut = {
  selected: string
  choices: { id: string; title: string }[]
  available: boolean
}
const SHORTCUT: Shortcut = {
  selected: 'option-command-k',
  choices: [
    { id: 'option-command-k', title: '⌥⌘K' },
    { id: 'option-command-j', title: '⌥⌘J' },
    { id: 'option-command-n', title: '⌥⌘N' },
    { id: 'off', title: 'Off' },
  ],
  available: true,
}
const LOGIN = { enabled: true, detail: '', retry: null }

/** A bridge whose `get` answers with the given shortcut block (omitted when
 *  `undefined`) and whose `setNewChatShortcut` selects the id, or is refused. */
function install(initial: Shortcut | null | undefined, opts: { refuse?: boolean } = {}) {
  let block = initial
  const snapshot = () => ({
    v: 1, notifications: null, startAtSignIn: LOGIN, showInMenuBar: true,
    ...(block === undefined ? {} : { newChatShortcut: block }),
  })
  const postMessage = vi.fn(async (request: { op: string; id?: string }) => {
    if (request.op === 'get') return snapshot()
    if (opts.refuse) throw 'refused'
    if (request.op === 'setNewChatShortcut' && block) block = { ...block, selected: request.id ?? '' }
    return snapshot()
  })
  g.webkit = { messageHandlers: { ciaobotAppSettings: { postMessage } } }
  return postMessage
}

let wrapper: VueWrapper | null = null

async function mountRows() {
  wrapper = mount(SettingsMacDevice, { attachTo: document.body })
  await flushPromises()
  return wrapper
}

function group() {
  return document.querySelector<HTMLElement>('[role="group"][aria-label="New chat shortcut"]')
}
function buttons() {
  return [...(group()?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
}
function pressed() {
  return buttons().filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.textContent?.trim())
}
function hint() {
  return document.getElementById('mac-new-chat-shortcut-detail')?.textContent?.trim()
}

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
  delete g.webkit
})

describe('SettingsMacDevice new chat shortcut', () => {
  it('shows one pressed button per native choice', async () => {
    install(SHORTCUT)
    await mountRows()
    expect(group()).not.toBeNull()
    expect(group()?.getAttribute('aria-describedby')).toBe('mac-new-chat-shortcut-detail')
    expect(buttons().map((b) => b.textContent?.trim())).toEqual(['⌥⌘K', '⌥⌘J', '⌥⌘N', 'Off'])
    expect(buttons().every((b) => b.type === 'button')).toBe(true)
    expect(pressed()).toEqual(['⌥⌘K'])
    expect(hint()).toBe('Opens a new chat over any app.')
  })

  it('writes the clicked choice and shows the new state', async () => {
    const post = install(SHORTCUT)
    await mountRows()
    buttons().find((b) => b.textContent?.trim() === 'Off')!.click()
    await flushPromises()
    expect(post).toHaveBeenCalledWith({ op: 'setNewChatShortcut', id: 'off' })
    expect(pressed()).toEqual(['Off'])
    expect(hint()).toBe('Off. Use New Chat… in the Ciaobot menu.')
    expect(document.querySelector('[role="alert"]')).toBeNull()
  })

  it('says when macOS refused the shortcut', async () => {
    install({ ...SHORTCUT, available: false })
    await mountRows()
    expect(hint()).toBe('macOS refused this shortcut; another app has registered it.')
    expect(pressed()).toEqual(['⌥⌘K'])
  })

  it.each([
    ['absent', undefined],
    ['null', null],
  ])('hides the row when the snapshot has no shortcut (%s)', async (_label, block) => {
    install(block)
    const view = await mountRows()
    expect(view.text()).not.toContain('New chat shortcut')
    expect(group()).toBeNull()
    expect(view.text()).toContain('Start at sign-in')
    expect(view.text()).toContain('Show in menu bar')
  })

  it('reports a refused write', async () => {
    install(SHORTCUT, { refuse: true })
    await mountRows()
    buttons().find((b) => b.textContent?.trim() === '⌥⌘J')!.click()
    await flushPromises()
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('The Mac app did not change this setting.')
    expect(pressed()).toEqual(['⌥⌘K'])
  })
})
