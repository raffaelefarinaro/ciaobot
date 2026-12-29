// Context-window occupancy for the Chat details meter. No Vue imports.

/** Read raw messages so collapsed Activity cannot hide a provider report. */
export interface ContextUsageItem {
  role: string
  origin?: string | null
  timestamp?: string
  usage?: Record<string, unknown> | null
  contextReport?: Record<string, unknown>
  effective_model?: string
}

/**
 * The newest occupancy the live stream reported for a chat, newer than any
 * reply it rode on when the turn left no reply (a compaction). `usage` is
 * null after a compaction that has not reported the new figure yet.
 */
export interface LiveContextReport {
  usage: Record<string, unknown> | null
  at: string
}

export interface ContextUsage {
  previous?: boolean
  /** Percent of the window in use, or null when it is unknown. */
  pct: number | null
  /** A compaction is newer than the last reported usage. */
  compacted: boolean
  /** Tokens in use and the window's size, when the provider reported both. */
  used: number | null
  size: number | null
}

const COMPACTED_PREFIX = /^compacted context\b/i

/** True for the stream's status that a compaction finished. */
export function isCompactedStatus(message: string): boolean {
  return COMPACTED_PREFIX.test(message)
}

/**
 * A stamp for a live report that is newer than every message already held,
 * whatever the browser clock says: replies carry the server's clock, so a
 * browser running behind would otherwise date a compaction before the reply
 * it supersedes and bring back the stale figure.
 */
export function stampAfter(messages: readonly { timestamp?: string }[], now: number = Date.now()): string {
  let newest = Number.NEGATIVE_INFINITY
  for (const m of messages) {
    const t = Date.parse(m.timestamp ?? '')
    if (t > newest) newest = t
  }
  return new Date(Math.max(now, newest + 1)).toISOString()
}

const NONE: ContextUsage = { pct: null, compacted: false, used: null, size: null }

function tokenCount(value: unknown): number | null {
  const n = Number(value)
  return /^\d+$/.test(String(value)) && Number.isSafeInteger(n) ? n : null
}

/**
 * One usage report read as occupancy. Providers report the percentage as text
 * ("13.2%"), so parseFloat, not Number. Null when it carries none.
 */
export function fromUsage(usage: Record<string, unknown>): ContextUsage | null {
  const used = tokenCount(usage.context_used ?? usage.contextUsed)
  const size = tokenCount(usage.context_size ?? usage.contextSize) || null
  // ACP preserves over-limit counts. Check before rounding: even 100.0%
  // can come from a report that exceeds the window.
  if (used != null && size != null && used > size) return null
  const raw = String(usage.context_pct ?? usage.contextPct ?? '').trim()
  let pct = /^\d+(\.\d+)?%?$/.test(raw) ? parseFloat(raw) : NaN
  if (!Number.isFinite(pct) || pct > 100) {
    if (used == null || size == null) return null
    pct = Math.round(1000 * used / size) / 10
  }
  return { pct, compacted: false, used, size }
}

function itemTime(item: ContextUsageItem): number {
  return Date.parse(item.timestamp ?? '')
}

/**
 * The context occupancy as of the newest item, or of the live report when it
 * is newer. A compaction newer than the last usage report makes that report
 * stale, so the figure is hidden until the provider reports a new one.
 */
export function latestContextUsage(
  items: readonly ContextUsageItem[],
  live: LiveContextReport | null = null,
): ContextUsage {
  const liveAt = live ? Date.parse(live.at) : Number.NaN
  let previous = false
  let model: string | undefined
  const reading = (report: ContextUsage) => previous ? { ...report, previous: true } : report
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (live && itemTime(item) < liveAt) break
    if (item.role === 'system' && item.origin === 'compaction') {
      const fresh = item.usage && fromUsage(item.usage)
      return fresh ? reading(fresh) : { ...NONE, compacted: true }
    }
    if (item.role !== 'assistant') continue
    const current = item.effective_model
    if (model && current && model !== current) return NONE
    model ||= current
    const usage = item.contextReport ?? item.usage
    const report = usage && fromUsage(usage)
    if (report) return reading(report)
    // A window size without occupancy is all ACP retains after compaction.
    if (usage?.context_size || usage?.contextSize) {
      // Size alone does not prove a compaction. Look for a confirmed
      // boundary, without borrowing an earlier reading.
      for (let j = i - 1; j >= 0; j--) {
        if (items[j].origin === 'compaction') return { ...NONE, compacted: true }
        if (items[j].role === 'assistant' && items[j].usage) break
      }
      return { ...NONE, compacted: live?.usage === null }
    }
    previous = true
  }
  if (!live) return NONE
  const report = live.usage ? fromUsage(live.usage) : null
  return report ? reading(report) : { ...NONE, compacted: live.usage === null }
}
