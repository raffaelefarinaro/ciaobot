// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h, nextTick } from 'vue'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { api } from '../../lib/api'
import { writeChatDraft } from '../../lib/chatDrafts'
import { pendingConfirm } from '../../lib/confirm'
import { readyHealth } from '../../lib/sourceHealth'
import { useTaskSignalsStore } from '../../stores/taskSignals'
import type { ChatInfo } from '../../lib/types'
import { useHomePinOrderStore } from '../../stores/homePinOrder'
import { useProjectStore } from '../../stores/projects'
import ArchiveSuggestion from '../ArchiveSuggestion.vue'
import HomeRecentChats from '../HomeRecentChats.vue'
import HomeIntake from '../HomeIntake.vue'

enableAutoUnmount(afterEach)
beforeEach(() => {
  localStorage.clear()
  setActivePinia(createPinia())
  vi.useFakeTimers({ toFake: ['Date'] })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})
const day = 86_400_000
function seed(...ages: number[]) {
  const store = useProjectStore()
  store.activeWorkspace = 'personal'
  store.bootstrapped = true
  store.projects = [{ project_id: 'p', workspace: 'personal', name: 'General' }] as never
  store.workspaces = [{ name: 'personal', color: 'orange' }] as never
  store.chats = ages.map((age, i) => ({
    chat_id: `c${i}`, title: `Chat ${i}`, project_id: 'p', archived: false,
    archive_eligible: true, archive_suggested: true, last_read_at: new Date().toISOString(),
    last_activity_at: new Date(Date.now() - age * day).toISOString(),
  })) as ChatInfo[]
  return store
}
function inline() {
  return mount(defineComponent({
    setup() {
      const store = useProjectStore()
      return () => h(ArchiveSuggestion, { chat: store.chats[0] })
    },
  }))
}

function emptyChats(...ages: number[]) {
  const tasks = useTaskSignalsStore()
  tasks.loadedWorkspace = 'personal'
  tasks.health = readyHealth()
  vi.spyOn(api, 'get').mockResolvedValue({ events: [], total: 0, limit: 1, offset: 0 })
  const store = seed(...ages)
  for (const chat of store.chats) {
    Object.assign(chat, {
      title: 'New Chat', created_at: chat.last_activity_at, last_activity_at: '',
      session_id: '', user_turn_count: 0, archive_eligible: false,
    })
  }
  return store
}

async function mountCleanup() {
  const home = mount(HomeRecentChats)
  await vi.dynamicImportSettled()
  return home
}

it('requires current task data from the selected workspace before suggesting deletion', async () => {
  emptyChats(2)
  const tasks = useTaskSignalsStore()
  tasks.loadedWorkspace = 'other'
  const home = await mountCleanup()
  expect(home.find('.empty-chat-suggestion').exists()).toBe(false)
  tasks.loadedWorkspace = 'personal'
  tasks.health.status = 'stale'
  await nextTick()
  expect(home.find('.empty-chat-suggestion').exists()).toBe(false)
  tasks.health = readyHealth()
  await nextTick()
  expect(home.find('.empty-chat-suggestion').exists()).toBe(true)
})

it('keeps a Home upload out of cleanup and recents even when chat_created arrives first', async () => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:home-preview')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const store = emptyChats(1)
  const destination = { ...store.chats[0], chat_id: 'upload' }
  let created!: (chat: ChatInfo) => void
  vi.spyOn(store, 'createChat').mockImplementation(() => new Promise(resolve => { created = resolve }))
  const upload = vi.spyOn(store, 'uploadImagesUnstaged').mockResolvedValue({
    refs: ['first.png'], files: [], notices: [], failures: [],
  })
  const home = await mountCleanup()
  const composer = mount(HomeIntake)
  const file = new File(['photo'], 'photo.png', { type: 'image/png' })
  await composer.get('form').trigger('drop', { dataTransfer: { files: [file], items: [] } })
  await flushPromises()
  store.chats.push(destination)
  const check = () => {
    expect(home.get('.empty-chat-suggestion .btn-danger').text()).toBe('Delete 1 empty chat')
    expect(home.find('[data-chat-id="upload"]').exists()).toBe(false)
    expect(store.projectChats('p').map(c => c.chat_id)).toEqual(['c0'])
  }
  await nextTick()
  check()
  created(destination)
  await vi.waitFor(() => expect(upload).toHaveBeenCalled())
  await composer.get('#home-intake-prompt').setValue('[Image 1] check and fix')
  check()
  composer.unmount()
  await nextTick()
  check()
  const reopened = mount(HomeIntake)
  vi.spyOn(store, 'sendMessage').mockReturnValue(true)
  vi.spyOn(store, 'switchChat').mockResolvedValue(undefined)
  await reopened.get('form').trigger('submit')
  await flushPromises()
  expect(store.sendMessage).toHaveBeenCalledWith('upload', '[Image 1] check and fix')
  expect(store.activeChatsAll.map(c => c.chat_id)).toContain('upload')
})

it('offers cleanup on Home reload for a minute-old chat without reading history or deleting', async () => {
  emptyChats(60_000 / day, 0)
  writeChatDraft('c1', 'still writing')
  const del = vi.spyOn(api, 'del')
  const home = await mountCleanup()
  expect(home.get('.empty-chat-suggestion .btn-danger').text()).toBe('Delete 1 empty chat')
  expect(api.get).not.toHaveBeenCalled()
  expect(del).not.toHaveBeenCalled()
})

it('offers one cleanup across all recents, excluding drafts, pins, activity and renamed chats', async () => {
  const store = emptyChats(1, 0.99, 2, 2, 2, 2, 2, 2, 2, 2, 35)
  store.activeChatId = 'c1'
  store.chats[2].title = 'Fix error'
  store.chats[3].session_id = 'used'
  store.chats[4].user_turn_count = 1
  store.chats[5].user_turn_count = undefined
  writeChatDraft('c6', 'unfinished')
  writeChatDraft('c7', '', localStorage, { reviewImages: true })
  useHomePinOrderStore().setPinned('chat:c8', true)
  store.projectStreaming.c9 = true
  const del = vi.spyOn(api, 'del').mockResolvedValue({ deleted: true })
  const home = await mountCleanup()
  const button = home.get('.empty-chat-suggestion .btn-danger')
  expect(button.text()).toBe('Delete 2 empty chats')
  await button.trigger('click')
  expect(pendingConfirm.value?.initialFocus).toBe('cancel')
  pendingConfirm.value!.resolve(false)
  await flushPromises()
  expect(del).not.toHaveBeenCalled()
  await button.trigger('click')
  pendingConfirm.value!.resolve(true)
  await flushPromises()
  expect(del.mock.calls.map(([path]) => path).sort()).toEqual([
    '/api/chats/c0?only_if_empty=1', '/api/chats/c10?only_if_empty=1',
  ])
  expect(home.find('.empty-chat-suggestion').exists()).toBe(false)
  expect(store.chats).toHaveLength(9)
})

it('keeps newly drafted chats, later additions and server refusals out of the deletion result', async () => {
  const store = emptyChats(2, 3, 4)
  const del = vi.spyOn(api, 'del').mockResolvedValue({ deleted: false })
  const home = await mountCleanup()
  await home.get('.empty-chat-suggestion .btn-danger').trigger('click')
  writeChatDraft('c0', 'keep')
  store.chats[1].user_turn_count = 1
  store.chats.push({ ...store.chats[2], chat_id: 'later' })
  pendingConfirm.value!.resolve(true)
  await flushPromises()
  expect(del.mock.calls).toEqual([['/api/chats/c2?only_if_empty=1']])
  expect(store.chats).toHaveLength(4)
  expect(store.toasts.at(-1)?.title).toContain('Some chats could not be deleted')
})

it('snoozes empty chat cleanup for a week without hiding archive review', async () => {
  const store = emptyChats(2, 40)
  Object.assign(store.chats[1], { archive_eligible: true, last_activity_at: store.chats[1].created_at })
  const home = await mountCleanup()
  await home.get('.empty-chat-suggestion button:last-child').trigger('click')
  expect(home.find('.empty-chat-suggestion').exists()).toBe(false)
  expect(home.find('.archive-suggestion').exists()).toBe(true)
  vi.setSystemTime(Date.now() + 7 * day)
  expect((await mountCleanup()).text()).toContain('Delete 1 empty chat')
})

it('skips unavailable and nonempty transcripts and rechecks drafts after the history read', async () => {
  emptyChats(2, 3, 4, 5)
  vi.mocked(api.get)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ total: 1 })
    .mockImplementationOnce(async () => {
      writeChatDraft('c2', 'just started')
      return { events: [], total: 0, limit: 1, offset: 0 }
    })
  const del = vi.spyOn(api, 'del').mockResolvedValue({ deleted: true })
  const home = await mountCleanup()
  await home.get('.empty-chat-suggestion .btn-danger').trigger('click')
  pendingConfirm.value!.resolve(true)
  await flushPromises()
  expect(del.mock.calls).toEqual([['/api/chats/c3?only_if_empty=1']])
})

async function mountReview() {
  const home = mount(HomeRecentChats)
  await flushPromises()
  return home
}

it('shows one weekly review only for quiet eligible chats, with no default consent', async () => {
  const store = seed(30, 29, 42, 50, 60, 70, 90)
  store.chats[0].archive_suggested = false
  store.chats[2].archive_eligible = false
  writeChatDraft('c3', 'unfinished')
  writeChatDraft('c4', '', localStorage, { reviewImages: true })
  useHomePinOrderStore().setPinned('chat:c5', true)
  store.projectStreaming.c6 = true
  const home = await mountReview()
  expect(home.findAll('.archive-suggestion')).toHaveLength(1)
  const card = home.get('.archive-suggestion')
  expect(card.text()).toContain('Review 1 chat')
  await card.get('.btn-primary').trigger('click')
  expect(card.get('label').text()).toContain('Chat 0')
  expect(card.findAll('input:checked')).toHaveLength(0)
  expect(card.get('.btn-primary').attributes('disabled')).toBeDefined()
  await card.get('input').setValue(true)
  await card.get('.btn-small').trigger('click')
  await card.get('.btn-primary').trigger('click')
  expect(card.findAll('input:checked')).toHaveLength(0)
})

it('Keep open for now allows a later suggestion', async () => {
  const store = seed(1)
  const next = { ...store.chats[0] }
  const patch = vi.spyOn(api, 'patch').mockResolvedValue({ ...next, archive_suggested: false })
  const panel = inline()
  expect(panel.get('.btn-small').text()).toBe('Keep open for now')
  await panel.get('.btn-small').trigger('click')
  await flushPromises()
  expect(patch).toHaveBeenCalledWith('/api/chats/c0', { archive_suggestion_dismissed: true, temporary: true })
  expect(panel.find('section').exists()).toBe(false)
  store.reconcileChatList([{ ...next, last_activity_at: new Date().toISOString() }])
  await nextTick()
  expect(panel.find('section').exists()).toBe(true)
})

it('Never suggest again permanently dismisses both surfaces through the chat PATCH', async () => {
  const store = seed(1)
  const stale = { ...store.chats[0] }
  const patch = vi.spyOn(api, 'patch').mockResolvedValue({ ...store.chats[0], archive_suggested: false, archive_eligible: false })
  const panel = inline()
  expect(panel.get('.dismiss').text()).toBe('Never suggest again')
  await panel.get('.dismiss').trigger('click')
  await flushPromises()
  expect(patch).toHaveBeenCalledWith('/api/chats/c0', { archive_suggestion_dismissed: true })
  store.reconcileChatList([stale])
  await nextTick()
  expect(panel.find('section').exists()).toBe(false)
  vi.setSystemTime(Date.now() + 31 * day)
  expect((await mountReview()).find('.archive-suggestion').exists()).toBe(false)
})

it('dismisses just one inactive chat without archiving or snoozing the rest', async () => {
  const store = seed(31, 45)
  const patch = vi.spyOn(api, 'patch').mockResolvedValue({ ...store.chats[0], archive_suggested: false, archive_eligible: false })
  const post = vi.spyOn(api, 'post')
  const home = await mountReview()
  await home.get('.archive-suggestion .btn-primary').trigger('click')
  await home.get('.choice input').setValue(true)
  await home.get('.dismiss').trigger('click')
  await flushPromises()
  expect(patch).toHaveBeenCalledWith('/api/chats/c0', { archive_suggestion_dismissed: true })
  expect(home.findAll('.choice')).toHaveLength(1)
  expect(home.get('.choice').text()).toContain('Chat 1')
  expect(home.find('input:checked').exists()).toBe(false)
  expect(post).not.toHaveBeenCalled()
  expect(store.chats[0].archived).toBe(false)
})

it('Next week lasts seven days across remounts and does not silence the inline prompt', async () => {
  seed(2, 30)
  const home = await mountReview()
  await home.get('.archive-suggestion .btn-small').trigger('click')
  expect(inline().text()).toContain('Archive this chat?')
  vi.setSystemTime(Date.now() + 6 * day)
  expect((await mountReview()).find('.archive-suggestion').exists()).toBe(false)
  vi.setSystemTime(Date.now() + day)
  expect((await mountReview()).find('.archive-suggestion').exists()).toBe(true)
})

it('sends only selected, unchanged versions and checks drafts again before committing', async () => {
  const store = seed(30, 40, 50, 60)
  const post = vi.spyOn(api, 'post').mockResolvedValue({})
  const home = await mountReview()
  await home.get('.archive-suggestion .btn-primary').trigger('click')
  for (const input of home.findAll('.choice input').slice(0, 3)) await input.setValue(true)
  store.chats[1].last_activity_at = new Date(Date.now() - 39 * day).toISOString()
  await nextTick()
  writeChatDraft('c2', 'draft started elsewhere')
  await home.get('.archive-suggestion .btn-primary').trigger('click')
  await flushPromises()
  expect(post).toHaveBeenCalledTimes(1)
  expect(post).toHaveBeenCalledWith('/api/chats/c0/archive', { archive_if_unchanged: store.chats[0].last_activity_at })
  expect(store.chats.filter(c => c.archived).map(c => c.chat_id)).toEqual(['c0'])
})

it('excludes old chats inline and waits for the engine signal on recent chats', async () => {
  const store = seed(30)
  const panel = inline()
  expect(panel.find('section').exists()).toBe(false)
  store.chats[0].archive_suggested = false
  store.chats[0].last_activity_at = new Date().toISOString()
  await nextTick()
  expect(panel.find('section').exists()).toBe(false)
  store.chats[0].archive_suggested = true
  await nextTick()
  const post = vi.spyOn(api, 'post').mockResolvedValue({})
  await panel.get('.btn-primary').trigger('click')
  expect(post).not.toHaveBeenCalled()
  store.dismissToast(store.toasts[0].id)
  await flushPromises()
  expect(post).toHaveBeenCalledWith('/api/chats/c0/archive', { archive_if_unchanged: store.chats[0].last_activity_at })
})

it('rechecks an inline archive if a draft appeared during Undo', async () => {
  const store = seed(1)
  const post = vi.spyOn(api, 'post').mockResolvedValue({})
  await inline().get('.btn-primary').trigger('click')
  writeChatDraft('c0', 'Keep this draft')
  store.dismissToast(store.toasts[0].id)
  await flushPromises()
  expect(store.chatById('c0')?.archived).toBe(false)
  expect(post).not.toHaveBeenCalled()
})

it('leaves a failed dismissal available to retry', async () => {
  const store = seed(1)
  vi.spyOn(api, 'patch').mockRejectedValue(new Error('offline'))
  const error = vi.spyOn(store, 'pushErrorToast')
  const panel = inline()
  await panel.get('.btn-small').trigger('click')
  await flushPromises()
  expect(error).toHaveBeenCalledOnce()
  expect(panel.get('.btn-small').attributes('disabled')).toBeUndefined()
})

it('refetches a 409 conflict, drops stale consent and ignores a late stale list', async () => {
  const store = seed(32, 45)
  const stale = { ...store.chats[0] }
  const fresh = { ...stale, last_activity_at: new Date().toISOString(), archive_suggested: false, archive_eligible: false }
  const get = vi.spyOn(api, 'get').mockResolvedValue(fresh)
  const post = vi.spyOn(api, 'post').mockRejectedValue(Object.assign(new Error('Changed'), { status: 409 }))
  const home = await mountReview()
  await home.get('.archive-suggestion .btn-primary').trigger('click')
  await home.get('.choice input').setValue(true)
  await home.get('.archive-suggestion .btn-primary').trigger('click')
  await flushPromises()
  expect(get).toHaveBeenCalledWith('/api/chats/c0')
  expect(store.chatById('c0')).toMatchObject(fresh)
  expect(home.findAll('.choice')).toHaveLength(1)
  expect(home.get('.choice').text()).toContain('Chat 1')
  expect(home.get('.archive-suggestion .btn-primary').attributes('disabled')).toBeDefined()
  store.reconcileChatList([stale, store.chats[1]])
  await nextTick()
  expect(home.findAll('.choice')).toHaveLength(1)
  expect(post).toHaveBeenCalledTimes(1)
})

it('keeps a rejected inline version hidden on refresh failure but accepts a new answer', async () => {
  const store = seed(2)
  vi.spyOn(api, 'get').mockRejectedValue(new Error('offline'))
  vi.spyOn(api, 'post').mockRejectedValue(Object.assign(new Error('Changed'), { status: 409 }))
  const panel = inline()
  await panel.get('.btn-primary').trigger('click')
  store.dismissToast(store.toasts[0].id)
  await flushPromises()
  expect(store.chats[0].archived).toBe(false)
  expect(panel.find('section').exists()).toBe(false)
  store.chats[0].last_activity_at = new Date().toISOString()
  await nextTick()
  expect(panel.find('section').exists()).toBe(true)
})
