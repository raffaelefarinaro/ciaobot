import { watch, type Ref } from 'vue'
import { prefersReducedMotion } from '../lib/motion'
import { arrive, unfold } from '../components/workflowMotion'

interface MotionView {
  chat?: { chat_id: string } | null
  messageHistoryLoading: boolean
  isStreaming: boolean
  currentQueued: readonly { id: string }[]
  pendingFiles: readonly unknown[]
  pendingImages: readonly unknown[]
}

interface ChatMotionState {
  inactive?: boolean
  question: boolean
  stalled: boolean
  revision?: string
  uploads: readonly { id: number; image?: File | null }[]
  liveOpen: boolean
}

// Watch state changes rather than row mounts: history, a pane switch and a
// rebuilt transcript can all mount identical rows without a new event.
export function useChatMotion(
  panel: Ref<HTMLElement | null>,
  view: MotionView,
  state: () => ChatMotionState,
) {
  let awaitingSuggestions = false
  let previousOutput: Element | null = null
  function latestOutput(root: HTMLElement) {
    const answer = Array.from(root.querySelectorAll('.message[data-msg-role]')).at(-1)
    return answer?.parentElement?.querySelector('.answer-outputs--footer') ?? null
  }
  watch(() => {
    const { uploads, ...status } = state()
    return {
      ...status,
      uploadIds: uploads.map(u => `${u.image === undefined ? 'file' : 'image'}-${u.id}`),
      id: view.chat?.chat_id,
      loading: view.messageHistoryLoading,
      streaming: view.isStreaming,
      queue: view.currentQueued.map(q => q.id),
      files: view.pendingFiles.length,
      images: view.pendingImages.length,
    }
  }, (next, prev) => {
    const root = panel.value
    if (!root || !next.id || next.id !== prev.id || next.loading || prev.loading ||
        next.inactive || prev.inactive || prefersReducedMotion()) {
      awaitingSuggestions = false
      previousOutput = null
      return
    }
    if (next.streaming && !prev.streaming) {
      awaitingSuggestions = false
      previousOutput = latestOutput(root)
      arrive(root.querySelector('.trace-block.live .trace-summary'), { opacity: .35 }, 140)
    }
    if (prev.streaming && !next.streaming) {
      awaitingSuggestions = true
      const output = latestOutput(root)
      if (output !== previousOutput) unfold(output)
      previousOutput = null
    }
    if (awaitingSuggestions && next.revision && (prev.streaming || next.revision !== prev.revision)) {
      awaitingSuggestions = false
      unfold(root.querySelector('.reply-choices'))
    }
    if (next.liveOpen && !prev.liveOpen) unfold(root.querySelector('.trace-block.live .trace-body:not(.live-update)'))
    // A focused dismiss or submit button must pass hit testing from frame one.
    if (next.question && !prev.question) arrive(root.querySelector('.question-form-card'), { opacity: .35 }, 190)
    if (next.stalled !== prev.stalled) arrive(root.querySelector('.trace-block.live .trace-label'), { opacity: .35 }, 140)
    if (next.queue.some(id => !prev.queue.includes(id))) {
      for (const row of root.querySelectorAll<HTMLElement>('.queued-list [data-queue-id]')) {
        if (row.dataset.queueId && !prev.queue.includes(row.dataset.queueId)) unfold(row)
      }
    }
    if (next.uploadIds.some(id => !prev.uploadIds.includes(id))) {
      for (const chip of root.querySelectorAll<HTMLElement>('.pending-attachments [data-upload-id]')) {
        if (chip.dataset.uploadId && !prev.uploadIds.includes(chip.dataset.uploadId)) unfold(chip)
      }
    }
    if (next.files > prev.files || next.images > prev.images) {
      for (const [selector, count] of [['.file-chip', next.files - prev.files], ['.image-preview', next.images - prev.images]] as const) {
        if (count <= 0) continue
        const chips = root.querySelectorAll(`.pending-attachments ${selector}:not(.is-uploading)`)
        for (const chip of Array.from(chips).slice(-count))
          arrive(chip.querySelector('.composer-upload-ready svg'), { transform: 'scale(.75)', opacity: .35 }, 150)
      }
    }
  }, { flush: 'post' })
}
