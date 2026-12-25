import { t } from '../i18n'
import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import { api } from '../lib/api'
import { needAction, type CareReport } from '../lib/careReport'
import { useTaskStore } from './tasks'
import { useProjectStore } from './projects'
import { useUnsureStore } from './unsure'

/** While a run is in progress the report is re-read this often, so the step moves. */
export const CARE_RUNNING_POLL_MS = 15_000

/**
 * The active workspace's Workspace care report (`GET /api/care-report`), shared
 * by Home's At a glance line and the Workspace care report page.
 *
 * Read-only apart from "Run care again", which is the care schedule's ordinary
 * run-now (`POST /api/schedule-run/<id>`): the run rebuilds its checklist from
 * the vault, so only what is still due is redone. The report is re-read when the
 * care schedule's own row changes (a dispatch, an outcome) and, while a run is in
 * progress and something on screen shows it, on a short poll.
 */
export const useCareReportStore = defineStore('careReport', () => {
  const tasks = useTaskStore()
  const unsure = useUnsureStore()
  const projects = useProjectStore()
  const report = ref<CareReport | null>(null)
  const workspace = ref('')
  const error = ref('')
  const starting = ref(false)
  // The report is historical. Its Unsure reminder is actionable only until
  // the same workspace's live Queue confirms nothing is waiting.
  const reviewReport = computed(() => {
    const current = report.value
    const list = unsure.list
    if (!current || !list || list.workspace !== current.workspace || unsure.error || list.counts?.waiting !== 0) return current
    return { ...current, needs_you: current.needs_you.filter(item => needAction(item) !== 'unsure') }
  })
  let seq = 0
  let users = 0
  let pollTimer: ReturnType<typeof setTimeout> | null = null

  function schedulePoll(): void {
    if (pollTimer !== null) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
    if (users > 0 && report.value?.running) {
      pollTimer = setTimeout(() => { void refresh() }, CARE_RUNNING_POLL_MS)
    }
  }

  async function load(ws: string): Promise<void> {
    const mine = ++seq
    try {
      const body = await api.get<CareReport>(`/api/care-report?workspace=${encodeURIComponent(ws)}`)
      if (mine !== seq || ws !== workspace.value) return
      report.value = body
      error.value = ''
    } catch (cause) {
      if (mine !== seq || ws !== workspace.value) return
      error.value = cause instanceof Error ? cause.message : String(cause)
    } finally {
      if (mine === seq && ws === workspace.value) {
        schedulePoll()
      }
    }
  }

  /** Show `ws`'s report: a new workspace starts from nothing, the same one is kept. */
  function show(ws: string): void {
    if (!ws || ws === workspace.value) return
    workspace.value = ws
    report.value = null
    error.value = ''
    void load(ws)
  }

  async function refresh(): Promise<void> {
    if (workspace.value) await load(workspace.value)
  }

  // Archiving is optimistic. Read again on confirmation too, since the first
  // read may still see the link. List changes cover deletion and moves.
  watch(() => projects.lastArchivedChatId, id => {
    if (!id || !report.value || !users) return
    void refresh()
    void unsure.refresh()
  })
  watch(() => {
    const general = projects.generalProject(workspace.value)
    if (!general) return ''
    return projects.chats
      .filter(chat => !chat.archived && chat.project_id === general.project_id)
      .map(chat => chat.chat_id).sort().join('|')
  }, () => { if (users && report.value) void refresh() })

  /** Something that shows the report is on screen; returns its release. */
  function attach(): () => void {
    users += 1
    if (users === 1) {
      document.addEventListener('visibilitychange', onVisibility)
      if (report.value || error.value) void refresh()
    }
    schedulePoll()
    let released = false
    return () => {
      if (released) return
      released = true
      users -= 1
      if (!users) document.removeEventListener('visibilitychange', onVisibility)
      schedulePoll()
    }
  }

  function onVisibility(): void {
    if (document.visibilityState === 'visible') void refresh()
  }

  // The engine announces a care recheck without advancing the daily row.
  // Keep observing status updates for ordinary scheduled runs too.
  watch(
    () => tasks.scheduleEventVersion,
    () => {
      if (!users || !report.value) return
      void refresh()
      if (unsure.workspace === workspace.value) void unsure.refresh()
    },
  )
  watch(
    () => {
      const id = report.value?.schedule?.id
      if (!id) return ''
      const row = tasks.schedules.find(s => s.schedule_id === id)
      return row ? `${row.last_status ?? ''}|${row.last_dispatched_at ?? ''}` : ''
    },
    (next, previous) => { if (previous && next !== previous) void refresh() },
  )

  /**
   * Run care now through the schedule's run-now path. A run already in progress
   * is not started twice: the answer says so and the state shows Running.
   */
  async function runAgain(): Promise<{ ok: boolean; message: string }> {
    const ws = workspace.value
    if (!ws || starting.value) return { ok: false, message: '' }
    starting.value = true
    try {
      await load(ws)
      const current = report.value
      if (!current?.schedule) return { ok: false, message: t('Workspace care is not set up for this workspace.') }
      if (current.running) return { ok: true, message: t('Care is already running.') }
      try {
        await tasks.runScheduleNow(current.schedule.id)
      } catch (cause) {
        return { ok: false, message: t('Care did not start: {error}').replace('{error}', () => cause instanceof Error ? cause.message : String(cause)) }
      }
      void tasks.fetchSchedules().catch(() => {})
      await load(ws)
      // "Started" is what the engine says, not what was asked: the dispatch
      // stamps the schedule running before it answers, so the re-read shows it.
      if (workspace.value === ws && report.value?.running) return { ok: true, message: t('Care started.') }
      return { ok: true, message: t('Care was asked to run but has not started yet.') }
    } finally {
      starting.value = false
    }
  }

  return { report, reviewReport, workspace, error, starting, show, refresh, attach, runAgain }
})
