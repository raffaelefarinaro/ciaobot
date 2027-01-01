// @vitest-environment jsdom
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import HomeIntake from '../components/HomeIntake.vue'
import { useComposerUploads } from '../composables/useComposerInputs'
import { useProjectStore } from '../stores/projects'
import { writeChatDraft } from './chatDrafts'
import { safeToRefresh } from './refreshSafety'
import { voiceSource } from './voiceSource'

const route = vi.hoisted(() => ({ name: 'chat', params: { chatId: '' } }))
vi.mock('../router', () => ({ router: { currentRoute: { value: route } } }))

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
  sessionStorage.clear()
  document.body.replaceChildren()
  history.replaceState({}, '')
  voiceSource.value = undefined
  route.name = 'chat'
  route.params.chatId = ''
  useProjectStore().bootstrapped = true
})

it('allows idle Home and a settled chat only', () => {
  expect(safeToRefresh()).toBe(true)
  for (route.name of ['settings', 'project', 'quick', 'tasks']) expect(safeToRefresh()).toBe(false)
  route.name = 'chat-detail'
  route.params.chatId = 'a'
  expect(safeToRefresh()).toBe(false)
  useProjectStore().activeChatId = 'a'
  expect(safeToRefresh()).toBe(true)
})

it('protects a real Home draft even after unmount and a workspace change', async () => {
  const store = useProjectStore()
  const home = mount(HomeIntake, { global: { stubs: { ComposerAttachButton: true } } })
  await home.get('#home-intake-prompt').setValue('keep me')
  expect(safeToRefresh()).toBe(false)
  home.unmount()
  store.activeWorkspace = 'other'
  expect(store.hasHomeDraft()).toBe(false)
  expect(safeToRefresh()).toBe(false)
})

it('protects drafts in other chats', () => {
  expect(safeToRefresh()).toBe(true)
  writeChatDraft('elsewhere', 'keep me')
  expect(safeToRefresh()).toBe(false)
})

it('protects unfinished uploads and staged attachments after leaving a chat', async () => {
  const store = useProjectStore()
  const transfer = useComposerUploads().trackUpload('file', 1, async () => {})
  expect(safeToRefresh()).toBe(false)
  await transfer
  expect(safeToRefresh()).toBe(true)
  store.addPendingImageRefs('other', ['ref'])
  expect(safeToRefresh()).toBe(false)
})

it('defers for detached voice, overlay history, streaming and unacknowledged sends', () => {
  voiceSource.value = { chatId: 'a', stop: vi.fn(), editDetached: vi.fn() }
  expect(safeToRefresh()).toBe(false)
  voiceSource.value = undefined
  history.replaceState({ ciaoOverlay: 'peek' }, '')
  expect(safeToRefresh()).toBe(false)
  history.replaceState({}, '')
  const store = useProjectStore()
  store.streaming.a = true
  expect(safeToRefresh()).toBe(false)
  store.streaming.a = false
  expect(safeToRefresh()).toBe(true)
  sessionStorage.setItem('ciao-unconfirmed-messages', '{"a":[{"send_id":"s"}]}')
  expect(safeToRefresh()).toBe(false)
  sessionStorage.clear()
  localStorage.setItem('ciao-unacked-sends', '{"a":{"id":"s"}}')
  expect(safeToRefresh()).toBe(false)
})

it.each(['<div role="dialog"></div>', '<textarea>composing</textarea>', '<div class="voice-dock"></div>',
  '<div class="composer-bar--dictating"></div>', '<div class="terminal-pane--open"></div>'])(
  'protects local UI state: %s', markup => {
    document.body.innerHTML = markup
    expect(safeToRefresh()).toBe(false)
  },
)

it('allows an autofocused idle composer but protects edits before the next render', () => {
  const input = document.createElement('textarea')
  document.body.append(input)
  input.dataset.idleComposer = ''
  input.focus()
  expect(safeToRefresh()).toBe(true)
  input.value = 'typing'
  expect(safeToRefresh()).toBe(false)
})

it('defers while an empty editor has focus', () => {
  const input = document.createElement('textarea')
  document.body.append(input)
  input.focus()
  expect(safeToRefresh()).toBe(false)
  input.blur()
  expect(safeToRefresh()).toBe(true)
})
