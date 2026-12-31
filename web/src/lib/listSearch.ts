import type { EventBusKey } from '@vueuse/core'

export type SearchScope = 'all' | 'chats' | 'artifacts' | 'automations' | 'actions'
export const openListSearch: EventBusKey<SearchScope> = Symbol('open-list-search')
