import { inject, nextTick, shallowRef, watchPostEffect } from 'vue'
import { routeLocationKey, type Router } from 'vue-router'

declare global {
  interface Window {
    __ciaobotQuickActionsReady?: boolean
    __ciaobotOpenQuickChat?: (chatId: string) => Promise<boolean>
  }
}

const opening = shallowRef<symbol>()

// Keep the existing app (including Home's staged Files) alive. Navigation
// completion is separate from the destination composer's history check.
export function installQuickChatNavigation(router: Router) {
  window.__ciaobotOpenQuickChat = async chatId => {
    if (typeof chatId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(chatId)) return false
    const request = Symbol()
    opening.value = request
    delete window.__ciaobotQuickActionsReady
    const path = `/chat/${chatId}`
    try {
      const failure = await router.push(path)
      await nextTick()
      return !failure && opening.value === request && router.currentRoute.value.fullPath === path
    } catch {
      return false
    } finally {
      if (opening.value === request) opening.value = undefined
    }
  }
}

// The shell creates the chat and authenticates the activation against that
// navigation. Capture must start in the dispatch itself, while its grant lives.
export function useQuickActions(actions: {
  chatId: string
  ready: () => boolean
  chat: () => void
  dictate: () => void
  voice: () => void
}) {
  const route = inject(routeLocationKey, null)
  const ready = () => !opening.value && route?.params.chatId === actions.chatId && actions.ready()
  let consumed = false
  watchPostEffect(onCleanup => {
    if (consumed || !ready()) return
    function clear() {
      window.removeEventListener('ciaobot-quick-action', activate)
      delete window.__ciaobotQuickActionsReady
    }
    function activate(event: Event) {
      if (window.__ciaobotQuickActionsReady !== true || !ready()) return
      const action: unknown = (event as CustomEvent).detail?.action
      if (action !== 'chat' && action !== 'dictate' && action !== 'voice') return
      consumed = true
      clear()
      actions[action]()
    }
    window.addEventListener('ciaobot-quick-action', activate)
    window.__ciaobotQuickActionsReady = true
    onCleanup(() => { if (!consumed) clear() })
  })
}
