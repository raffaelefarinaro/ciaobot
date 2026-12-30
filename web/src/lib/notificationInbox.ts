import { t } from '../i18n'

// The notification inbox projection: plain source snapshots in, stable rows,
// sections, a distinct-item count and a source-health summary out.
//
// Vue-free and store-free: every signal arrives as an argument, so the
// grouping, ordering and wording are testable without Pinia or a mount. The
// lib never calls a predicate and never reads the clock; callers pass booleans
// they computed from the projects store.
//
// Store contract (for the store that feeds this):
// - chat candidates come from `projects.notificationChats` filtered to the active
//   workspace's projects, plus the existing predicates named on ChatCandidate;
// - `activityAt` is `chat.last_activity_at`;
// - `quietHelper` is `isMemoryPassChat(chat, project)`. Memory passes never
//   reach the inbox, blocked or not: their lifecycle lives on Home's
//   memory-insight rows, not on a notification surface.
//
// `needsYou` outranks `unread`: a chat that is blocked on the owner is one row
// in "Needs you", with the unread flag as an indicator on it. It never also
// appears under "New replies", so the count is distinct rows, not signals.

export type NotificationSection = 'needsYou' | 'toReview' | 'newReplies'
export const SECTION_ORDER: readonly NotificationSection[] = ['needsYou', 'toReview', 'newReplies']
export const SECTION_TITLES: Record<NotificationSection, string> = {
  needsYou: 'Needs you',
  toReview: 'To review',
  newReplies: 'New replies',
}

export type SourceStatus = 'checking' | 'ready' | 'stale' | 'unavailable'
/** Sources the inbox requires. Later units append keys here; a key with no snapshot counts as 'checking'. */
export const INBOX_SOURCES = ['chats', 'operator', 'automations'] as const
export type NotificationSourceKey = typeof INBOX_SOURCES[number]
export const SOURCE_LABELS: Record<NotificationSourceKey, string> = {
  chats: 'Chats',
  operator: 'Settings',
  automations: 'Automations',
}

export interface SourceSnapshot {
  source: NotificationSourceKey
  status: SourceStatus
  lastSuccessAt: string // '' when never succeeded
}

export type NotificationKind =
  | 'chat-needs-you'
  | 'chat-unread'
  | 'operator-action'
  | 'missed-schedules'
  | 'automation-attention'
  | 'task-review'
export type NotificationDestination =
  | { kind: 'chat'; chatId: string }
  | { kind: 'schedule'; scheduleId: string }
  | { kind: 'settings'; tab: '' | 'providers' }
  | { kind: 'home-notice'; noticeKey: string }
  | { kind: 'task'; taskId: string }
/** Within a section, lower rank sorts first. Needs-you: input < blocking < failure. */
export type NotificationUrgency = 'input' | 'blocking' | 'failure' | 'review' | 'reply'

export interface NotificationRow {
  key: string
  kind: NotificationKind
  section: NotificationSection
  urgency: NotificationUrgency
  source: NotificationSourceKey
  title: string
  reason: string
  timestamp?: string
  destination: NotificationDestination
  unread: boolean
  freshness: 'fresh' | 'stale'
}

export interface ChatCandidate {
  chatId: string
  title: string
  archived: boolean
  quietHelper: boolean
  needsYou: boolean
  needsInput: boolean
  failed: boolean
  unread: boolean
  activityAt: string
  pendingQuestion: string
  snippet: string
  /** The schedule that produced this chat ('' or absent when none). */
  scheduleId?: string
  /**
   * Id of the awaiting-review task whose CURRENT attempt this unread-only chat
   * holds, else '' or absent. Adapter: set only when unread and not needsYou.
   */
  reviewTaskId?: string
}

export interface OperatorCandidate {
  id: string
  kind: string
  /** '' = installation-wide. */
  workspace: string
  title: string
  detail: string
  blocking: boolean
  /** OperatorAction.view_route, '' when none. */
  viewRoute: string
}

export interface ScheduleCandidate {
  scheduleId: string
  title: string
  prompt: string
  frequency: string
  enabled: boolean
  missed: boolean
  lastStatus: string
  /** Adapter: scheduleInWorkspace(...) && scheduleNeedsAttention(s). */
  needsAttention: boolean
}

/** A board task whose agent finished and waits for Approve (`taskSignals.inReview`). */
export interface TaskReviewCandidate {
  taskId: string
  title: string
}

export interface NotificationInboxInput {
  /** Workspace on screen; scopes row keys. '' keys as 'shared'. */
  workspace?: string
  chats: readonly ChatCandidate[]
  operators?: readonly OperatorCandidate[]
  schedules?: readonly ScheduleCandidate[]
  reviewTasks?: readonly TaskReviewCandidate[]
  sources: readonly SourceSnapshot[]
}

export interface NotificationSectionGroup {
  section: NotificationSection
  title: string
  rows: NotificationRow[]
}
export interface SourceReport extends SourceSnapshot {
  label: string
}

export interface NotificationInbox {
  sections: NotificationSectionGroup[]
  rows: NotificationRow[]
  count: number
  sources: SourceReport[]
  overall: SourceStatus
  allClear: boolean
}

const REASON_MAX = 160

/** Operator kinds that never reach the inbox. */
export const EXCLUDED_OPERATOR_KINDS: readonly string[] = ['github-star']
const MISSED_SCHEDULES_KIND = 'missed-schedules'

/** Mirrors HousekeepingStrip.scopedActions: installation-wide or the active workspace. */
export function operatorInScope(actionWorkspace: string, activeWorkspace: string): boolean {
  return !activeWorkspace || !actionWorkspace || actionWorkspace === activeWorkspace
}

/** Mirrors HomeReviewSummary.automationName. */
export function scheduleDisplayName(s: { title: string; prompt: string; scheduleId: string }): string {
  const title = (s.title || '').trim()
  if (title) return title
  const line = (s.prompt || '').trim().split('\n')[0].trim()
  if (line) return line.length > 60 ? `${line.slice(0, 57)}…` : line
  return s.scheduleId
}

function stripMarkdown(s: string): string {
  return s
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
    .replace(/^\s*(?:- |# )/gm, '')
}

const URGENCY_RANK: Record<NotificationUrgency, number> = {
  input: 0,
  blocking: 1,
  failure: 2,
  review: 3,
  reply: 4,
}

function plainText(s: string, max: number): string {
  const text = s.replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function chatRow(c: ChatCandidate, freshness: 'fresh' | 'stale'): NotificationRow | null {
  if (c.archived || c.quietHelper) return null
  const needsYou = c.needsYou || c.needsInput || c.failed
  if (!needsYou && !c.unread) return null

  let reason: string
  if (needsYou) {
    if (c.needsInput) reason = c.pendingQuestion || t('Waiting for your answer or approval')
    else if (c.failed) reason = t('The last turn failed')
    else reason = t('A delegated task is waiting for you')
  } else {
    reason = c.snippet || t('New reply')
  }

  const row: NotificationRow = {
    key: `chat:${c.chatId}`,
    kind: needsYou ? 'chat-needs-you' : 'chat-unread',
    section: needsYou ? 'needsYou' : 'newReplies',
    urgency: needsYou ? (c.needsInput ? 'input' : 'failure') : 'reply',
    source: 'chats',
    title: plainText(c.title, Number.MAX_SAFE_INTEGER) || t('Untitled chat'),
    reason: plainText(reason, REASON_MAX),
    destination: { kind: 'chat', chatId: c.chatId },
    unread: c.unread,
    freshness,
  }
  const ts = c.activityAt.trim()
  if (ts) row.timestamp = ts
  return row
}

/** Key of an operator-action Home notice. The strip and the inbox both build keys here. */
export function actionNoticeKey(workspace: string, id: string): string {
  return `action:${workspace || 'shared'}:${id}`
}

const HOME_NOTICE_KEY = /^action:([^:]+):(.+)$/

export function parseHomeNoticeKey(key: string): { workspace: string; id: string } | null {
  const m = HOME_NOTICE_KEY.exec(key)
  if (!m) return null
  return { workspace: m[1], id: m[2] }
}

function operatorDestination(o: OperatorCandidate): NotificationDestination {
  if (o.kind === 'package-update') return { kind: 'settings', tab: '' }
  if (o.kind === 'provider-update') return { kind: 'settings', tab: 'providers' }
  if (o.viewRoute === '/settings') return { kind: 'settings', tab: '' }
  if (o.viewRoute === '/settings/providers') return { kind: 'settings', tab: 'providers' }
  return { kind: 'home-notice', noticeKey: actionNoticeKey(o.workspace, o.id) }
}

function operatorRow(o: OperatorCandidate, freshness: 'fresh' | 'stale'): NotificationRow | null {
  if (EXCLUDED_OPERATOR_KINDS.includes(o.kind)) return null
  const key = `operator:${o.workspace || 'shared'}:${o.id}`
  if (o.kind === MISSED_SCHEDULES_KIND) {
    return {
      key,
      kind: 'missed-schedules',
      section: 'needsYou',
      urgency: 'failure',
      source: 'operator',
      title: plainText(t('All workspaces: {title}').replace('{title}', () => o.title), Number.MAX_SAFE_INTEGER),
      reason: t('All workspaces. Open Home to fire or dismiss them.'),
      destination: { kind: 'home-notice', noticeKey: actionNoticeKey(o.workspace, o.id) },
      unread: false,
      freshness,
    }
  }
  return {
    key,
    kind: 'operator-action',
    section: o.blocking ? 'needsYou' : 'toReview',
    urgency: o.blocking ? 'blocking' : 'review',
    source: 'operator',
    title: plainText(o.title, Number.MAX_SAFE_INTEGER),
    reason: plainText(stripMarkdown(o.detail), REASON_MAX),
    destination: operatorDestination(o),
    unread: false,
    freshness,
  }
}

/** The enabled one-time reminder Home already covers with the missed-schedules notice. */
function coveredByMissedAggregate(s: ScheduleCandidate): boolean {
  return s.frequency === 'once' && s.enabled && s.missed
    && s.lastStatus !== 'error' && s.lastStatus !== 'missing-chat'
}

function automationRow(s: ScheduleCandidate, freshness: 'fresh' | 'stale'): NotificationRow {
  const reason =
    s.lastStatus === 'missing-chat' ? t('Its chat was deleted, so it is turned off.')
    : s.lastStatus === 'error' ? t('The last run failed.')
    : t('It did not run when expected.')
  return {
    key: `schedule:${s.scheduleId}`,
    kind: 'automation-attention',
    section: 'needsYou',
    urgency: 'failure',
    source: 'automations',
    title: plainText(scheduleDisplayName(s), Number.MAX_SAFE_INTEGER),
    reason,
    destination: { kind: 'schedule', scheduleId: s.scheduleId },
    unread: false,
    freshness,
  }
}

function taskReviewRow(task: TaskReviewCandidate, ws: string, freshness: 'fresh' | 'stale'): NotificationRow {
  return {
    key: `task:${ws}:${task.taskId}`,
    kind: 'task-review',
    section: 'toReview',
    urgency: 'review',
    source: 'chats',
    title: plainText(task.title, Number.MAX_SAFE_INTEGER),
    reason: t('The agent says it is done. Approve or send it back.'),
    destination: { kind: 'task', taskId: task.taskId },
    unread: false,
    freshness,
  }
}

/** The failed chat of an incident, and its unread-result twin. A live question or a delegated wait is not one. */
function isIncidentTwin(c: ChatCandidate): boolean {
  return !c.needsInput && (c.failed || !c.needsYou)
}

function compareRows(section: NotificationSection): (a: NotificationRow, b: NotificationRow) => number {
  if (section === 'newReplies') {
    return (a, b) => {
      const at = a.timestamp ?? ''
      const bt = b.timestamp ?? ''
      if (at !== bt) {
        if (!at) return 1
        if (!bt) return -1
        return at < bt ? 1 : -1
      }
      return cmp(a.key, b.key)
    }
  }
  return (a, b) =>
    URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency] || cmp(a.title, b.title) || cmp(a.key, b.key)
}

function overallStatus(reports: readonly SourceReport[]): SourceStatus {
  for (const status of ['unavailable', 'checking', 'stale'] as const) {
    if (reports.some((r) => r.status === status)) return status
  }
  return 'ready'
}

export function projectNotificationInbox(input: NotificationInboxInput): NotificationInbox {
  const sources: SourceReport[] = INBOX_SOURCES.map((source) => {
    const snap = input.sources.find((s) => s.source === source)
    return {
      source,
      status: snap ? snap.status : 'checking',
      lastSuccessAt: snap ? snap.lastSuccessAt : '',
      label: SOURCE_LABELS[source],
    }
  })
  const overall = overallStatus(sources)
  const freshnessOf = (source: NotificationSourceKey): 'fresh' | 'stale' =>
    sources.find((s) => s.source === source)!.status === 'ready' ? 'fresh' : 'stale'

  // A duplicate key keeps the row in the earlier section, then the first seen.
  const byKey = new Map<string, NotificationRow>()
  const add = (row: NotificationRow | null) => {
    if (!row) return
    const prev = byKey.get(row.key)
    if (!prev || SECTION_ORDER.indexOf(row.section) < SECTION_ORDER.indexOf(prev.section)) {
      byKey.set(row.key, row)
    }
  }

  const operators = input.operators ?? []
  for (const o of operators) add(operatorRow(o, freshnessOf('operator')))

  const hasMissedAggregate = operators.some((o) => o.kind === MISSED_SCHEDULES_KIND)
  const incidentSchedules = new Set<string>()
  for (const s of input.schedules ?? []) {
    if (!s.needsAttention) continue
    if (hasMissedAggregate && coveredByMissedAggregate(s)) continue
    add(automationRow(s, freshnessOf('automations')))
    incidentSchedules.add(s.scheduleId)
  }

  const ws = input.workspace || 'shared'
  const reviewedTaskIds = new Set<string>()
  for (const t of input.reviewTasks ?? []) {
    add(taskReviewRow(t, ws, freshnessOf('chats')))
    reviewedTaskIds.add(t.taskId)
  }

  for (const c of input.chats) {
    // The unread result of a delegated task is the same item as its review row.
    // A live question, a failure or a delegated wait stays.
    if (c.reviewTaskId && reviewedTaskIds.has(c.reviewTaskId) && !c.needsYou && !c.needsInput && !c.failed) continue
    // The failed chat of an incident, and its unread-result twin, are the same
    // problem as the schedule row. A live question or a delegated wait stays.
    if (c.scheduleId && incidentSchedules.has(c.scheduleId) && isIncidentTwin(c)) continue
    add(chatRow(c, freshnessOf('chats')))
  }

  const all = [...byKey.values()]
  const sections: NotificationSectionGroup[] = SECTION_ORDER.map((section) => ({
    section,
    title: SECTION_TITLES[section],
    rows: all.filter((r) => r.section === section).sort(compareRows(section)),
  }))
  const rows = sections.flatMap((s) => s.rows)

  return {
    sections,
    rows,
    count: rows.length,
    sources,
    overall,
    allClear: rows.length === 0 && overall === 'ready',
  }
}

export function notificationPath(d: NotificationDestination): string {
  switch (d.kind) {
    case 'chat':
      return `/chat/${encodeURIComponent(d.chatId)}`
    case 'schedule':
      return `/schedules/${encodeURIComponent(d.scheduleId)}`
    case 'settings':
      return d.tab ? `/settings/${d.tab}` : '/settings'
    case 'home-notice':
      return `/?notice=${encodeURIComponent(d.noticeKey)}`
    case 'task':
      return `/tasks/${encodeURIComponent(d.taskId)}`
    default: {
      const unreachable: never = d
      return unreachable
    }
  }
}

export function notificationBadgeText(count: number): string {
  return count > 99 ? '99+' : String(count)
}

export function notificationAccessibleName(count: number, overall: SourceStatus): string {
  const base = count === 0 ? t('Notifications, none')
    : count === 1 ? t('Notifications, 1 item') : t('Notifications, {n} items').replace('{n}', String(count))
  return overall === 'ready' ? base : `${base}. ${t('Some sources could not be fully checked')}`
}
