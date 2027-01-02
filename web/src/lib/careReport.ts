import { formatLocale, t } from '../i18n'

/**
 * Workspace care, as Home and Memory → Workspace care show it.
 *
 * The data is `GET /api/care-report`: the engine's read-only parse of the
 * workspace's `Workspace/Care-Report.md`, the checklist the daily care run
 * writes, plus whether the care schedule is running now. Everything here is a
 * pure function of that payload and the clock, so every state has one wording.
 */

export type CareStepState = 'done' | 'blocked' | 'open'
/** What a needs-you item's button does, read from its explicit path, never from its words. */
export type CareNeedAction = 'proposal' | 'unsure' | 'optimize' | 'report' | 'file' | 'none'
/**
 * The chat a needs-you item offers: `decide` pins the real note it names and
 * asks what to do, `fix` (no note to pin) opens a chat about the item, and
 * `none` is for an item whose own page resolves it.
 */
export type CareNeedChat = 'decide' | 'fix' | 'none'

interface CareDiscussion {
  care_key?: string
  chat_id?: string
}

export interface CareStep extends CareDiscussion {
  id: string
  state: CareStepState
  what: string
  evidence: string
  verify: string
  /** Absolute path of the step's procedure file, '' for an id the run does not know. */
  step_file: string
}

export interface CareNeed extends CareDiscussion {
  title: string
  detail: string
  /** The file to open, vault-relative (`AGENTS.md` is the workspace guide); '' when there is none. */
  path: string
  /** The same file as the file viewer opens it (workspace-relative); '' for the guide or no path. */
  open_path: string
  /** The heading of Care-Report.md that holds the item's details (`Hygiene`); '' when it names none. */
  section: string
  /** A proposal item's file status read now (draft, ready, applied, rejected), else ''. */
  proposal_status: string
}

export interface CareReport {
  /** `missing`: no report yet, care has never run in this workspace. */
  status: 'ok' | 'missing' | 'too_large' | 'unreadable'
  modified_at: string
  updated: string
  weekly_done: string
  /** Weekly steps still blocked, and for how many runs in a row (the run drops one at 3). */
  weekly_retry: { id: string; runs: number }[]
  interrupted_ids: string[]
  nothing_due: boolean
  malformed: boolean
  steps: CareStep[]
  needs_you: CareNeed[]
  /** The run's informational bullets (`## Notes`): nothing to act on. */
  notes: string[]
  /** Fixed follow-ups for linked shared brains, as totals: nothing was changed. */
  shared_suggestions?: { text: string; count: number }[]
  counts: { total: number; done: number; blocked: number; open: number }
  workspace: string
  report_path: string
  unsure_path: string
  schedule: { id: string; enabled: boolean; last_status: string; last_run_at: string; last_run_chat_id?: string } | null
  running: { since: string; step: string; index: number; total: number } | null
}

export type CareState = 'running' | 'complete' | 'needs_you' | 'blocked' | 'interrupted' | 'failed' | 'never' | 'unreadable'
export type CareGlyphKind = 'done' | 'blocked' | 'open' | 'running'

/**
 * The items still waiting on the person. A proposal approved and applied, or
 * rejected, since the run wrote the report no longer needs them: the next run
 * rewrites the report, and until then its file's status says so.
 */
export function openNeeds(report: CareReport): CareNeed[] {
  return report.needs_you.filter(item => item.proposal_status !== 'applied' && item.proposal_status !== 'rejected')
}

/**
 * Whether the report on disk was written by the running or failed attempt. The run
 * replaces Care-Report.md in its first step, so until the file's modified time
 * reaches the attempt's start the file is the previous run's. With no running
 * or failed attempt, the report is current. If either time is unreadable,
 * not this run's. A write at the very instant of the start counts as this run's;
 * one even a moment earlier does not.
 */
export function careReportIsFromThisRun(report: CareReport): boolean {
  const attempt = report.running?.since ?? (report.schedule?.last_status === 'error' ? report.schedule.last_run_at : null)
  if (attempt === null) return true
  const since = parse(attempt)
  const written = parse(report.modified_at)
  return since !== null && written !== null && written.getTime() >= since.getTime()
}

/** The report on disk is still the previous attempt's. */
export function careReportIsStale(report: CareReport): boolean {
  return !careReportIsFromThisRun(report)
}

/** One state, in priority order: a live run, then what the file says. */
export function careState(report: CareReport): CareState {
  if (report.running) return 'running'
  if (report.schedule?.last_status === 'error') return 'failed'
  if (report.status === 'missing') return 'never'
  if (report.status !== 'ok' || report.malformed) return 'unreadable'
  if (report.counts.open > 0) return 'interrupted'
  if (report.counts.blocked > 0) return 'blocked'
  if (openNeeds(report).length > 0) return 'needs_you'
  return 'complete'
}

export function careGlyph(state: CareState): CareGlyphKind {
  switch (state) {
    case 'running': return 'running'
    case 'complete':
    case 'needs_you': return 'done'
    case 'never': return 'open'
    default: return 'blocked'
  }
}

export const STEP_NAMES: Record<string, string> = {
  unsure: 'Unsure',
  drain: 'Legacy queues',
  'second-look': 'Second look',
  'closed-tasks': 'Closed tasks',
  regions: 'Memory regions',
  learnings: 'Learnings',
  stale: 'Stale notes',
  projects: 'Project notes',
  hygiene: 'Hygiene',
  'guide-review': 'Guide review',
  rules: 'Decision rules',
}

/** A step's display name; an id the app does not know reads as itself. */
export function stepName(id: string): string {
  if (Object.hasOwn(STEP_NAMES, id)) return t(STEP_NAMES[id])
  const words = id.replace(/[-_]+/g, ' ').trim()
  return words ? words[0].toUpperCase() + words.slice(1) : id
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

function clock(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function parse(iso: string): Date | null {
  if (!iso) return null
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? null : d
}

/** "today 07:12", "yesterday 23:40" or "Nov 24", in the browser's time zone. */
export function whenWords(iso: string, now: Date = new Date()): string {
  const d = parse(iso)
  if (!d) return ''
  if (sameDay(d, now)) return `${t('today')} ${clock(d)}`
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (sameDay(d, yesterday)) return `${t('yesterday')} ${clock(d)}`
  return d.toLocaleDateString(formatLocale.value, { month: 'short', day: 'numeric' })
}

/** "Nov 27, 00:01" for the report page's summary line. */
export function stampWords(iso: string): string {
  const d = parse(iso)
  if (!d) return ''
  return `${d.toLocaleDateString(formatLocale.value, { month: 'short', day: 'numeric' })}, ${clock(d)}`
}

/** "Nov 24" from a report's `YYYY-MM-DD`. */
export function dayWords(day: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day)
  if (!m) return ''
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).toLocaleDateString(formatLocale.value, { month: 'short', day: 'numeric' })
}

export function closed(report: CareReport): number {
  return report.counts.done + report.counts.blocked
}

export function blockedIds(report: CareReport): string[] {
  return report.steps.filter(s => s.state === 'blocked').map(s => stepName(s.id))
}

/** The quiet At a glance detail line. */
export function careRailDetail(report: CareReport, now: Date = new Date()): string {
  const state = careState(report)
  const { total, done, blocked } = report.counts
  switch (state) {
    case 'running': {
      const r = report.running!
      if (r.index <= 0) return t('Running now')
      const step = t('step {index} of {total}').replace('{index}', String(r.index)).replace('{total}', String(r.total))
      return `${t('Running now')} · ${step}: ${stepName(r.step)}`
    }
    case 'never':
      if (!report.schedule) return t('Care is not set up for this workspace.')
      return report.schedule.enabled
        ? t('Not run yet. It runs every day.')
        : t('Not run yet. It is paused in Automations.')
    case 'unreadable':
      return report.status === 'too_large' ? t('The report is too large to read.') : t('The report could not be read.')
    case 'failed':
      return careReportIsStale(report) ? t('The attempt did not write a new report.') : t('The attempt did not finish.')
    case 'interrupted':
      return `${t('Interrupted')} · ${careSteps(closed(report), total)}`
    case 'blocked':
      return `${careSteps(done, total)} · ${t('{n} blocked').replace('{n}', String(blocked))}`
    case 'needs_you': {
      // Only the items still open: a rejected or applied proposal no longer counts.
      const n = openNeeds(report).length
      return n === 1 ? t('1 thing needs you') : t('{n} things need you').replace('{n}', String(n))
    }
    default: {
      const when = whenWords(report.modified_at, now)
      const lead = when ? `${t('Done')} ${when}` : t('Done')
      if (!total) return `${lead} · ${t('nothing was due')}`
      const steps = `${lead} · ${total === 1 ? t('{done} of 1 step').replace('{done}', String(done)) : careSteps(done, total)}`
      // Only the stale step's standard evidence reports the batch size. Its
      // later "re-checked in full" count is a different, often smaller number.
      const review = report.steps.find(s => s.id === 'stale' && s.state === 'done')
      const match = review?.evidence.match(/^(?:done:\s*)?checked (\d+) notes?\b/i)
      if (!match) return steps
      const reviewed = Number(match[1])
      return `${steps} · ${reviewed === 1 ? t('1 note reviewed') : t('{n} notes reviewed').replace('{n}', String(reviewed))}`
    }
  }
}

function careSteps(done: number, total: number): string {
  return t('{done} of {total} steps').replace('{done}', String(done)).replace('{total}', String(total))
}

/** The At a glance line's title: the Needs you row's own words when care needs the owner, else the feature's name. */
export function careRailTitle(report: CareReport, now: Date = new Date()): string {
  if (report.running) return t('Care is running')
  return careNeedsYouRow(report, now)?.title ?? t('Workspace care')
}

/** How the docked line wears a run that needs the owner (null: it stays quiet). */
export function careRailTone(report: CareReport): CareRow['tone'] | null {
  return careNeedsYouRow(report)?.tone ?? null
}

/** The At a glance line's spoken name: what it shows, then where it goes. */
export function careRailLabel(report: CareReport, now: Date = new Date()): string {
  return `${careRailTitle(report, now)}. ${careRailDetail(report, now)}. ${t('Open the care report.')}`
}

export interface CareRow {
  title: string
  line: string
  tone: 'attention' | 'error'
}

const YEAR_MS = 365 * 24 * 60 * 60 * 1000

/** "today", "yesterday", "on Nov 24", or "on Nov 24, 2025" past a year: the day a cut-off run last wrote its report. */
function dayPhrase(iso: string, now: Date): string {
  const d = parse(iso)
  if (!d) return ''
  if (sameDay(d, now)) return t('today')
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (sameDay(d, yesterday)) return t('yesterday')
  const withYear = now.getTime() - d.getTime() > YEAR_MS
  return t('on {date}').replace('{date}', d.toLocaleDateString(formatLocale.value, withYear ? { month: 'short', day: 'numeric', year: 'numeric' } : { month: 'short', day: 'numeric' }))
}

/** What happens next after a cut-off run: only a schedule that is on runs again. */
function nextRunWords(report: CareReport): string {
  if (!report.schedule) return ''
  return ' ' + (report.schedule.enabled ? t('The next run starts fresh.') : t('Care is paused in Automations.'))
}

/** The Home "Needs you" row, or null: running, done, never run and unreadable raise none. */
export function careNeedsYouRow(report: CareReport, now: Date = new Date()): CareRow | null {
  const state = careState(report)
  const { total, done } = report.counts
  if (state === 'failed') {
    return { title: t('Latest care attempt failed'), line: careRailDetail(report, now), tone: 'error' }
  }
  if (state === 'needs_you') {
    const n = openNeeds(report).length
    const line = n === 1 ? t('1 thing to look at in Workspace care.') : t('{n} things to look at in Workspace care.').replace('{n}', String(n))
    return { title: t('Care needs you'), line, tone: 'attention' }
  }
  if (state === 'blocked') {
    return {
      title: t('Care did not finish'),
      line: `${t('{done} of {total} steps done. Blocked:').replace('{done}', String(done)).replace('{total}', String(total))} ${blockedIds(report).join(', ')}.`,
      tone: 'error',
    }
  }
  if (state === 'interrupted') {
    return {
      title: [t('Care was cut off'), dayPhrase(report.modified_at, now)].filter(Boolean).join(' '),
      line: t('Stopped after {done} of {total} steps.').replace('{done}', String(closed(report))).replace('{total}', String(total)) + nextRunWords(report),
      tone: 'attention',
    }
  }
  return null
}

const PROPOSAL_PATH = /^Workspace\/Proposals\/[a-z0-9]+(?:-[a-z0-9]+)*\.md$/

/** Whether a needs-you path is a proposal file. */
export function isProposalPath(path: string): boolean {
  return PROPOSAL_PATH.test(path)
}

export function isWorkspaceBoundProposal(path: unknown, workspace: unknown): boolean {
  return typeof path === 'string' && isProposalPath(path) && workspace !== undefined
}

export function isMemoryQueueRoute(route: { name: unknown; params: { section?: unknown } }): boolean {
  return route.name === 'memory' && route.params.section === 'queue'
}

export function proposalScopeBlocked(path: unknown, workspace: unknown, active: string, ready: boolean): boolean {
  return isWorkspaceBoundProposal(path, workspace) && (!ready || workspace !== active)
}

/** What an item's own destination is, from its path alone. */
export function needAction(item: CareNeed): CareNeedAction {
  if (!item.path) return 'none'
  // The workspace guide's item is its bounded regions filling up: the trim chat.
  if (item.path === 'AGENTS.md') return 'optimize'
  if (isProposalPath(item.path)) return 'proposal'
  if (!item.open_path) return 'none'
  if (item.path === 'Workspace/Unsure.md') return 'unsure'
  if (item.path === 'Workspace/Care-Report.md') return 'report'
  return 'file'
}

/** A fenced block that the text inside cannot close: one backtick more than its longest run. */
export function fenceData(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map(run => run.length))
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}text\n${text}\n${fence}`
}
