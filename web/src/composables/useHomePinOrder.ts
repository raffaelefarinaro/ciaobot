import { computed } from 'vue'
import { useStorage } from '@vueuse/core'

// Both Home and the transient menu are keyed by workspace. Write before
// Reka unmounts the item; VueUse also notifies the mounted Home in this tab.
export function useHomePinOrder(workspace: string) {
  const scope = `ciao.home.${encodeURIComponent(workspace)}`
  const order = useStorage<string[]>(`${scope}.pins`, [], undefined, { flush: 'sync', writeDefaults: false })
  const keys = computed(() => new Set(Array.isArray(order.value) ? order.value.filter(k => typeof k === 'string') : []))
  function setPinned(key: string, pinned: boolean, visible: string[] = []) {
    const next = new Set([...keys.value, ...visible])
    if (pinned) next.add(key)
    else next.delete(key)
    order.value = [...next]
  }
  return { scope, order, keys, setPinned }
}
