import { shallowRef } from 'vue'
import type { EventBusKey } from '@vueuse/core'

export type SearchScope = 'all' | 'chats' | 'artifacts' | 'automations' | 'settings' | 'memory' | 'actions'
export const openListSearch: EventBusKey<SearchScope> = Symbol('open-list-search')

/** What a page has to do after a search result opens it. */
export type SearchTarget =
  | { kind: 'setting'; section: string; selector: string }
  | { kind: 'memory'; id: string; topic: boolean }
// The page can still be downloading when the result is chosen. It takes the
// target once it can show it; leaving that page first drops the target.
export const searchTarget = shallowRef<SearchTarget | null>(null)
