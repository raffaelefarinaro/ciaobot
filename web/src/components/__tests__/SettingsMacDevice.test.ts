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
function install(initial: Shortcut | null | undefined, opts: { refuse?: boolean; keepAwake?: boolean; hideDockIcon?: boolean } = {}) {
  let block = initial
  let { keepAwake, hideDockIcon } = opts
  const snapshot = () => ({
    v: 1, notifications: null, startAtSignIn: LOGIN, showInMenuBar: true,
    keepAwake, hideDockIcon,
    ...(block === undefined ? {} : { newChatShortcut: block }),
  })
  const postMessage = vi.fn(async (request: { op: string; id?: string; on?: boolean }) => {
    if (request.op === 'get') return snapshot()
    if (opts.refuse) throw 'refused'
    if (request.op === 'setKeepAwake') keepAwake = request.on
    if (request.op === 'setHideDockIcon') hideDockIcon = request.on
    if (request.op === 'setNewChatShortcut' && block) block = { ...block, selected: request.id ?? '' }
    return snapshot()
  })
  g.webkit = { messageHandlers: { ciaobotAppSettings: { postMessage } } }
  return postMessage
}

let wrapper: VueWrapper | null = null

async function mountRows(shortcutOnly = false) {
  wrapper = mount(SettingsMacDevice, { props: { shortcutOnly }, attachTo: document.body })
  await flushPromises()
  return wrapper
}

function group() {
  return document.querySelector<HTMLElement>('[role="group"][aria-label="New chat from anywhere"]')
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

describe('SettingsMacDevice optional switches', () => {
  it.each([
    ['Keep this Mac awake', 'setKeepAwake', { keepAwake: false }, 'Hide Dock icon', 'even on battery'],
    ['Hide Dock icon', 'setHideDockIcon', { hideDockIcon: false }, 'Keep this Mac awake', 'window is closed'],
  ] as const)('only shows supported preferences and writes %s', async (name, op, prefs, missing, detail) => {
    const post = install(undefined, prefs)
    const view = await mountRows()
    expect(view.text()).not.toContain(missing)
    const control = view.get(`[role="switch"][aria-label="${name}"]`)
    expect(view.get(`#${control.attributes('aria-describedby')}`).text()).toContain(detail)
    expect(control.attributes('aria-checked')).toBe('false')
    await control.trigger('click')
    await flushPromises()
    expect(post).toHaveBeenCalledWith({ op, on: true })
    expect(control.attributes('aria-checked')).toBe('true')
  })

  it('keeps the native value after a refused write', async () => {
    install(undefined, { keepAwake: true, refuse: true })
    const view = await mountRows()
    const control = view.get('[aria-label="Keep this Mac awake"]')
    await control.trigger('click')
    await flushPromises()
    expect(control.attributes('aria-checked')).toBe('true')
    expect(view.get('[role="alert"]').text()).toContain('Try again')
  })
})

describe('SettingsMacDevice widget workspace', () => {
  it('can replace a missing saved workspace and follow Ciaobot again', async () => {
    const widgetWorkspace = { choices: ['Work', 'Personal'], selected: 'Archived' as string | null }
    const postMessage = vi.fn(async ({ op, name }: { op: string; name: string | null }) => {
      if (op === 'setWidgetWorkspace') widgetWorkspace.selected = name
      return { v: 1, notifications: null, widgetWorkspace: { ...widgetWorkspace } }
    })
    g.webkit = { messageHandlers: { ciaobotAppSettings: { postMessage } } }
    const view = await mountRows()
    expect(view.text()).toContain('Archived · Unavailable')
    const choices = view.findAll('[aria-labelledby="mac-widget-title"] button')
    expect(choices.map(button => button.text())).toEqual(['Follow Ciaobot', 'Work', 'Personal'])
    for (const index of [1, 0]) {
      await choices[index]!.trigger('click')
      await flushPromises()
      expect(postMessage).toHaveBeenLastCalledWith({ op: 'setWidgetWorkspace', name: index ? 'Work' : null })
      expect(choices[index]!.attributes('aria-pressed')).toBe('true')
      expect(view.text()).not.toContain('Archived')
    }
  })
})

describe('SettingsMacDevice new chat shortcut', () => {
  it('shows one pressed button per native choice', async () => {
    install(SHORTCUT)
    await mountRows(true)
    expect(group()).not.toBeNull()
    expect(group()?.getAttribute('aria-describedby')).toBe('mac-new-chat-shortcut-detail')
    expect(buttons().map((b) => b.textContent?.trim())).toEqual(['⌥⌘K', '⌥⌘J', '⌥⌘N', 'Off'])
    expect(buttons().every((b) => b.type === 'button')).toBe(true)
    expect(pressed()).toEqual(['⌥⌘K'])
    expect(hint()).toBe('Opens a new chat over any app.')
  })

  it('writes the clicked choice and shows the new state', async () => {
    const post = install(SHORTCUT)
    await mountRows(true)
    buttons().find((b) => b.textContent?.trim() === 'Off')!.click()
    await flushPromises()
    expect(post).toHaveBeenCalledWith({ op: 'setNewChatShortcut', id: 'off' })
    expect(pressed()).toEqual(['Off'])
    expect(hint()).toBe('Off. Use New Chat… in the Ciaobot menu.')
    expect(document.querySelector('[role="alert"]')).toBeNull()
  })

  it('says when macOS refused the shortcut', async () => {
    install({ ...SHORTCUT, available: false })
    await mountRows(true)
    expect(hint()).toBe('macOS refused this shortcut; another app has registered it.')
    expect(pressed()).toEqual(['⌥⌘K'])
  })

  it.each([
    ['absent', undefined],
    ['null', null],
  ])('hides the row when the snapshot has no shortcut (%s)', async (_label, block) => {
    install(block)
    const view = await mountRows(true)
    expect(view.text()).not.toContain('New chat from anywhere')
    expect(group()).toBeNull()
    expect(view.text()).not.toContain('Start at sign-in')
    expect(view.text()).not.toContain('Show in menu bar')
  })

  it('reports a refused write', async () => {
    install(SHORTCUT, { refuse: true })
    await mountRows(true)
    buttons().find((b) => b.textContent?.trim() === '⌥⌘J')!.click()
    await flushPromises()
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('The Mac app did not change this setting.')
    expect(pressed()).toEqual(['⌥⌘K'])
  })
})
