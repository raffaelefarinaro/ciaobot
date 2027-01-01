import { computed, onScopeDispose, reactive, ref, watch } from 'vue'
import { api } from '../lib/api'
import { errorMessage } from '../lib/errorMessage'
import type { ChatInfo } from '../lib/types'
import { useProjectStore } from '../stores/projects'
import { errorToast } from '../components/errorToast'

// Keep the guard across row remounts while a write is in flight.
const submitting = reactive(new Set<string>())

function modeFor(chat: ChatInfo) {
  return chat.replay_eligible ? 'replay' : chat.resend_eligible ? 'resend'
    : chat.recovery_eligible ? 'continue' : null
}

export function useHomeRetry(props: { chat: ChatInfo; needsYou?: boolean }) {
  const store = useProjectStore()
  const id = props.chat.chat_id
  const path = `/api/chats/${encodeURIComponent(id)}`
  const busy = computed(() => submitting.has(id))
  const failure = computed(() => {
    const chat = props.chat
    if (!props.needsYou || !chat.failure_id || chat.local === false || chat.archived
      || chat.retry?.status === 'pending' || !store.chatFailed(id) || store.chatIsRunning(id)
      || store.chatNeedsInput(id) || store.chatActions[id]?.length || store.chatStalled(id)
      || store.recoveryOutcomeStorageUnavailable || store.unknownRecoveryOutcomes[id]
      || store.recoveryInFlight.has(id)) return null
    return chat.failure_id
  })

  function matches(chat: ChatInfo, expected: string) {
    return chat.chat_id === id && chat.failure_id === expected && chat.local !== false
      && !chat.archived && !!chat.last_error && chat.retry?.status !== 'pending'
      && !chat.pending_permission && !chat.pending_question
  }

  // Streaming-done carries the failure ID but clears all eligibility flags.
  // Resolve just that row, without opening chat or loading its transcript.
  const resolved = ref<ReturnType<typeof modeFor>>()
  watch([failure, () => modeFor(props.chat), () => props.chat], async ([expected, known], _, cleanup) => {
    resolved.value = undefined
    if (!expected || known) return
    let current = true
    cleanup(() => { current = false })
    try {
      const fresh = await api.get<ChatInfo>(path)
      if (current && matches(fresh, expected)) resolved.value = modeFor(fresh)
    } catch { /* The row still opens for review. */ }
  }, { immediate: true })
  const mode = computed(() => failure.value && (resolved.value === undefined ? modeFor(props.chat) : resolved.value))
  let disposed = false
  onScopeDispose(() => { disposed = true })

  async function retry() {
    const expected = failure.value
    const action = mode.value
    if (!expected || !action || busy.value || disposed) return
    submitting.add(id)
    try {
      // A handover can change the required action without changing the ID.
      const fresh = await api.get<ChatInfo>(path)
      if (disposed || failure.value !== expected || mode.value !== action) return
      if (!matches(fresh, expected) || modeFor(fresh) !== action) {
        resolved.value = matches(fresh, expected) ? modeFor(fresh) : null
        errorToast(store, t => [t('Could not retry'), t('The failure may have changed or another retry is pending. Inspect the saved schedule.')], { source: { chatId: id } })
        return
      }
      if (action === 'continue') await store.continueRecovery(id, expected, true)
      else await store.resendFailedTurn(id, expected, action === 'replay')
    } catch (e) {
      errorToast(store, t => [t('Could not retry'), store.unknownRecoveryOutcomes[id]
        ? t('The outcome is unknown. Check recovery status and reconcile the chat; do not retry yet.')
        : errorMessage(e)], { source: { chatId: id } })
    } finally {
      submitting.delete(id)
    }
  }
  return { mode, busy, retry }
}
