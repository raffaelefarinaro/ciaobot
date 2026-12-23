import { defineStore } from 'pinia'
import { reactive } from 'vue'
import { normalizeToday, usagePayload, type UsageToday } from '../lib/usageToday'

const FRESH_MS = 2 * 60_000

interface Entry {
  day: string
  today: UsageToday | null
  loadedAt: number
  pending: boolean
}

export const useHomeTodayStatsStore = defineStore('homeTodayStats', () => {
  const entries = reactive(new Map<string, Entry>())

  async function load(workspace: string) {
    if (!workspace) return
    const now = new Date()
    const day = now.toDateString()
    let entry = entries.get(workspace)
    if (entry?.day !== day) {
      // A request spanning midnight can only update its detached entry.
      entry = reactive<Entry>({ day, today: null, loadedAt: 0, pending: false })
      entries.set(workspace, entry)
    }
    const age = now.getTime() - entry.loadedAt
    if (entry.pending || (entry.today && age >= 0 && age < FRESH_MS)) return

    entry.pending = true
    try {
      const today = normalizeToday(await usagePayload(workspace, 30))
      if (new Date().toDateString() !== day) return
      if (Object.values(today).some(value => value !== null)) {
        entry.today = today
        entry.loadedAt = Date.now()
      }
    } catch {
      // A failed refresh keeps the last good counts and their original age.
    } finally {
      entry.pending = false
    }
  }

  return { entries, load }
})
