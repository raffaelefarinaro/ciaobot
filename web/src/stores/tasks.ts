import { t } from '../i18n'
import { defineStore } from 'pinia'
import { computed, onScopeDispose, ref, watch } from 'vue'
import { api } from '../lib/api'
import { sectionsFromModelsResponse } from '../lib/modelSections'
import { withoutProviderCatalogs } from '../lib/modelCatalogs'
import { useProjectStore } from './projects'
import type {
  RuntimeProvider,
  Schedule,
  StatusResponse,
  ModelsResponse,
  ScheduleArchivePolicy,
} from '../lib/types'

export interface ScheduleCreateInput {
  title?: string
  description?: string
  prompt: string
  frequency: string
  time?: string
  timezone?: string
  daysOfWeek?: string[]
  dayOfMonth?: number | null
  runAtDate?: string | null
  intervalMinutes?: number
  webChatId?: string | null
  webProjectId?: string | null
  artifactId?: string
  chatId?: number
  threadId?: number | null
  model?: string
  provider?: RuntimeProvider
  archivePolicy?: ScheduleArchivePolicy
  command?: string
}

/**
 * Fields accepted by `PATCH /api/schedules/{id}`.
 *
 * Was an inline parameter type that omitted `title` and `description`, so both
 * edit forms sent them through an `as any` cast. They are real Schedule fields.
 */
export interface ScheduleUpdate {
  // The `revision` the edit was made from; filled in from the cached row.
  revision?: string
  time?: string
  prompt?: string
  timezone?: string
  days_of_week?: string[] | null
  chat_id?: number
  thread_id?: number | null
  frequency?: string
  interval_minutes?: number
  day_of_month?: number | null
  run_at_date?: string | null
  web_chat_id?: string | null
  web_project_id?: string | null
  artifact_id?: string
  workspace?: string
  model?: string
  provider?: RuntimeProvider | ''
  enabled?: boolean
  archive_policy?: ScheduleArchivePolicy
  title?: string
  description?: string
  // Optional shell command run before the prompt; "" clears it.
  command?: string
}

export type ModelFetchResult =
  | { status: 'success'; workspace: string; generation: number }
  | { status: 'error'; workspace: string; generation: number; error: string }
  | { status: 'superseded'; workspace: string; generation: number | null }

export const useTaskStore = defineStore('tasks', () => {
  const schedules = ref<Schedule[]>([])
  const status = ref<StatusResponse | null>(null)
  const models = ref<ModelsResponse | null>(null)
  const modelLoading = ref(false)
  const modelError = ref('')
  const modelResult = ref<'success' | 'error' | null>(null)
  const modelStale = ref(false)
  const uncertainModelProviders = ref<string[]>([])
  const modelCatalogUncertain = computed(() => uncertainModelProviders.value.length > 0)
  const modelEmpty = computed(() => !!models.value && !sectionsFromModelsResponse(models.value).some(section => section.models.length))
  const modelGeneration = ref(0)
  onScopeDispose(() => { modelGeneration.value++ })
  const modelTransition = ref(0)
  function markModelCatalogUncertain(provider: string): void {
    if (uncertainModelProviders.value.includes(provider)) return
    uncertainModelProviders.value = [...uncertainModelProviders.value, provider]
    modelGeneration.value++
    if (models.value) models.value = withoutProviderCatalogs(models.value, [provider])
    modelLoading.value = false
    modelError.value = t('Model availability is uncertain for {providers}. Verify provider status before refreshing.').replace('{providers}', () => provider)
    modelResult.value = 'error'
    modelStale.value = false
  }
  function clearModelCatalogUncertainty(provider: string): void {
    if (!uncertainModelProviders.value.includes(provider)) return
    uncertainModelProviders.value = uncertainModelProviders.value.filter(item => item !== provider)
    if (!modelCatalogUncertain.value) {
      modelError.value = ''
      modelResult.value = null
    }
  }
  const projects = useProjectStore()
  const modelWorkspaceEligible = computed(() =>
    projects.workspaceRegistryStatus === 'ready'
    && !!projects.activeWorkspace
    && projects.workspaces.some(workspace => workspace.name === projects.activeWorkspace),
  )
  watch(
    () => [projects.activeWorkspace, projects.workspaceRegistryStatus, projects.workspaces.map(w => w.name).join('\0')],
    () => {
      modelGeneration.value++
      models.value = null
      modelLoading.value = false
      modelError.value = ''
      modelResult.value = null
      modelStale.value = false
      modelTransition.value++
    },
    { flush: 'sync' },
  )
  const loading = ref(false)
  const scheduleLoading = ref(false)
  const scheduleLoadError = ref('')
  const schedulesLoaded = ref(false)
  // Bumped only for an engine announcement, not an ordinary list read.
  const scheduleEventVersion = ref(0)
  let scheduleRequestId = 0
  let scheduleUpdateVersion = 0
  let activeScheduleRead: { promise: Promise<void>; supersede: () => void } | null = null
  const scheduleUpdateOwners = new Map<string, symbol>()
  const updatingSchedules = ref<Set<string>>(new Set())
  // Keep the latest server snapshot during the Undo window, even through refreshes.
  const pendingScheduleDeletes = ref(new Set<string>())

  function reserveScheduleUpdate(id: string): symbol | null {
    if (scheduleUpdateOwners.has(id)) return null
    const owner = Symbol(id)
    scheduleUpdateOwners.set(id, owner)
    updatingSchedules.value = new Set(scheduleUpdateOwners.keys())
    return owner
  }

  function releaseScheduleUpdate(id: string, owner: symbol): void {
    if (scheduleUpdateOwners.get(id) !== owner) return
    scheduleUpdateOwners.delete(id)
    updatingSchedules.value = new Set(scheduleUpdateOwners.keys())
  }

  // Automations of any cadence bound to one existing chat. Kept as one shared
  // lookup because every list that shows a chat must agree about both the
  // count and whether any of them is live.
  const schedulesByChat = computed(() => {
    const byChat = new Map<string, { count: number; running: boolean }>()
    for (const s of schedules.value) {
      if (!s.web_chat_id) continue
      const previous = byChat.get(s.web_chat_id)
      byChat.set(s.web_chat_id, {
        count: (previous?.count || 0) + 1,
        running: Boolean(previous?.running || s.enabled),
      })
    }
    return byChat
  })

  function fetchSchedules(): Promise<void> {
    const requestId = ++scheduleRequestId
    const previous = activeScheduleRead
    let supersede!: () => void
    const superseded = new Promise<void>(resolve => { supersede = resolve })
    scheduleLoading.value = true
    scheduleLoadError.value = ''
    const promise = (async () => {
      try {
        while (true) {
          const version = scheduleUpdateVersion
          const result = await Promise.race([
            api.get<Schedule[]>('/api/schedules').then(
              value => ({ kind: 'success' as const, value }),
              error => ({ kind: 'error' as const, error }),
            ),
            superseded.then(() => ({ kind: 'superseded' as const })),
          ])
          if (requestId !== scheduleRequestId) return await activeScheduleRead!.promise
          if (result.kind === 'superseded') return
          if (result.kind === 'error') throw result.error
          if (version !== scheduleUpdateVersion) continue
          schedules.value = result.value
          schedulesLoaded.value = true
          return
        }
      } catch (error: unknown) {
        if (requestId !== scheduleRequestId) return await activeScheduleRead!.promise
        scheduleLoadError.value = error instanceof Error
          ? error.message
          : t('Could not load automations.')
        throw error
      } finally {
        if (requestId === scheduleRequestId) scheduleLoading.value = false
      }
    })()
    activeScheduleRead = { promise, supersede }
    previous?.supersede()
    return promise
  }

  async function fetchStatus() {
    status.value = await api.get<StatusResponse>('/api/status')
  }

  async function fetchModels(
    workspace = projects.activeWorkspace,
    options: { refresh?: boolean } = {},
  ): Promise<ModelFetchResult> {
    if (!modelWorkspaceEligible.value || workspace !== projects.activeWorkspace) {
      return { status: 'superseded', workspace, generation: null }
    }
    const generation = ++modelGeneration.value
    const uncertainAtStart = uncertainModelProviders.value
    const current = () => generation === modelGeneration.value
      && modelWorkspaceEligible.value && workspace === projects.activeWorkspace
    modelLoading.value = true
    if (!modelCatalogUncertain.value) modelError.value = ''
    modelResult.value = null
    modelStale.value = models.value !== null
    try {
      const query = new URLSearchParams({ workspace })
      if (options.refresh) query.set('refresh', '1')
      const response = await api.get<ModelsResponse>(`/api/models?${query}`)
      if (!current()) return { status: 'superseded', workspace, generation }
      models.value = withoutProviderCatalogs(response, [...new Set([...uncertainAtStart, ...uncertainModelProviders.value])])
      modelResult.value = 'success'
      modelStale.value = false
      if (modelCatalogUncertain.value) {
        modelError.value = t('Model availability is uncertain for {providers}. Verify provider status before refreshing.').replace('{providers}', () => uncertainModelProviders.value.join(', '))
      }
      return { status: 'success', workspace, generation }
    } catch {
      if (!current()) return { status: 'superseded', workspace, generation }
      modelError.value = modelCatalogUncertain.value
        ? t('Model availability is uncertain for {providers}. Verify provider status before refreshing.').replace('{providers}', () => uncertainModelProviders.value.join(', '))
        : t('Could not load models.')
      modelResult.value = 'error'
      return { status: 'error', workspace, generation, error: modelError.value }
    } finally {
      if (current()) modelLoading.value = false
    }
  }

  async function fetchAll() {
    loading.value = true
    try {
      await Promise.all([fetchSchedules(), fetchStatus(), fetchModels()])
    } finally {
      loading.value = false
    }
  }

  async function updateStatus(updates: { model?: string; mode?: string }) {
    status.value = await api.patch<StatusResponse>('/api/status', updates)
  }

  /**
   * Fields accepted by `POST /api/schedules`.
   *
   * Was a fourteen-argument positional signature; adding `interval_minutes` to
   * it would have meant threading another `undefined` through the middle of
   * every call. One object, named at the call site instead.
   */
  function scheduleCreateBody(input: ScheduleCreateInput) {
    const body: Record<string, unknown> = {
      time: input.time || '',
      prompt: input.prompt,
      timezone: input.timezone,
      days_of_week: input.daysOfWeek,
      frequency: input.frequency,
      day_of_month: input.dayOfMonth,
    }
    if (input.title) body.title = input.title
    if (input.description) body.description = input.description
    if (input.frequency === 'interval') body.interval_minutes = input.intervalMinutes
    if (input.archivePolicy) body.archive_policy = input.archivePolicy
    if (input.command) body.command = input.command
    if (input.runAtDate) body.run_at_date = input.runAtDate
    if (input.model) body.model = input.model
    if (input.provider) body.provider = input.provider
    if (input.artifactId) {
      body.artifact_id = input.artifactId
      body.workspace = projects.activeWorkspace
    } else if (input.webProjectId) {
      body.web_project_id = input.webProjectId
      body.chat_id = 0
    } else if (input.webChatId) {
      body.web_chat_id = input.webChatId
      body.chat_id = 0
    } else {
      if (input.chatId !== undefined) body.chat_id = input.chatId
      if (input.threadId !== undefined) body.thread_id = input.threadId
    }
    return body
  }

  async function createSchedule(input: ScheduleCreateInput) {
    // The web form's untitled automation gets a generated title (see PWA_API.md).
    const s = await api.post<Schedule>('/api/schedules', { ...scheduleCreateBody(input), auto_title: true })
    schedules.value.push(s)
    return s
  }

  async function createScheduleDraft(draftId: string, input: ScheduleCreateInput & { workspace: string; approveCommand?: boolean }) {
    const receipt = await api.post<{ schedule: Schedule; href: string }>(
      `/api/schedule-drafts/${encodeURIComponent(draftId)}/create`,
      { ...scheduleCreateBody(input), workspace: input.workspace, approve_command: input.approveCommand },
    )
    if (!schedules.value.some(s => s.schedule_id === receipt.schedule.schedule_id)) schedules.value.push(receipt.schedule)
    return receipt
  }

  async function runScheduleNow(
    scheduleId: string,
  ): Promise<{ schedule_id: string; chat_id?: string; status?: string }> {
    const row = schedules.value.find(s => s.schedule_id === scheduleId)
    const guard = row?.last_status === 'error' && row.revision
      ? `?${new URLSearchParams({ failed_dispatch: row.last_dispatch_id ?? '', revision: row.revision })}`
      : ''
    return await api.post<{ schedule_id: string; chat_id?: string; status?: string }>(
      `/api/schedule-run/${scheduleId}${guard}`,
    )
  }

  async function updateSchedule(scheduleId: string, updates: ScheduleUpdate, reservation?: symbol) {
    const owner = reservation ?? reserveScheduleUpdate(scheduleId)
    if (!owner || scheduleUpdateOwners.get(scheduleId) !== owner) throw new Error(t('This automation is already being updated.'))
    try {
      const known = schedules.value.find(x => x.schedule_id === scheduleId)?.revision
      const body = known && updates.revision === undefined ? { ...updates, revision: known } : updates
      let s: Schedule
      try {
        s = await api.patch<Schedule>(`/api/schedules/${scheduleId}`, body)
      } catch (error) {
        await refetchOnScheduleConflict(error)
        throw error
      }
      scheduleUpdateVersion++
      const idx = schedules.value.findIndex(x => x.schedule_id === scheduleId)
      if (idx >= 0) schedules.value[idx] = s
      return s
    } finally {
      if (!reservation) releaseScheduleUpdate(scheduleId, owner)
    }
  }

  // A 409 on an update or delete means the row changed since it was read:
  // load the current rows so the screen shows what to review, and let the
  // caller surface the error.
  async function refetchOnScheduleConflict(error: unknown) {
    if ((error as { status?: number } | null)?.status === 409) {
      await fetchSchedules().catch(() => undefined)
    }
  }

  async function deleteSchedule(scheduleId: string, revision?: string | null) {
    const known = revision === undefined
      ? schedules.value.find(x => x.schedule_id === scheduleId)?.revision
      : revision
    try {
      await api.del(`/api/schedules/${scheduleId}${known ? `?revision=${encodeURIComponent(known)}` : ''}`)
    } catch (error) {
      await refetchOnScheduleConflict(error)
      throw error
    }
    scheduleUpdateVersion++
    schedules.value = schedules.value.filter(s => s.schedule_id !== scheduleId)
  }

  return {
    schedules, schedulesByChat, status, models, loading, modelLoading, modelError, modelResult, modelStale, uncertainModelProviders, modelCatalogUncertain, modelEmpty, modelTransition, modelWorkspaceEligible, updatingSchedules,
    scheduleLoading, scheduleLoadError, schedulesLoaded, scheduleEventVersion, pendingScheduleDeletes,
    fetchSchedules, fetchStatus, fetchModels, fetchAll,
    markModelCatalogUncertain, clearModelCatalogUncertainty,
    createSchedule, createScheduleDraft, runScheduleNow, updateSchedule, reserveScheduleUpdate, releaseScheduleUpdate, deleteSchedule, updateStatus,
  }
})
