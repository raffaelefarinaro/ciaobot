import { t } from '../i18n'
import { computed } from 'vue'
import { useRouter } from 'vue-router'
import { useProjectStore } from '../stores/projects'
import { automationOrder, cadenceBadge, scheduleTitle, slotNeverRan } from '../lib/scheduleList'
import { isOwnedLoop, loopCadenceLabel } from '../lib/loops'
import type { RailItem, RailMark } from '../lib/titleRail'
import type { Schedule } from '../lib/types'
import { takeRailArrival, useTitleRail, type TitleRail } from './useTitleRail'
import { useWorkspaceSchedules } from './useWorkspaceSchedules'

const KEY = 'schedule'

export const takeScheduleRailArrival = (): -1 | 1 | 0 => takeRailArrival(KEY)

/**
 * What the rail says about an automation's timing: its time or cadence, "paused"
 * when it will not run, and nothing for a manual one (its sidebar badge is a bare
 * dot, which means nothing read aloud). A paused one-off is paused too.
 */
export function scheduleRailWhen(s: Schedule): string {
  if (!s.enabled) return 'paused'
  if (s.frequency === 'manual') return ''
  return cadenceBadge(s)
}

/** "<title>, <group>" plus the timing, then ", missed a run" | ", last run failed" | ", working". */
export function scheduleRailLabel(
  title: string, group: string, when: string, mark: RailMark | null, failed = false,
): string {
  const parts = [title, group]
  if (when) parts.push(when)
  if (mark === 'needs') parts.push(failed ? t('last run failed') : t('missed a run'))
  else if (mark === 'working') parts.push(t('working'))
  return parts.join(', ')
}

/** The group an automation is named by on the rail. */
function railGroup(s: Schedule): string {
  if (isOwnedLoop(s)) return t('Loop')
  if (s.scope === 'system') return t('System')
  return s.frequency === 'once' ? t('One-off') : t('Routine')
}

/**
 * The open automation's title rail: the workspace's automations in the order
 * the Automations pages list them (`automationOrder`): the Schedules page's
 * system routines, then the user's routines and one-offs by next run with the
 * paused ones last, then the Loops page.
 */
export function useScheduleRail(currentId: () => string, artifactId?: () => string): TitleRail {
  const store = useProjectStore()
  const router = useRouter()
  const schedules = useWorkspaceSchedules(artifactId)

  const entries = computed<RailItem[]>(() => {
    const item = (s: Schedule): RailItem => {
      const group = railGroup(s)
      const working = s.enabled && !!s.web_chat_id && store.isChatStreaming(s.web_chat_id)
      const mark: RailMark | null = s.missed ? 'needs' : working ? 'working' : null
      const title = scheduleTitle(s)
      const when = isOwnedLoop(s) && s.enabled ? loopCadenceLabel(s) : scheduleRailWhen(s)
      return {
        id: s.schedule_id,
        title,
        subtitle: when ? `${group} · ${when}` : group,
        mark,
        titlePending: false,
        label: scheduleRailLabel(title, group, when, mark, s.missed && !slotNeverRan(s)),
      }
    }
    return automationOrder(schedules.value).map(item)
  })

  return useTitleRail(KEY, {
    scope: () => store.activeWorkspace,
    currentId,
    entries,
    // A push a guard cancels or redirects resolves with a failure instead of
    // rejecting; rethrow it so the rail drops its travel order and arrival.
    navigate: async id => {
      const artifact = artifactId?.()
      const path = `/schedules/${id}`
      const failure = await router.push(artifact ? { path, query: { artifact_id: artifact } } : path)
      if (failure) throw failure
    },
  })
}
