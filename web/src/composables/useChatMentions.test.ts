// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h, ref, withDirectives } from 'vue'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { api } from '../lib/api'
import type { ChatInfo } from '../lib/types'
import { renderMarkdown, renderUserMarkdown } from '../lib/safeMarkdown'
import { useProjectStore } from '../stores/projects'
import { useChatMentions } from './useChatMentions'

const id = 'chat-0123abcd'
const token = `@chat/${id}`
const chat = { chat_id: id, project_id: 'p', title: 'Before', archived: false } as ChatInfo
const known = new Map([[id, 'Before']])
enableAutoUnmount(afterEach)
beforeEach(() => {
  setActivePinia(createPinia())
  const store = useProjectStore()
  store.projects = [{ project_id: 'p', workspace: 'personal' }] as typeof store.projects
})
afterEach(() => { vi.restoreAllMocks() })

function bubble(initial = token, decorate = (html: string) => html) {
  const text = ref(initial)
  const wrapper = mount(defineComponent({
    setup() {
      const { vChatMentions } = useChatMentions(() => 'personal')
      return () => withDirectives(h('div', {
        innerHTML: decorate(renderUserMarkdown(text.value, [], known, { chatMentions: true })),
      }), [[vChatMentions]])
    },
  }), { attachTo: document.body })
  return { wrapper, text }
}

it('preserves code, URLs and linked labels, bare IDs and assistant behavior', async () => {
  const get = vi.spyOn(api, 'get').mockRejectedValue({ status: 404 })
  const { wrapper } = bubble([
    `${id} \`${token}\` [${token}](/) https://example.org/?q=${token}`,
    `x${token} ${token}.md ${token}-extra ${token}/more`,
    '```', token, '```',
  ].join('\n'))
  await flushPromises()
  expect(wrapper.find('.chat-mention-slot').exists()).toBe(false)
  expect(wrapper.get('code').text()).toBe(token)
  expect(wrapper.get('.chat-link').text()).toBe('Before')
  expect(get).not.toHaveBeenCalled()
  expect(renderMarkdown(token, [], known)).toContain('@chat/<a class="chat-link"')
})

it('keeps the focused anchor through live title, activity, unread and archive changes', async () => {
  const store = useProjectStore()
  store.chats = [{ ...chat }]
  const get = vi.spyOn(api, 'get').mockRejectedValue({ status: 404 })
  const { wrapper } = bubble(`See (${token}), now.`)
  await flushPromises()
  expect(wrapper.text()).toBe('See (Before), now.')
  const link = wrapper.get<HTMLAnchorElement>('a.chat-link').element
  expect(link.title).toBe('Before · Open')
  expect(link.getAttribute('href')).toBe(`/chat/${id}`)
  link.focus()
  store.chats[0].title = '<img src=x>'
  store.projectStreaming = { [id]: true }
  store.chats[0].last_activity_at = '2026-08-11T12:00:00Z'
  await flushPromises()
  expect(document.activeElement).toBe(link)
  expect(link.querySelector('img')).toBeNull()
  expect(link.querySelector('.chat-signal--working')).toBeTruthy()
  expect(link.title).toBe('<img src=x> · Working')
  store.projectStreaming = {}
  await flushPromises()
  expect(link.title).toBe('<img src=x> · Unread chat')
  expect(link.getAttribute('aria-label')).toBe(link.title)
  Object.assign(store.chats[0], { archived: true, title: '  ' })
  await flushPromises()
  expect(link.title).toBe('Untitled chat · Archived')
  expect(link.querySelector('.chat-signals')).toBeNull()
  expect(link.querySelector('svg polyline')).toBeTruthy()
  store.chats[0].local = false
  await flushPromises()
  expect(wrapper.text()).toBe('See (Chat unavailable), now.')
  expect(get).not.toHaveBeenCalled()
})

it('deduplicates lookups, retries, retains known data through refresh and drops denied titles', async () => {
  const get = vi.spyOn(api, 'get').mockRejectedValueOnce({ status: 503 })
    .mockResolvedValueOnce({ ...chat, archived: true })
    .mockRejectedValueOnce({ status: 500 }).mockRejectedValueOnce({ status: 403 })
  const { wrapper } = bubble(`${token} ${token}`)
  expect(wrapper.text()).toContain('Loading chat…')
  await flushPromises()
  expect(get).toHaveBeenCalledTimes(1)
  expect(get.mock.calls[0][0]).toBe(`/api/chats/${id}`)
  expect(wrapper.text()).toContain('Couldn’t load chat')
  await wrapper.findAll('button')[0].trigger('click')
  await flushPromises()
  expect(wrapper.findAll('a')).toHaveLength(2)
  expect(document.activeElement).toBe(wrapper.get('a').element)
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  expect(wrapper.get('a').attributes('title')).toBe('Before · Archived')
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  expect(wrapper.find('a').exists()).toBe(false)
  expect(wrapper.text()).toBe('Chat unavailable Chat unavailable')
})

it('rejects foreign results and aborts stale requests when HTML changes', async () => {
  const get = vi.spyOn(api, 'get').mockResolvedValueOnce({ ...chat, project_id: 'foreign' })
    .mockImplementation(() => new Promise(() => {}))
  const { wrapper, text } = bubble()
  await flushPromises()
  expect(wrapper.text()).toBe('Chat unavailable')
  text.value = '@chat/chat-12345678'
  await flushPromises()
  expect(wrapper.text()).toBe('Loading chat…')
  text.value = 'done'
  await flushPromises()
  expect(get.mock.calls[1][1]?.aborted).toBe(true)
  expect(wrapper.text()).toBe('done')
})

it('uses the failed fallback until live row signals take priority, then clears revoked scope', async () => {
  const store = useProjectStore()
  const get = vi.spyOn(api, 'get').mockResolvedValue({ ...chat, last_error: 'failed' })
  const { wrapper } = bubble()
  await flushPromises()
  expect(wrapper.get('a').attributes('title')).toBe('Before · Failed')
  expect(wrapper.find('.chat-signal--failed .activity-glyph--alert').exists()).toBe(true)
  store.chats = [{ ...chat, title: 'Current', last_error: 'failed' }]
  await flushPromises()
  expect(wrapper.get('a').attributes('title')).toBe('Current · Run failed, needs attention')
  store.activeWorkspace = 'other'
  await flushPromises()
  expect(wrapper.text()).toBe('Chat unavailable')
  expect(get).toHaveBeenCalledTimes(1)
})

it('limits distinct reads, drains the queue and cancels outstanding and queued reads on unmount', async () => {
  const finish: (() => void)[] = []
  const get = vi.spyOn(api, 'get').mockImplementation(() => new Promise((_, reject) => {
    finish.push(() => reject({ status: 404 }))
  }))
  const tokens = Array.from({ length: 10 }, (_, i) => `@chat/chat-0000000${i}`)
  const { wrapper } = bubble([...tokens, ...tokens].join(' '))
  await flushPromises()
  expect(get).toHaveBeenCalledTimes(4)
  finish[0]()
  await flushPromises()
  expect(get).toHaveBeenCalledTimes(5)
  expect(get.mock.calls[4][0]).toBe('/api/chats/chat-00000004')
  wrapper.unmount()
  expect(get.mock.calls.slice(1).every(([, signal]) => signal?.aborted)).toBe(true)
  finish.slice(1).forEach(done => done())
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  expect(get).toHaveBeenCalledTimes(5)
})

it('retains negative results across focus and equivalent polls until the live row or scope changes', async () => {
  const store = useProjectStore()
  const get = vi.spyOn(api, 'get').mockRejectedValue({ status: 404 })
  const { wrapper, text } = bubble()
  await flushPromises()
  text.value = `See ${token}`
  store.projects = [...store.projects]
  store.chats = []
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  expect(wrapper.text()).toBe('See Chat unavailable')
  expect(get).toHaveBeenCalledTimes(1)
  store.chats = [{ ...chat }]
  await flushPromises()
  expect(wrapper.get('a').text()).toBe('Before')
  store.chats = []
  await flushPromises()
  expect(get).toHaveBeenCalledTimes(2)
  store.activeWorkspace = 'other'
  await flushPromises()
  store.activeWorkspace = 'personal'
  await flushPromises()
  expect(get).toHaveBeenCalledTimes(3)
})

it('restores the same occurrence of a chat link or inline token when a task changes lane', async () => {
  const get = vi.spyOn(api, 'get').mockResolvedValue({ ...chat, archived: true })
  const lane = ref('Backlog')
  const button = (task: string) =>
    `<button class="inline-mention" data-inline-mention="@task/${task}">${lane.value}</button>`
  const { wrapper } = bubble(`${token} ${token}`, html =>
    `${button('one')}${lane.value === 'Done' ? '' : button('two')}${button('one')}${html}`)
  await flushPromises()
  const links = () => wrapper.findAll<HTMLAnchorElement>('a.chat-link')
  const buttons = () => wrapper.findAll<HTMLButtonElement>('button.inline-mention')
  links()[1].element.focus()
  lane.value = 'In progress'
  await flushPromises()
  expect(document.activeElement).toBe(links()[1].element)
  buttons()[2].element.focus()
  lane.value = 'Done'
  await flushPromises()
  expect(document.activeElement).toBe(buttons()[1].element)
  expect(buttons()[1].text()).toBe('Done')
  expect(get).toHaveBeenCalledTimes(1)
})

it('keeps a pending lookup and focused retry across adjacent changes and retries only on request', async () => {
  let fail!: () => void
  const get = vi.spyOn(api, 'get').mockImplementationOnce(() => new Promise((_, reject) => {
    fail = () => reject({ status: 503 })
  })).mockResolvedValueOnce(chat)
  const { wrapper, text } = bubble()
  await flushPromises()
  text.value = `See ${token}`
  await flushPromises()
  expect(get.mock.calls[0][1]?.aborted).toBe(false)
  fail()
  await flushPromises()
  wrapper.get<HTMLButtonElement>('button').element.focus()
  window.dispatchEvent(new Event('focus'))
  text.value = `Open ${token}`
  await flushPromises()
  expect(document.activeElement).toBe(wrapper.get('button').element)
  expect(get).toHaveBeenCalledTimes(1)
  await wrapper.get('button').trigger('click')
  await flushPromises()
  expect(document.activeElement).toBe(wrapper.get('a').element)
  expect(get).toHaveBeenCalledTimes(2)
})
