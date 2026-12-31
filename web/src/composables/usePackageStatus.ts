import { computed, onScopeDispose, ref, watch } from 'vue'
import { t } from '../i18n'
import { api } from '../lib/api'
import { errorMessage } from '../lib/errorMessage'
import type { LinuxUpdate, PackageStatus } from '../lib/types'

const PROGRESS_MS = 2000
const AUTO_CHECK_MS = 30000

export function usePackageStatus(visible: () => boolean) {
  const packageStatus = ref<PackageStatus | null>(null)
  const packageLoading = ref(false)
  const checkError = ref('')
  const linux = computed(() => packageStatus.value?.linux_update)
  const running = computed(() => ['staging', 'waiting', 'restarting'].includes(linux.value?.phase ?? ''))
  const saving = ref(false)
  const actionError = ref('')
  const disconnected = ref(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  let revision = 0
  let target = ''

  // Only follow a run observed by this page. A persisted "updated" result
  // must never cause a reload loop on first load.
  function schedule() {
    clearTimeout(timer)
    if (!visible() || !linux.value || saving.value || packageLoading.value) return
    if (running.value || linux.value.automatic) {
      timer = setTimeout(fetchPackageStatus, running.value ? PROGRESS_MS : AUTO_CHECK_MS)
    }
  }

  async function fetchPackageStatus() {
    if (saving.value || packageLoading.value) return
    const ticket = ++revision
    packageLoading.value = true
    try {
      const status = await api.get<PackageStatus>('/api/package/status', AbortSignal.timeout(15000))
      if (ticket !== revision) return
      const prior = packageStatus.value
      packageStatus.value = status
      disconnected.value = false
      checkError.value = ''
      const state = status.linux_update
      if (running.value) target ||= state?.version ?? ''
      else if (state?.phase === 'idle') target = ''
      else if (target || (state?.phase === 'updated' && prior?.current_version && prior.current_version !== status.current_version)) {
        const expected = target || state?.version
        target = ''
        if (state?.phase === 'updated' && state.version === expected && status.current_version === expected) {
          if (visible()) location.reload()
        } else if (state?.phase !== 'rolled_back' && state?.phase !== 'failed') {
          checkError.value = t('Could not verify the installed version.')
          target = expected ?? ''
        }
      }
    } catch (e) {
      if (ticket !== revision) return
      disconnected.value = running.value
      checkError.value = errorMessage(e, t('unknown error'))
    } finally {
      if (ticket === revision) {
        packageLoading.value = false
        schedule()
      }
    }
  }

  async function changeLinuxUpdate(body: { automatic: boolean } | { version: string }) {
    if (!linux.value || saving.value || linux.value.phase === 'restarting' || ('version' in body && running.value)) return
    const ticket = ++revision
    packageLoading.value = false
    saving.value = true
    actionError.value = ''
    try {
      const result = await api.post<LinuxUpdate | { error: string }>('/api/package/linux-update', body)
      if (ticket !== revision) return
      if ('error' in result) throw new Error(result.error)
      packageStatus.value = { ...packageStatus.value, linux_update: result }
      if (running.value) target = 'version' in body ? body.version : result.version
      return true
    } catch (e) {
      if (ticket !== revision) return
      const reason = errorMessage(e, t('unknown error'))
      actionError.value = 'version' in body
        ? t('Update failed: {error}').replace('{error}', () => reason)
        : `${t('Could not save your choice.')} ${reason}`
    } finally {
      if (ticket === revision) {
        saving.value = false
        schedule()
      }
    }
  }

  watch(visible, open => {
    clearTimeout(timer)
    if (open && linux.value) void fetchPackageStatus()
  })
  onScopeDispose(() => {
    ++revision
    clearTimeout(timer)
  })
  return { packageStatus, packageLoading, checkError, fetchPackageStatus, linux, running,
    saving, disconnected, actionError, changeLinuxUpdate }
}
