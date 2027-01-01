import { defineStore } from 'pinia'
import { computed, onScopeDispose, ref, watch } from 'vue'
import { api } from '../lib/api'
import { useProjectStore } from './projects'

export interface OpenUsagePrefs {
  supported: boolean
  installed: boolean
  today: boolean
  home: boolean
  connected: boolean
  dismissed: boolean
  selected: string[] | null
}

interface Limit {
  remaining: number
  resets_at: string | null
}

export interface OpenUsageAccount {
  key: string
  provider: string
  label: string
  session: Limit | null
  weekly: Limit | null
  fetched_at: string
  stale: boolean
}

type Placement = 'home' | 'usage' | 'settings'
type PreferencesPatch = Partial<Omit<OpenUsagePrefs, 'supported' | 'installed' | 'selected'>> |
  { account: string; enabled: boolean }
const REFRESH_MS = 5 * 60_000

export const useOpenUsageStore = defineStore('openUsage', () => {
  const projects = useProjectStore()
  const prefs = ref<OpenUsagePrefs | null>(null)
  const accounts = ref<OpenUsageAccount[]>([])
  const visibleAccounts = computed(() => {
    const selected = prefs.value?.selected
    return accounts.value.filter(account => selected?.includes(account.key))
  })
  const loading = ref(false)
  const saving = ref(false)
  const error = ref(false)
  const prefsError = ref(false)
  const saveError = ref(false)
  let revision = 0
  let lastRead = -Infinity
  let pending: AbortController | undefined
  const consumers = new Set<{ placement: Placement; expanded: boolean }>()

  function cancel() {
    revision++
    if (loading.value) lastRead = -Infinity
    pending?.abort()
    pending = undefined
    loading.value = false
  }

  watch(() => projects.activeWorkspace, () => {
    cancel()
    prefs.value = null
    accounts.value = []
    lastRead = -Infinity
    error.value = prefsError.value = saveError.value = saving.value = false
  }, { flush: 'sync' })

  function url(limits = false) {
    return `/api/openusage${limits ? '/limits' : ''}?workspace=${encodeURIComponent(projects.activeWorkspace)}`
  }

  function wantsLimits() {
    const p = prefs.value
    if (!p?.supported || !p.installed || !p.connected) return false
    for (const view of consumers) {
      if (view.placement !== 'home' || (view.expanded && p.home)) return true
    }
    return false
  }

  async function readLimits(force: boolean) {
    if (!wantsLimits() || loading.value || saving.value || document.hidden) return
    if (!force && performance.now() - lastRead < REFRESH_MS) return
    const current = revision
    pending = new AbortController()
    loading.value = true
    error.value = false
    lastRead = performance.now()
    try {
      const data = await api.get<Pick<OpenUsagePrefs, 'selected'> & { accounts: OpenUsageAccount[] }>(
        url(true) + (force ? '&retry=1' : ''), pending.signal,
      )
      if (current !== revision || !prefs.value) return
      accounts.value = data.accounts
      prefs.value.selected = data.selected
    } catch {
      if (current === revision) error.value = true
    } finally {
      if (current === revision) {
        loading.value = false
        pending = undefined
      }
    }
  }

  async function refresh(force = false) {
    if (!projects.activeWorkspace || document.hidden || saving.value) return
    if (pending) {
      if (!force) return
      cancel()
    }
    const current = revision
    pending = new AbortController()
    try {
      const data = await api.get<OpenUsagePrefs>(url(), pending.signal)
      if (current !== revision) return
      if (!data) throw new Error('Missing OpenUsage preferences')
      prefs.value = data
      prefsError.value = false
      if (!data.connected || !data.installed) {
        accounts.value = []
        lastRead = -Infinity
        error.value = false
      }
    } catch {
      if (current === revision) prefsError.value = true
      return
    } finally {
      if (current === revision) pending = undefined
    }
    await readLimits(force)
  }

  async function save(patch: PreferencesPatch) {
    if (saving.value || !prefs.value) return false
    cancel()
    const current = revision
    saving.value = true
    saveError.value = false
    try {
      const data = await api.patch<OpenUsagePrefs>(url(), patch)
      if (current !== revision) return false
      prefs.value = data
      prefsError.value = false
    } catch {
      if (current === revision) saveError.value = true
      return false
    } finally {
      if (current === revision) {
        saving.value = false
        void readLimits(false)
      }
    }
    return true
  }

  function subscribe(placement: Placement, expanded: boolean) {
    const view = { placement, expanded }
    consumers.add(view)
    void refresh()
    return () => {
      consumers.delete(view)
      if (!saving.value && (!consumers.size || (loading.value && !wantsLimits()))) {
        cancel()
      }
    }
  }

  return {
    prefs, accounts, visibleAccounts, loading, saving, error, prefsError, saveError,
    subscribe, refresh, retry: () => refresh(true), save,
  }
})

export function useOpenUsage(placement: Placement, expanded: () => boolean = () => true) {
  const store = useOpenUsageStore()
  const projects = useProjectStore()
  watch([() => projects.activeWorkspace, expanded], ([, open], _, cleanup) => {
    cleanup(store.subscribe(placement, open))
  }, { immediate: true })
  const refresh = () => { void store.refresh() }
  const timer = window.setInterval(refresh, REFRESH_MS)
  document.addEventListener('visibilitychange', refresh)
  onScopeDispose(() => {
    window.clearInterval(timer)
    document.removeEventListener('visibilitychange', refresh)
  })
  return store
}
