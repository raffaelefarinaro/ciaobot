import type { EventBusKey } from '@vueuse/core'

export type SearchScope = 'chats' | 'artifacts' | 'automations'
export const openListSearch: EventBusKey<SearchScope> = Symbol('open-list-search')
