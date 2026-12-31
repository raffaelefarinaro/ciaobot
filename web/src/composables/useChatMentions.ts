import {
  computed, defineComponent, getCurrentInstance, h, onScopeDispose, render,
  shallowReactive, watch, type ObjectDirective,
} from 'vue'
import { api } from '../lib/api'
import { isCareChat } from '../lib/automationWorkspace'
import { isChatId } from '../lib/chatLinks'
import type { ChatInfo } from '../lib/types'
import { useProjectStore } from '../stores/projects'
import ChatMention from '../components/ChatMention.vue'

type Result = ChatInfo | 'unavailable' | 'error'
const MAX_LOOKUPS = 4
const controls = 'a.chat-link[href], button.inline-mention[data-inline-mention], .chat-mention-slot button'

function focusToken(el: HTMLElement) {
  if (el.matches('a.chat-link')) return `chat:${el.getAttribute('href')}`
  if (el.dataset.inlineMention) return `inline:${el.dataset.inlineMention}`
  return `retry:${el.closest<HTMLElement>('.chat-mention-slot')?.dataset.chatId}`
}

function matchingControls(el: HTMLElement, token: string) {
  return Array.from(el.querySelectorAll<HTMLElement>(controls)).filter(item => focusToken(item) === token)
}

/** Attach to the user message-body alongside v-html. Keep dynamic content out
 * of the Markdown cache so signal and title updates preserve the anchor. */
export function useChatMentions(workspace: () => string | undefined) {
  const store = useProjectStore()
  const context = getCurrentInstance()!.appContext
  const scope = computed(() => workspace() === store.activeWorkspace ? workspace() : undefined)
  const projects = computed(() => new Set(store.projects
    .filter(project => project.workspace === scope.value).map(project => project.project_id)))
  const counts = shallowReactive(new Map<string, number>())
  const results = shallowReactive(new Map<string, Result>())
  const pending = new Map<string, AbortController>()
  const queued = new Set<string>()
  const rows = computed(() => {
    const found = new Map<string, ChatInfo>()
    if (counts.size) {
      for (const chat of store.chats) if (counts.has(chat.chat_id)) found.set(chat.chat_id, chat)
    }
    return found
  })

  function allowed(chat: ChatInfo) {
    return !!scope.value && chat.local !== false && !isCareChat(chat) && projects.value.has(chat.project_id)
  }
  function target(id: string): Result | 'loading' {
    if (!scope.value) return 'unavailable'
    const row = rows.value.get(id) ?? results.get(id)
    if (!row) return 'loading'
    if (typeof row === 'string') return row
    return allowed(row) ? row : 'unavailable'
  }
  function forget(id: string) {
    queued.delete(id)
    pending.get(id)?.abort()
    pending.delete(id)
    results.delete(id)
  }
  function enqueue(id: string) {
    if (!scope.value || !counts.has(id) || rows.value.has(id) || pending.has(id)) return
    if (results.get(id) === 'error') results.delete(id)
    queued.add(id)
  }
  function drain() {
    for (const id of queued) {
      if (pending.size >= MAX_LOOKUPS) break
      queued.delete(id)
      if (scope.value && counts.has(id) && !rows.value.has(id)) void lookup(id)
    }
  }
  async function lookup(id: string) {
    const request = new AbortController()
    pending.set(id, request)
    try {
      // Active-only boot omits archives. Read just the exact reference, never
      // enumerate other workspaces or add a lookup result to the global store.
      const chat = await api.get<ChatInfo>(`/api/chats/${id}`, request.signal)
      if (request.signal.aborted) return
      results.set(id, chat.chat_id === id && allowed(chat) ? chat : 'unavailable')
    } catch (error) {
      if (request.signal.aborted) return
      const status = (error as { status?: number })?.status
      if (status && [401, 403, 404, 410].includes(status)) results.set(id, 'unavailable')
      else if (!results.has(id)) results.set(id, 'error')
    } finally {
      if (pending.get(id) === request) {
        pending.delete(id)
        drain()
      }
    }
  }
  watch([scope, rows, projects], ([current, live, accessible], [previous, before, priorProjects]) => {
    const expanded = accessible !== priorProjects && [...accessible].some(id => !priorProjects.has(id))
    for (const id of counts.keys()) {
      if (current !== previous || live.has(id) || before.has(id)
        || (expanded && results.get(id) === 'unavailable')) forget(id)
      const cached = results.get(id)
      if (typeof cached === 'object' && !allowed(cached)) results.set(id, 'unavailable')
      if (!results.has(id)) enqueue(id)
    }
    drain()
  })
  function refresh() {
    for (const [id, result] of results) if (typeof result === 'object') enqueue(id)
    drain()
  }
  window.addEventListener('focus', refresh)
  onScopeDispose(() => {
    window.removeEventListener('focus', refresh)
    queued.clear()
    for (const request of pending.values()) request.abort()
    pending.clear()
  })

  // v-html owns the surrounding nodes. Give each slot an independent Vue root
  // with the panel's Pinia context, disposed before the HTML is replaced.
  const Slot = defineComponent({
    props: { id: { type: String, required: true } },
    setup(props) {
      return () => h(ChatMention, {
        chatId: props.id, target: target(props.id),
        onRetry() {
          enqueue(props.id)
          drain()
        },
      })
    },
  })
  const mounted = new WeakMap<HTMLElement, HTMLElement[]>()
  const focus = new WeakMap<HTMLElement, { token: string; index: number }>()
  function attach(el: HTMLElement) {
    const slots = Array.from(el.querySelectorAll<HTMLElement>('span.chat-mention-slot[data-chat-id]'))
    for (const slot of slots) {
      const id = slot.dataset.chatId!
      if (!isChatId(id)) continue
      counts.set(id, (counts.get(id) || 0) + 1)
      const node = h(Slot, { id })
      node.appContext = context
      render(node, slot)
    }
    // Acquire the new slots before releasing the old ones: an adjacent task
    // update must not discard an archived title, pending read or Retry state.
    release(el)
    mounted.set(el, slots)
    const saved = focus.get(el)
    focus.delete(el)
    if (saved && document.activeElement === document.body) {
      matchingControls(el, saved.token)[saved.index]?.focus({ preventScroll: true })
    }
  }
  function release(el: HTMLElement) {
    for (const slot of mounted.get(el) ?? []) {
      const id = slot.dataset.chatId!
      const count = counts.get(id) ?? 0
      if (count > 1) counts.set(id, count - 1)
      else {
        counts.delete(id)
        forget(id)
      }
    }
    mounted.delete(el)
  }
  function detach(el: HTMLElement) {
    for (const slot of mounted.get(el) ?? []) render(null, slot)
  }
  const vChatMentions: ObjectDirective<HTMLElement> = {
    mounted: attach,
    beforeUpdate(el, _, next, prev) {
      if (next.props?.innerHTML === prev?.props?.innerHTML) return
      const active = document.activeElement
      if (active instanceof HTMLElement && el.contains(active) && active.matches(controls)) {
        const token = focusToken(active)
        focus.set(el, { token, index: matchingControls(el, token).indexOf(active) })
      }
      detach(el)
    },
    updated(el, _, next, prev) {
      if (next.props?.innerHTML !== prev?.props?.innerHTML) attach(el)
    },
    beforeUnmount(el) {
      detach(el)
      release(el)
    },
  }
  return { vChatMentions, refresh }
}
